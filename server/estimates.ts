import { billingSourceOf } from "../src/domain/billingRules";
import crypto from "node:crypto";
import { toClientEstimate, type ClientEstimate } from "../src/domain/clientView";
import { computeEstimate, computeScenarios, hasBlockingIssues, type Catalog } from "../src/domain/estimate";
import { discountSchema, draftInputsSchema, type DraftInputs } from "../src/domain/schemas";
import { canonicalJson, makeSnapshot, sha256Hex, type EstimateSnapshot } from "../src/domain/snapshot";
import type { EstimateInputs, EstimateResult, Room } from "../src/domain/types";
import { DEFAULT_MILESTONES } from "../src/seed/catalog";
import { currentRateCardVersionId, loadRateCard, loadServices, loadSettings, rowToTaxProfile, type OrgSettings } from "./catalog";
import type { Db, Tx } from "./db";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "./errors";

type Row = Record<string, any>;

/* ───────────── Membership / authorization ───────────── */

export interface Membership {
  orgId: string;
  userId: string;
  role: string;
  displayName: string;
  clientId: string | null;
  canSeeCosts: boolean;
  isOwner: boolean;
  isStaff: boolean;
  canManageDesign: boolean;
}

const STAFF = ["owner", "design_manager", "designer", "junior_designer", "financial_admin"];

export async function membershipOf(tx: Tx, userId: string): Promise<Membership | null> {
  const [m] = await tx.query(
    "SELECT * FROM organization_memberships WHERE user_id = $1 AND active ORDER BY created_at LIMIT 1",
    [userId],
  );
  if (!m) return null;
  return {
    orgId: m.org_id,
    userId,
    role: m.role,
    displayName: m.display_name,
    clientId: m.client_id,
    canSeeCosts: m.role === "owner" || m.role === "financial_admin",
    isOwner: m.role === "owner",
    isStaff: STAFF.includes(m.role),
    canManageDesign: m.role === "owner" || m.role === "design_manager",
  };
}

/** Explicit authorization for system-level (RLS-bypassing) operations. */
export async function requireStaff(tx: Tx, userId: string, orgId?: string): Promise<Membership> {
  const m = await membershipOf(tx, userId);
  if (!m || !m.isStaff) throw forbidden();
  if (orgId && m.orgId !== orgId) throw notFound();
  return m;
}

/* ───────────── Defaults ───────────── */

export const DEFAULT_PROPOSAL_TEXT: DraftInputs["proposal"] = {
  objectives: "",
  clientResponsibilities:
    "Provide accurate drawings, measurements and site access; designate one decision-maker; respond to approval requests within five business days; engage and pay any architects, engineers, contractors and regulatory consultants the project requires.",
  exclusions:
    "Architectural, engineering, code-compliance, construction and regulatory services are excluded and must be provided by appropriately licensed professionals. Design recommendations are not certified regulatory approvals. Clinical protocols and medical equipment selection are excluded. No patient-identifiable information is collected or required.",
  revisionPolicy: "Each room includes the revision rounds shown. Additional revisions are billed as an approved change order.",
  additionalWorkPolicy:
    "Work outside this scope (additional rooms, square footage, meetings, site visits or expedited timelines) is performed only under a signed change order.",
  billingIncrementNote: "Hourly work is billed in quarter-hour increments on approved time.",
};

