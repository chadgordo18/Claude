import { canonicalJson, sha256Hex } from "../src/domain/snapshot";
import type { Tx } from "./db";
import { forbidden, notFound, unprocessable } from "./errors";
import { membershipOf, type Membership } from "./estimates";

export type Row = Record<string, any>;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export function uuidOr404(v: unknown, what = "Record"): string {
  if (!isUuid(v)) throw notFound(`${what} not found`);
  return v;
}

export const today = () => new Date().toISOString().slice(0, 10);
export const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/* ───────── Authorization for system-level operations (always explicit) ───────── */

const MEMBER_ROLES = ["owner", "design_manager", "designer", "junior_designer", "financial_admin", "contractor"];

/** Any active member, including contractors (time and expenses only). */
export async function requireMember(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await membershipOf(tx, userId);
  if (!m || !MEMBER_ROLES.includes(m.role)) throw forbidden();
  if (orgId && m.orgId !== orgId) throw notFound();
  // Attribute database-trigger audit rows to the acting user for the rest of this transaction.
  await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]);
  return m;
}
export async function requireStaffM(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await requireMember(tx, userId, orgId);
  if (!m.isStaff) throw forbidden("This area is for Otherwell staff.");
  return m;
}
/** Owner or financial administrator: money, costs, compensation. */
export async function requireFinance(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await requireMember(tx, userId, orgId);
  if (!m.canSeeCosts) throw forbidden("Only the owner or financial administrator can do this.");
  return m;
}
export async function requireOwner(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await requireMember(tx, userId, orgId);
  if (!m.isOwner) throw forbidden("Only the owner can approve this.");
  return m;
}
/** Owner or design manager: scope decisions. */
export async function requireManager(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await requireMember(tx, userId, orgId);
  if (!m.canManageDesign && !m.canSeeCosts) throw forbidden("Only the owner, a design manager or the financial administrator can do this.");
  return m;
}

/** Loads an org-scoped row and returns 404 (never 403) for other organizations. */
export async function loadOrg(tx: Tx, table: string, id: unknown, orgId: string, opts: { lock?: boolean } = {}): Promise<Row> {
  if (!/^[a-z_]+$/.test(table)) throw new Error("bad table");
  if (!isUuid(id)) throw notFound();
  const [row] = await tx.query(`SELECT * FROM ${table} WHERE id = $1 AND org_id = $2 ${opts.lock ? "FOR UPDATE" : ""}`, [id, orgId]);
  if (!row) throw notFound();
  return row;
}

export async function nextNumber(tx: Tx, orgId: string, kind: string, prefix: string): Promise<string> {
  const [r] = await tx.query("SELECT ow_next_document_number($1, $2, $3) AS n", [orgId, kind, prefix]);
  return r!.n as string;
}

export async function audit(tx: Tx, m: { orgId: string; userId: string }, entity: string, entityId: string | null, action: string, after: unknown = null, before: unknown = null, reason = "") {
  await tx.query(
    `INSERT INTO audit_events (org_id, actor_user_id, entity, entity_id, action, before, after, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [m.orgId, m.userId, entity, entityId, action, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), reason],
  );
}

export async function setAuditReason(tx: Tx, reason: string) {
  await tx.query("SELECT set_config('ow.audit_reason', $1, true)", [reason]);
}

export async function approval(
  tx: Tx,
  m: Membership,
  a: { entity: string; entityId: string; kind: string; decision: "approved" | "rejected" | "accepted" | "commented"; actorName?: string; actorEmail?: string; note?: string; sha?: string | null; version?: number | null },
): Promise<string> {
  const [r] = await tx.query(
    `INSERT INTO approval_records (org_id, entity, entity_id, kind, decision, actor_user_id, actor_name, actor_email, document_version, snapshot_sha256, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [m.orgId, a.entity, a.entityId, a.kind, a.decision, m.userId, a.actorName ?? m.displayName, a.actorEmail ?? "", a.version ?? null, a.sha ?? null, a.note ?? ""],
  );
  return r!.id;
}

/** Stores an immutable document snapshot (internal + client-safe JSON) and returns its id and hash. */
export async function snapshot(tx: Tx, m: { orgId: string; userId: string }, entity: string, entityId: string, kind: string, internal: unknown, client: unknown) {
  const sha = await sha256Hex(canonicalJson({ internal, client }));
  const [s] = await tx.query(
    `INSERT INTO document_snapshots (org_id, entity, entity_id, kind, internal_json, client_json, sha256, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [m.orgId, entity, entityId, kind, JSON.stringify(internal), JSON.stringify(client), sha, m.userId],
  );
  return { id: s!.id as string, sha };
}

/** Org-wide or personal notification; a dedupe key makes repeated events idempotent. */
export async function notify(
  tx: Tx,
  orgId: string,
  n: { kind: string; title: string; body?: string; entity?: string; entityId?: string; urgency?: number; link?: string; userId?: string | null; dedupeKey?: string },
) {
  await tx.query(
    `INSERT INTO notifications (org_id, user_id, kind, title, body, entity, entity_id, urgency, link, dedupe_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
    [orgId, n.userId ?? null, n.kind, n.title, n.body ?? "", n.entity ?? null, n.entityId ?? null, n.urgency ?? 2, n.link ?? "", n.dedupeKey ?? null],
  );
}

export function requireText(v: string | undefined | null, message: string): string {
  if (!v || !v.trim()) throw unprocessable(message);
  return v.trim();
}

export const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