export function defaultDraft(): DraftInputs {
  return {
    projectComplexity: "standard",
    defaultRevisionRounds: 2,
    rooms: [],
    selections: [],
    customLines: [],
    discounts: [],
    milestones: DEFAULT_MILESTONES,
    taxProfileId: null,
    proposal: DEFAULT_PROPOSAL_TEXT,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseDraft(body: unknown): DraftInputs {
  const parsed = draftInputsSchema.safeParse(body);
  if (!parsed.success) {
    throw unprocessable("The estimate contains invalid values.", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const bad = parsed.data.rooms.filter((r) => !UUID.test(r.id));
  if (bad.length) throw unprocessable("Room ids must be UUIDs.", bad.map((r) => r.id));
  return parsed.data;
}

/* ───────────── Computation ───────────── */

export interface Computed {
  inputs: EstimateInputs;
  result: EstimateResult;
  catalog: Catalog;
  settings: OrgSettings;
}

async function loadVersion(tx: Tx, versionId: string, lock = false): Promise<Row> {
  if (!UUID.test(versionId)) throw notFound("Estimate version not found");
  const [v] = await tx.query(
    `SELECT v.*, e.project_id, e.number AS estimate_number, e.title AS estimate_title, e.kind AS estimate_kind
     FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id WHERE v.id = $1 ${lock ? "FOR UPDATE OF v" : ""}`,
    [versionId],
  );
  if (!v) throw notFound("Estimate version not found");
  return v;
}

export async function computeDraft(tx: Tx, orgId: string, projectId: string, rateCardVersionId: string, draft: DraftInputs): Promise<Computed> {
  const [project] = await tx.query("SELECT id, name FROM projects WHERE id = $1 AND org_id = $2", [projectId, orgId]);
  if (!project) throw notFound("Project not found");
  const settings = await loadSettings(tx, orgId);
  const rateCard = await loadRateCard(tx, rateCardVersionId, true);
  const services = await loadServices(tx, orgId);
  let taxProfile = null;
  if (draft.taxProfileId) {
    if (!UUID.test(draft.taxProfileId)) throw unprocessable("Unknown tax profile");
    const [tp] = await tx.query("SELECT * FROM tax_profiles WHERE id = $1 AND org_id = $2", [draft.taxProfileId, orgId]);
    if (!tp) throw unprocessable("Unknown tax profile");
    taxProfile = rowToTaxProfile(tp);
  }
  const inputs: EstimateInputs = {
    project: { id: project.id, name: project.name, complexity: draft.projectComplexity, defaultRevisionRounds: draft.defaultRevisionRounds },
    rooms: draft.rooms as Room[],
    selections: draft.selections,
    customLines: draft.customLines,
    discounts: draft.discounts,
    milestones: draft.milestones,
    taxProfile,
    settings: {
      targetMarginPpm: settings.targetMarginPpm,
      restrictedMarginPpm: settings.restrictedMarginPpm,
      overheadPerHourCents: settings.overheadPerHourCents,
      hourIncrementCh: settings.hourIncrementCh,
      complexityPpm: settings.complexityPpm,
    },
  };
  const catalog = { services, rateCard };
  return { inputs, result: computeEstimate(inputs, catalog), catalog, settings };
}

async function persistComputation(tx: Tx, v: Row, draft: DraftInputs, c: Computed) {
  const r = c.result;
  const changed = canonicalJson(v.inputs) !== canonicalJson(draft);
  await tx.query(
    `UPDATE estimate_versions SET inputs = $2, tax_profile_id = $3, contract_cents = $4, tax_cents = $5, total_cents = $6,
       services_cents = $7, goods_cents = $8, has_blocking_issues = $9, requires_owner_approval = $10,
       owner_approval_id = CASE WHEN $11 THEN NULL ELSE owner_approval_id END, updated_at = now()
     WHERE id = $1`,
    [
      v.id, JSON.stringify(draft), draft.taxProfileId, r.totals.contractCents, r.totals.taxCents, r.totals.totalWithTaxCents,
      r.totals.servicesRevenueCents, r.totals.goodsRevenueCents, hasBlockingIssues(r), r.requiresOwnerApproval, changed,
    ],
  );
  await tx.query("DELETE FROM estimate_line_items WHERE version_id = $1", [v.id]);
  const all = [...r.lines, ...r.optionalLines, ...r.clientDirectLines];
  if (all.length) {
    const rows = all.map((l, i) => ({
      line_key: l.id, source: l.source, service_template_id: l.serviceId, room_key: l.roomId, label: l.label,
      description: l.clientDescription, category: l.category, bucket: l.bucket, method: l.method, role_code: l.role,
      hours_ch: l.hoursCh, client_rate_cents: l.clientRateCents, quantity: l.quantity, unit_price_cents: l.unitPriceCents,
      gross_cents: l.grossCents, discount_cents: l.grossCents - l.netCents, net_cents: l.netCents, tax_class: l.taxClass,
      tax_cents: l.taxCents, cap_cents: l.capCents, tier: l.tier, optional: l.optional, client_direct: l.clientDirect, sort: i,
      cost_rate_cents: l.costRateCents, labor_cost_cents: l.laborCostCents, vendor_cost_cents: l.vendorCostCents, overhead_cents: l.overheadCents,
    }));
    const inserted = await tx.query(
      `INSERT INTO estimate_line_items (org_id, version_id, line_key, source, service_template_id, room_key, label, description,
         category, bucket, method, role_code, hours_ch, client_rate_cents, quantity, unit_price_cents, gross_cents, discount_cents,
         net_cents, tax_class, tax_cents, cap_cents, tier, optional, client_direct, sort)
       SELECT $1, $2, x.line_key, x.source, x.service_template_id, x.room_key, x.label, x.description, x.category, x.bucket,
         x.method::ow_billing_method, x.role_code::ow_role_code, x.hours_ch, x.client_rate_cents, x.quantity, x.unit_price_cents,
         x.gross_cents, x.discount_cents, x.net_cents, x.tax_class::ow_tax_class, x.tax_cents, x.cap_cents, x.tier::ow_tier,
         x.optional, x.client_direct, x.sort
       FROM jsonb_to_recordset($3::jsonb) AS x(line_key text, source text, service_template_id uuid, room_key text, label text,
         description text, category text, bucket text, method text, role_code text, hours_ch int, client_rate_cents bigint,
         quantity int, unit_price_cents bigint, gross_cents bigint, discount_cents bigint, net_cents bigint, tax_class text,
         tax_cents bigint, cap_cents bigint, tier text, optional boolean, client_direct boolean, sort int)
       RETURNING id, line_key`,
      [v.org_id, v.id, JSON.stringify(rows)],
    );
    const idByKey = new Map(inserted.map((x) => [x.line_key, x.id]));
    const costs = rows.map((x) => ({ line_id: idByKey.get(x.line_key), ...x }));
    await tx.query(
      `INSERT INTO estimate_line_costs (line_id, org_id, cost_rate_cents, labor_cost_cents, vendor_cost_cents, overhead_cents)
       SELECT x.line_id, $1, x.cost_rate_cents, x.labor_cost_cents, x.vendor_cost_cents, x.overhead_cents
       FROM jsonb_to_recordset($2::jsonb) AS x(line_id uuid, cost_rate_cents bigint, labor_cost_cents bigint, vendor_cost_cents bigint, overhead_cents bigint)`,
      [v.org_id, JSON.stringify(costs)],
    );
  }
  await tx.query(
    `INSERT INTO estimate_version_internals (version_id, org_id, result, services_margin_ppm, goods_margin_ppm, contribution_cents, computed_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (version_id) DO UPDATE SET result = EXCLUDED.result, services_margin_ppm = EXCLUDED.services_margin_ppm,
       goods_margin_ppm = EXCLUDED.goods_margin_ppm, contribution_cents = EXCLUDED.contribution_cents, computed_at = now()`,
    [v.id, v.org_id, JSON.stringify(r), r.totals.services.marginPpm, r.totals.goods.marginPpm, r.totals.blended.contributionCents],
  );
}

/* ───────────── Role-filtered views ───────────── */

const COST_KEYS = new Set([
  "costRateCents", "laborCostCents", "vendorCostCents", "overheadCents", "contributionCents", "marginPpm",
  "unitCostCents", "markupPpm", "costBasis", "breakEvenServicesCents", "minimumSustainableCents",
  "targetPriceCents", "discountHeadroomCents", "services", "goods", "blended", "servicesMarginPpm",
]);

/** For staff without cost access: same result with every cost and margin field removed. */
export function stripCosts<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).filter(([k]) => !COST_KEYS.has(k)).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  const out = walk(value) as T & { approvalReasons?: string[] };
  if (Array.isArray(out.approvalReasons) && out.approvalReasons.length) {
    out.approvalReasons = ["Owner approval is required before this proposal can be issued."];
  }
  return out;
}

/* ───────────── Operations ───────────── */

export async function createEstimate(db: Db, userId: string, input: { projectId: string; title: string; kind?: "preliminary" | "proposal" }) {
  return db.system(async (tx) => {
    const [p] = await tx.query("SELECT * FROM projects WHERE id = $1", [input.projectId]);
    if (!p) throw notFound("Project not found");
    await requireStaff(tx, userId, p.org_id);
    const [num] = await tx.query("SELECT ow_next_document_number($1, 'estimate', 'EST') AS n", [p.org_id]);
    const [e] = await tx.query(
      "INSERT INTO estimates (org_id, project_id, number, title, kind, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
      [p.org_id, p.id, num!.n, input.title || `${p.name} proposal`, input.kind ?? "proposal", userId],
    );
    const rcv = await currentRateCardVersionId(tx, p.org_id);
    const draft = { ...defaultDraft(), projectComplexity: p.complexity, defaultRevisionRounds: p.default_revision_rounds };
    const [v] = await tx.query(
      `INSERT INTO estimate_versions (org_id, estimate_id, version_number, inputs, rate_card_version_id, created_by)
       VALUES ($1, $2, 1, $3, $4, $5) RETURNING *`,
      [p.org_id, e!.id, JSON.stringify(draft), rcv, userId],
    );
    const c = await computeDraft(tx, p.org_id, p.id, rcv, draft);
    await persistComputation(tx, { ...v, inputs: draft }, draft, c);
    if (p.status === "intake") await tx.query("UPDATE projects SET status = 'estimating' WHERE id = $1", [p.id]);
    return { estimateId: e!.id as string, versionId: v!.id as string, number: num!.n as string };
  });
}

export async function getVersion(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId);
    const m = await requireStaff(tx, userId, v.org_id);
    let result: EstimateResult;
    let scenarios = null;
    if (v.status === "draft") {
      const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, v.inputs);
      result = c.result;
      scenarios = computeScenarios(c.inputs, c.catalog);
    } else {
      const [s] = await tx.query("SELECT internal_json FROM document_snapshots WHERE id = $1", [v.snapshot_id]);
      result = (s!.internal_json as EstimateSnapshot).result;
    }
    const [approval] = v.owner_approval_id
      ? await tx.query("SELECT actor_name, note, created_at FROM approval_records WHERE id = $1", [v.owner_approval_id])
      : [];
    const out = {
      version: {
        id: v.id, estimateId: v.estimate_id, number: v.estimate_number, title: v.estimate_title, kind: v.estimate_kind,
        versionNumber: v.version_number, status: v.status, projectId: v.project_id, rateCardVersionId: v.rate_card_version_id,
        validUntil: v.valid_until, submittedAt: v.submitted_at, decidedAt: v.decided_at, updatedAt: v.updated_at,
        ownerApproval: approval ?? null,
      },
      inputs: v.inputs as DraftInputs,
      result,
      scenarios,
    };
    return m.canSeeCosts ? out : stripCosts(out);
  });
}

/**
 * Staff without cost access receive drafts with cost fields removed. When they save,
 * existing costs are restored from the stored draft (by line id) and any cost they
 * send is ignored, so they can neither erase nor set confidential costs.
 */
export function restoreCosts(body: unknown, stored: DraftInputs): unknown {
  if (!body || typeof body !== "object" || !Array.isArray((body as { customLines?: unknown }).customLines)) return body;
  const prev = new Map(stored.customLines.map((l) => [l.id, l]));
  const b = body as { customLines: Record<string, unknown>[] };
  return {
    ...b,
    customLines: b.customLines.map((l) => {
      const old = prev.get(String(l?.id));
      const { unitCostCents: _c, markupPpm: _m, ...rest } = l ?? {};
      return { ...rest, unitCostCents: old?.unitCostCents ?? 0, ...(old?.markupPpm !== undefined ? { markupPpm: old.markupPpm } : {}) };
    }),
  };
}

/** `trusted` is for server-internal copies (duplicate) whose costs came from the database, never from a request. */
export async function saveDraft(db: Db, userId: string, versionId: string, body: unknown, opts: { trusted?: boolean } = {}) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    const m = await requireStaff(tx, userId, v.org_id);
    const draft = parseDraft(m.canSeeCosts || opts.trusted ? body : restoreCosts(body, v.inputs as DraftInputs));
    if (v.status !== "draft") throw conflict(`Version ${v.version_number} is ${v.status} and cannot be edited. Create a revision.`);
    const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, draft);
    await persistComputation(tx, v, draft, c);
    const out = { result: c.result, scenarios: computeScenarios(c.inputs, c.catalog) };
    return m.canSeeCosts ? out : stripCosts(out);
  });
}

/**
 * Negotiation simulator: the exact totals the draft would have with one extra discount.
 * Read-only — nothing is persisted — and cost fields are removed for staff without cost access.
 */
export async function simulateDiscount(db: Db, userId: string, versionId: string, body: unknown) {
  const discount = discountSchema.parse(body);
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId);
    const m = await requireStaff(tx, userId, v.org_id);
    const draft = v.inputs as DraftInputs;
    const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, { ...draft, discounts: [...draft.discounts, discount] });
    const out = {
      totals: c.result.totals,
      requiresOwnerApproval: c.result.requiresOwnerApproval,
      discountIssues: c.result.issues.filter((i) => i.code.startsWith("DISCOUNT_") || i.code === "BELOW_TARGET_MARGIN"),
    };
    return m.canSeeCosts ? out : stripCosts(out);
  });
}

async function inputsHash(c: Computed) {
  return sha256Hex(canonicalJson({ inputs: c.inputs, totals: c.result.totals }));
}

/** Owner approval of a below-threshold or manually adjusted estimate, bound to its exact content. */
export async function ownerApprove(db: Db, userId: string, versionId: string, note: string) {
  if (!note?.trim()) throw unprocessable("Record why this price is approved.");
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    const m = await requireStaff(tx, userId, v.org_id);
    if (!m.isOwner) throw forbidden("Only the owner can approve pricing below the restricted threshold.");
    if (v.status !== "draft") throw conflict("Only drafts need owner pricing approval.");
    const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, v.inputs);
    const hash = await inputsHash(c);
    const [a] = await tx.query(
      `INSERT INTO approval_records (org_id, entity, entity_id, kind, decision, actor_user_id, actor_name, document_version, snapshot_sha256, note)
       VALUES ($1, 'estimate_versions', $2, 'owner_pricing_approval', 'approved', $3, $4, $5, $6, $7) RETURNING id`,
      [v.org_id, v.id, userId, m.displayName, v.version_number, hash, `${note.trim()} | ${c.result.approvalReasons.join(" | ")}`],
    );
    await tx.query("UPDATE estimate_versions SET owner_approval_id = $2 WHERE id = $1", [v.id, a!.id]);
    return { approvalId: a!.id };
  });
}

export interface ProposalDocument {
  kind: "preliminary" | "proposal";
  studioName: string;
  number: string;
  versionNumber: number;
  status: string;
  issuedOn: string;
  validUntil: string | null;
  client: { name: string; businessName: string; contactName: string; contactEmail: string };
  project: { name: string; location: string; facilityType: string };
  proposal: DraftInputs["proposal"];
  taxProfile: { name: string; jurisdiction: string; ratePpm: number } | null;
  estimate: ClientEstimate;
  tiers: { tier: string; contractCents: number }[] | null;
}

async function buildDocument(tx: Tx, v: Row, c: Computed, status: string): Promise<ProposalDocument> {
  const [p] = await tx.query(
    `SELECT p.*, c.name AS client_name, c.business_name, o.name AS org_name,
       (SELECT name FROM client_contacts cc WHERE cc.client_id = c.id ORDER BY is_primary DESC, created_at LIMIT 1) AS contact_name,
       (SELECT email FROM client_contacts cc WHERE cc.client_id = c.id ORDER BY is_primary DESC, created_at LIMIT 1) AS contact_email
     FROM projects p JOIN clients c ON c.id = p.client_id JOIN organizations o ON o.id = p.org_id WHERE p.id = $1`,
    [v.project_id],
  );
  const draft = v.inputs as DraftInputs;
  const today = new Date().toISOString().slice(0, 10);
  const tiers = computeScenarios(c.inputs, c.catalog);
  const distinct = new Set(tiers.map((t) => t.contractCents)).size > 1;
  return {
    kind: v.estimate_kind,
    studioName: p!.org_name,
    number: v.estimate_number,
    versionNumber: v.version_number,
    status,
    issuedOn: today,
    validUntil: v.valid_until ? String(v.valid_until).slice(0, 10) : null,
    client: { name: p!.client_name, businessName: p!.business_name, contactName: p!.contact_name ?? "", contactEmail: p!.contact_email ?? "" },
    project: { name: p!.name, location: p!.location, facilityType: p!.facility_type },
    proposal: draft.proposal,
    taxProfile: c.inputs.taxProfile ? { name: c.inputs.taxProfile.name, jurisdiction: c.inputs.taxProfile.jurisdiction, ratePpm: c.inputs.taxProfile.ratePpm } : null,
    estimate: toClientEstimate(c.result, c.inputs.rooms),
    tiers: distinct ? tiers.map((t) => ({ tier: t.tier, contractCents: t.contractCents })) : null,
  };
}

/** Draft document (not an offer) — rendered live from the current inputs. */
export async function draftDocument(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId);
    const m = await requireStaff(tx, userId, v.org_id);
    if (v.status === "draft") {
      const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, v.inputs);
      return { doc: await buildDocument(tx, v, c, "draft"), internal: m.canSeeCosts ? c.result : null, membership: m, inputs: c.inputs };
    }
    const [s] = await tx.query("SELECT internal_json, client_json FROM document_snapshots WHERE id = $1", [v.snapshot_id]);
    const snap = s!.internal_json as EstimateSnapshot;
    const doc = { ...(s!.client_json as ProposalDocument), status: v.status };
    return { doc, internal: m.canSeeCosts ? snap.result : null, membership: m, inputs: snap.inputs };
  });
}


export async function submitVersion(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    await requireStaff(tx, userId, v.org_id);
    if (v.status !== "draft") throw conflict(`Version ${v.version_number} is already ${v.status}.`);
    const c = await computeDraft(tx, v.org_id, v.project_id, v.rate_card_version_id, v.inputs);
    if (hasBlockingIssues(c.result)) {
      throw unprocessable("Resolve the blocking issues before issuing this proposal.", c.result.issues.filter((i) => i.level === "error"));
    }
    if (c.result.lines.length === 0) throw unprocessable("Add at least one line before issuing a proposal.");
    if (c.result.requiresOwnerApproval) {
      const [a] = v.owner_approval_id ? await tx.query("SELECT snapshot_sha256 FROM approval_records WHERE id = $1", [v.owner_approval_id]) : [];
      if (!a || a.snapshot_sha256 !== (await inputsHash(c))) {
        throw new HttpError(409, "Owner approval is required for this pricing before it can be issued.", c.result.approvalReasons);
      }
    }
    // Recompute and persist one final time so stored lines match the snapshot exactly.
    await persistComputation(tx, v, v.inputs, c);
    const validUntil = new Date(Date.now() + c.settings.proposalValidDays * 86_400_000).toISOString().slice(0, 10);
    const vWithDate = { ...v, valid_until: validUntil };
    const doc = await buildDocument(tx, vWithDate, c, "submitted");
    const { snapshot, hash } = await makeSnapshot(c.inputs, c.catalog, c.result);
    const [s] = await tx.query(
      `INSERT INTO document_snapshots (org_id, entity, entity_id, kind, internal_json, client_json, sha256, created_by)
       VALUES ($1, 'estimate_versions', $2, 'proposal', $3, $4, $5, $6) RETURNING id`,
      [v.org_id, v.id, JSON.stringify(snapshot), JSON.stringify(doc), hash, userId],
    );
    await tx.query(
      "UPDATE estimate_versions SET status = 'submitted', submitted_at = now(), valid_until = $2, snapshot_id = $3 WHERE id = $1",
      [v.id, validUntil, s!.id],
    );
    const [p] = await tx.query("SELECT client_id, status FROM projects WHERE id = $1", [v.project_id]);
    if (p!.status === "intake" || p!.status === "estimating") await tx.query("UPDATE projects SET status = 'proposed' WHERE id = $1", [v.project_id]);
    return { snapshotSha256: hash, validUntil };
  });
}

export interface AcceptanceActor {
  userId: string | null;
  name: string;
  email: string;
  ip: string | null;
  userAgent: string | null;
  note: string;
  via: "staff_recorded";
}

/** Accepts a submitted version: immutable record, locked rates, approved rooms and contract lines. */
export async function acceptVersion(tx: Tx, versionId: string, actor: AcceptanceActor) {
  if (!actor.name.trim()) throw unprocessable("Enter the name of the person accepting.");
  const v = await loadVersion(tx, versionId, true);
  if (v.status !== "submitted") throw conflict(`This proposal is ${v.status} and cannot be accepted.`);
  if (v.valid_until && String(v.valid_until).slice(0, 10) < new Date().toISOString().slice(0, 10)) {
    throw conflict("This proposal has expired. Ask the studio for a revised proposal.");
  }
  const [s] = await tx.query("SELECT internal_json, sha256 FROM document_snapshots WHERE id = $1", [v.snapshot_id]);
  const snap = s!.internal_json as EstimateSnapshot;
  const [a] = await tx.query(
    `INSERT INTO approval_records (org_id, entity, entity_id, kind, decision, actor_user_id, actor_name, actor_email,
       document_version, snapshot_sha256, note, ip, user_agent)
     VALUES ($1, 'estimate_versions', $2, $3, 'accepted', $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, created_at`,
    [v.org_id, v.id, `proposal_acceptance:${actor.via}`, actor.userId, actor.name.trim(), actor.email.trim(), v.version_number, s!.sha256, actor.note ?? "", actor.ip, actor.userAgent],
  );
  // Supersede any previously accepted version of this estimate — but never once billing has started on it:
  // from then on, scope changes go through a change order so invoices always trace to the contract they billed.
  const prior = await tx.query("SELECT id FROM estimate_versions WHERE estimate_id = $1 AND status = 'accepted' AND id <> $2", [v.estimate_id, v.id]);
  for (const p of prior) {
    const [billed] = await tx.query(
      `SELECT 1 FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
       LEFT JOIN contract_lines cl ON cl.id = il.contract_line_id
       LEFT JOIN billing_milestones bm ON bm.id = il.billing_milestone_id
       WHERE i.status <> 'void' AND (cl.estimate_version_id = $1 OR bm.estimate_version_id = $1) LIMIT 1`,
      [p.id],
    );
    if (billed) throw conflict("Billing has already started on the accepted proposal. Record this change as a change order instead.");
    await tx.query("UPDATE estimate_versions SET status = 'superseded' WHERE id = $1", [p.id]);
    await tx.query("UPDATE contract_lines SET active = false WHERE estimate_version_id = $1", [p.id]);
    await tx.query("UPDATE billing_milestones SET active = false, status = 'cancelled' WHERE estimate_version_id = $1", [p.id]);
  }
  await tx.query("UPDATE estimate_versions SET status = 'accepted', decided_at = now() WHERE id = $1", [v.id]);
  await tx.query("UPDATE rate_card_versions SET locked = true WHERE id = $1", [v.rate_card_version_id]);

  // Approved rooms become project records (repeat links set after all rows exist).
  for (const [i, r] of snap.inputs.rooms.entries()) {
    await tx.query(
      `INSERT INTO rooms (id, org_id, project_id, code, name, template_key, sqft, complexity, condition, revision_rounds, notes, exclusions, dependencies, sort)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, sqft = EXCLUDED.sqft, complexity = EXCLUDED.complexity,
         condition = EXCLUDED.condition, revision_rounds = EXCLUDED.revision_rounds, notes = EXCLUDED.notes,
         exclusions = EXCLUDED.exclusions, dependencies = EXCLUDED.dependencies, sort = EXCLUDED.sort`,
      [r.id, v.org_id, v.project_id, r.code, r.name, r.templateKey, r.sqft, r.complexity, r.condition, r.revisionRounds, r.notes, r.exclusions, r.dependencies, i],
    );
  }
  for (const r of snap.inputs.rooms) {
    await tx.query("UPDATE rooms SET repeat_of_room_id = $2 WHERE id = $1 AND project_id = $3", [r.id, r.repeatOfRoomId, v.project_id]);
  }
  const lineIds = new Map(
    (await tx.query("SELECT id, line_key FROM estimate_line_items WHERE version_id = $1", [v.id])).map((x) => [x.line_key, x.id]),
  );
  const selections = new Map(snap.inputs.selections.map((s) => [s.id, s]));
  for (const l of snap.result.lines) {
    const sel = selections.get(l.id);
    const [cl] = await tx.query(
      `INSERT INTO contract_lines (org_id, project_id, estimate_version_id, source_line_id, room_id, label, bucket, method, role_code,
         approved_hours_ch, cap_hours_ch, client_rate_cents, contract_cents, tax_class, billing_source, unit_price_cents, months)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [
        v.org_id, v.project_id, v.id, lineIds.get(l.id) ?? null, l.roomId, l.label, l.bucket, l.method, l.role, l.hoursCh,
        l.method === "capped_hourly" ? sel?.billing.capCh ?? l.hoursCh : null, l.clientRateCents, l.netCents, l.taxClass,
        billingSourceOf(l.method, l.bucket), l.unitPriceCents, l.method === "retainer" ? l.quantity : null,
      ],
    );
    // Suggested task per service line (Section 12): the estimate's hours become the task budget.
    if (l.bucket === "services" && l.hoursCh > 0) {
      await tx.query(
        `INSERT INTO tasks (org_id, project_id, room_id, contract_line_id, name, estimated_ch, sort)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [v.org_id, v.project_id, l.roomId, cl!.id, l.label, l.hoursCh, snap.result.lines.indexOf(l)],
      );
    }
  }
  // Re-point open (unbilled) time and tasks from superseded lines to the matching new line.
  for (const p of prior) {
    await tx.query(
      `UPDATE time_entries t SET contract_line_id = n.id
       FROM contract_lines o, contract_lines n
       WHERE t.contract_line_id = o.id AND o.estimate_version_id = $1 AND n.estimate_version_id = $2
         AND n.label = o.label AND n.room_id IS NOT DISTINCT FROM o.room_id
         AND NOT EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = t.id AND ite.active)`,
      [p.id, v.id],
    );
    await tx.query("UPDATE tasks SET status = 'cancelled' WHERE contract_line_id IN (SELECT id FROM contract_lines WHERE estimate_version_id = $1) AND status IN ('open') AND NOT EXISTS (SELECT 1 FROM time_entries te WHERE te.task_id = tasks.id)", [p.id]);
  }
  // The accepted payment schedule becomes billable milestones (final milestone of each basis absorbs rounding).
  const schedule = snap.result.schedule;
  for (const [i, m] of schedule.entries()) {
    const isFinal = !schedule.slice(i + 1).some((x) => x.basis === m.basis);
    await tx.query(
      `INSERT INTO billing_milestones (org_id, project_id, estimate_version_id, label, basis, share_ppm, amount_cents, trigger_text, sort, is_final)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [v.org_id, v.project_id, v.id, m.label, m.basis, m.sharePpm, m.amountCents, m.trigger, i, isFinal],
    );
  }
  await tx.query("UPDATE projects SET status = 'active' WHERE id = $1 AND status IN ('intake','estimating','proposed')", [v.project_id]);
  return { approvalId: a!.id, acceptedAt: a!.created_at, snapshotSha256: s!.sha256 };
}

export async function staffRecordAcceptance(db: Db, userId: string, versionId: string, actor: Omit<AcceptanceActor, "userId" | "via">) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId);
    const m = await requireStaff(tx, userId, v.org_id);
    if (!m.isOwner && m.role !== "design_manager") throw forbidden("Only the owner or a design manager can record client acceptance.");
    return acceptVersion(tx, versionId, { ...actor, userId, via: "staff_recorded" });
  });
}

export async function rejectVersion(db: Db, userId: string, versionId: string, actor: { name: string; email: string; note: string; ip: string | null; userAgent: string | null }) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    await requireStaff(tx, userId, v.org_id);
    if (v.status !== "submitted") throw conflict(`This proposal is ${v.status}.`);
    const [s] = await tx.query("SELECT sha256 FROM document_snapshots WHERE id = $1", [v.snapshot_id]);
    await tx.query(
      `INSERT INTO approval_records (org_id, entity, entity_id, kind, decision, actor_user_id, actor_name, actor_email, document_version, snapshot_sha256, note, ip, user_agent)
       VALUES ($1, 'estimate_versions', $2, 'proposal_response', 'rejected', $3, $4, $5, $6, $7, $8, $9, $10)`,
      [v.org_id, v.id, userId, actor.name || "Client", actor.email, v.version_number, s!.sha256, actor.note, actor.ip, actor.userAgent],
    );
    await tx.query("UPDATE estimate_versions SET status = 'rejected', decided_at = now() WHERE id = $1", [v.id]);
    return { ok: true };
  });
}

export async function withdrawVersion(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    await requireStaff(tx, userId, v.org_id);
    if (v.status !== "submitted") throw conflict(`Only issued proposals can be withdrawn; this one is ${v.status}.`);
    await tx.query("UPDATE estimate_versions SET status = 'withdrawn', decided_at = now() WHERE id = $1", [v.id]);
    return { ok: true };
  });
}

/** New draft version copied from the latest version. Keeps the same rate card version (no silent rate change). */
export async function reviseEstimate(db: Db, userId: string, estimateId: string) {
  return db.system(async (tx) => {
    const [latest] = await tx.query(
      "SELECT * FROM estimate_versions WHERE estimate_id = $1 ORDER BY version_number DESC LIMIT 1 FOR UPDATE",
      [estimateId],
    );
    if (!latest) throw notFound("Estimate not found");
    await requireStaff(tx, userId, latest.org_id);
    if (latest.status === "draft") throw conflict("A draft revision already exists.", { versionId: latest.id });
    const [v] = await tx.query(
      `INSERT INTO estimate_versions (org_id, estimate_id, version_number, inputs, rate_card_version_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [latest.org_id, estimateId, latest.version_number + 1, JSON.stringify(latest.inputs), latest.rate_card_version_id, userId],
    );
    const [e] = await tx.query("SELECT project_id FROM estimates WHERE id = $1", [estimateId]);
    const c = await computeDraft(tx, latest.org_id, e!.project_id, latest.rate_card_version_id, latest.inputs);
    await persistComputation(tx, { ...v, inputs: latest.inputs }, latest.inputs, c);
    return { versionId: v!.id as string, versionNumber: v!.version_number as number };
  });
}

/** Explicitly move a draft onto the current master rate card (audited). */
export async function applyCurrentRates(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const v = await loadVersion(tx, versionId, true);
    await requireStaff(tx, userId, v.org_id);
    if (v.status !== "draft") throw conflict("Only drafts can change rate card.");
    const current = await currentRateCardVersionId(tx, v.org_id);
    if (current === v.rate_card_version_id) return { changed: false };
    await tx.query("UPDATE estimate_versions SET rate_card_version_id = $2 WHERE id = $1", [v.id, current]);
    await tx.query(
      `INSERT INTO audit_events (org_id, actor_user_id, entity, entity_id, action, before, after)
       VALUES ($1, $2, 'estimate_versions', $3, 'rate_card_changed', $4, $5)`,
      [v.org_id, userId, v.id, JSON.stringify({ rateCardVersionId: v.rate_card_version_id }), JSON.stringify({ rateCardVersionId: current })],
    );
    const c = await computeDraft(tx, v.org_id, v.project_id, current, v.inputs);
    await persistComputation(tx, v, v.inputs, c);
    return { changed: true };
  });
}

/** Duplicate an estimate (same or another project) with fresh ids — the fast path for returning clients. */
export async function duplicateEstimate(db: Db, userId: string, estimateId: string, targetProjectId: string) {
  const source = await db.system(async (tx) => {
    const [latest] = await tx.query(
      "SELECT v.*, e.title FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id WHERE v.estimate_id = $1 ORDER BY v.version_number DESC LIMIT 1",
      [estimateId],
    );
    if (!latest) throw notFound("Estimate not found");
    await requireStaff(tx, userId, latest.org_id);
    return latest;
  });
  const created = await createEstimate(db, userId, { projectId: targetProjectId, title: `${source.title} (copy)` });
  const draft = remapIds(source.inputs as DraftInputs);
  await saveDraft(db, userId, created.versionId, draft, { trusted: true });
  return created;
}

export function remapIds(d: DraftInputs): DraftInputs {
  const map = new Map<string, string>();
  const id = (old: string) => {
    if (!map.has(old)) map.set(old, crypto.randomUUID());
    return map.get(old)!;
  };
  const rooms = d.rooms.map((r) => ({ ...r, id: id(r.id) }));
  const ref = (x: string | null) => (x ? map.get(x) ?? null : null);
  return {
    ...d,
    rooms: rooms.map((r) => ({ ...r, repeatOfRoomId: ref(r.repeatOfRoomId) })),
    selections: d.selections.map((s) => ({ ...s, id: id(s.id), roomId: ref(s.roomId) })),
    customLines: d.customLines.map((c) => ({ ...c, id: id(c.id), roomId: ref(c.roomId) })),
    discounts: d.discounts.map((x) => ({ ...x, id: id(x.id), targetId: x.scope === "project" ? null : ref(x.targetId) })),
  };
}
