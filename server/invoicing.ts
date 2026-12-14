/**
 * Phase 2 — change orders, billing milestones, invoices, payments, deposits, credits and refunds
 * (Sections 14–17). Every invoice line traces to approved scope (a contract line, an accepted change
 * order or an approved expense). Every billable item is claimed at most once across live invoices,
 * enforced by unique indexes, so concurrent or repeated generation can never double bill.
 */
import { z } from "zod";
import { agingBucket, applyCap, changeOrderSummary, computeInvoiceTax, splitMilestone, type InvoiceTaxProfile } from "../src/domain/billing";
import { billingSourceOf } from "../src/domain/billingRules";
import { applyPpm, hoursTimesRate, sum } from "../src/domain/money";
import { BILLING_METHODS, ROLE_CODES, TAX_CLASSES, type TaxClass, type TaxProfile } from "../src/domain/types";
import { rowToTaxProfile } from "./catalog";
import { addDays, approval, audit, loadOrg, nextNumber, notify, num, requireFinance, requireManager, requireMember, requireStaffM, requireText, setAuditReason, snapshot, today, type Row } from "./common";
import type { Db, Tx } from "./db";
import { conflict, forbidden, notFound, unprocessable } from "./errors";
import type { Membership } from "./estimates";
import { billingSettings } from "./work";

/* ───────── Project context ───────── */

export async function projectTaxProfile(tx: Tx, projectId: string): Promise<TaxProfile | null> {
  const [s] = await tx.query(
    `SELECT ds.internal_json FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN document_snapshots ds ON ds.id = v.snapshot_id
     WHERE e.project_id = $1 AND v.status = 'accepted' ORDER BY v.decided_at DESC LIMIT 1`,
    [projectId],
  );
  return (s?.internal_json?.inputs?.taxProfile as TaxProfile | undefined) ?? null;
}

const toInvoiceProfile = (p: TaxProfile | null): InvoiceTaxProfile | null =>
  p ? { ratePpm: p.ratePpm, taxableClasses: p.taxableClasses, exempt: !!p.exemption } : null;

/* ───────── Approved scope ───────── */

/** Scope lines a member can log time against. Contract amounts are shown only to finance. */
export async function listScope(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    const rows = await tx.query(
      `SELECT cl.id, cl.label, cl.room_id, r.name AS room_name, cl.bucket, cl.method, cl.role_code, cl.billing_source, cl.change_order_id,
         cl.approved_hours_ch, cl.cap_hours_ch, cl.contract_cents, cl.client_rate_cents, cl.amends_contract_line_id,
         COALESCE((SELECT sum(a.cap_hours_ch) FROM contract_lines a WHERE a.amends_contract_line_id = cl.id AND a.active), 0)::int AS extra_cap_ch,
         COALESCE((SELECT sum(a.approved_hours_ch) FROM contract_lines a WHERE a.amends_contract_line_id = cl.id AND a.active), 0)::int AS extra_hours_ch,
         COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.contract_line_id = cl.id AND te.status <> 'rejected'), 0)::int AS used_ch
       FROM contract_lines cl LEFT JOIN rooms r ON r.id = cl.room_id
       WHERE cl.project_id = $1 AND cl.active ORDER BY cl.change_order_id NULLS FIRST, cl.created_at`,
      [projectId],
    );
    return rows.map((r) => {
      const out: Row = { ...r, approved_hours_ch: num(r.approved_hours_ch) + num(r.extra_hours_ch), cap_hours_ch: r.cap_hours_ch === null ? null : num(r.cap_hours_ch) + num(r.extra_cap_ch) };
      if (!m.canSeeCosts) {
        delete out.contract_cents;
        delete out.client_rate_cents;
      } else {
        out.contract_cents = num(r.contract_cents);
        out.client_rate_cents = num(r.client_rate_cents);
      }
      return out;
    });
  });
}

/* ───────── Change orders (Section 14) ───────── */

const CO_CATEGORIES = [
  "additional_rooms", "increased_area", "extra_revisions", "additional_meetings", "furniture_substitution",
  "vendor_price_increase", "additional_site_visits", "expedited_work", "new_requirements", "scope_removal", "other",
] as const;

const coHeaderSchema = z.object({
  title: z.string().trim().min(1).max(200),
  category: z.enum(CO_CATEGORIES),
  reason: z.string().trim().min(1).max(2000),
  explanation: z.string().max(8000).default(""),
  scheduleEffectDays: z.number().int().min(-365).max(365).default(0),
});

const coLineSchema = z.object({
  roomId: z.string().uuid().nullable().default(null),
  amendsContractLineId: z.string().uuid().nullable().default(null),
  label: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(""),
  bucket: z.enum(["services", "goods", "pass_through"]),
  method: z.enum(BILLING_METHODS),
  roleCode: z.enum(ROLE_CODES).nullable().default(null),
  hoursCh: z.number().int().min(-100_000).max(100_000).default(0),
  capHoursCh: z.number().int().min(-100_000).max(100_000).nullable().default(null),
  rateCents: z.number().int().min(0).max(10_000_000).default(0),
  /** Omitted for hourly lines → hours × rate. Signed: negative lines remove scope. */
  amountCents: z.number().int().min(-1_000_000_000).max(1_000_000_000).nullable().default(null),
  taxClass: z.enum(TAX_CLASSES),
});

export function coLineAmount(l: z.infer<typeof coLineSchema>): number {
  if (l.amountCents !== null) return l.amountCents;
  return hoursTimesRate(l.capHoursCh ?? l.hoursCh, l.rateCents);
}

async function activeContractCents(tx: Tx, projectId: string) {
  const [r] = await tx.query("SELECT COALESCE(sum(contract_cents), 0) AS c FROM contract_lines WHERE project_id = $1 AND active", [projectId]);
  return num(r!.c);
}

export async function listChangeOrders(db: Db, userId: string, projectId: string | null) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    return tx.query(
      `SELECT co.id, co.project_id, p.name AS project_name, co.number, co.title, co.category, co.reason, co.status, co.amount_cents, co.tax_cents,
         co.original_contract_cents, co.revised_contract_cents, co.schedule_effect_days, co.created_at, co.submitted_at, co.decided_at
       FROM change_orders co JOIN projects p ON p.id = co.project_id
       WHERE co.org_id = $1 AND ($2::uuid IS NULL OR co.project_id = $2) ORDER BY co.created_at DESC`,
      [m.orgId, projectId],
    );
  });
}

export async function getChangeOrder(db: Db, userId: string, id: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId);
    const lines = await tx.query(
      `SELECT l.*, r.name AS room_name, cl.label AS amends_label FROM change_order_lines l
       LEFT JOIN rooms r ON r.id = l.room_id LEFT JOIN contract_lines cl ON cl.id = l.amends_contract_line_id
       WHERE l.change_order_id = $1 ORDER BY l.sort`,
      [id],
    );
    const [p] = await tx.query("SELECT p.name, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = $1", [co.project_id]);
    const currentContract = await activeContractCents(tx, co.project_id);
    let approvalRow: Row | null | undefined = null;
    if (co.approval_id) [approvalRow] = await tx.query("SELECT actor_name, actor_email, note, created_at, snapshot_sha256 FROM approval_records WHERE id = $1", [co.approval_id]);
    return { ...co, project_name: p!.name, client_name: p!.client_name, lines, current_contract_cents: currentContract, approval: approvalRow };
  });
}

export async function createChangeOrder(db: Db, userId: string, projectId: string, input: unknown) {
  const h = coHeaderSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    const [hasContract] = await tx.query("SELECT 1 FROM contract_lines WHERE project_id = $1 AND active LIMIT 1", [projectId]);
    if (!hasContract) throw conflict("A change order modifies an accepted proposal. Record the client's acceptance first.");
    const number = await nextNumber(tx, m.orgId, "change_order", "CO");
    const [co] = await tx.query(
      `INSERT INTO change_orders (org_id, project_id, number, title, category, reason, explanation, schedule_effect_days, amount_cents, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9) RETURNING id, number`,
      [m.orgId, projectId, number, h.title, h.category, h.reason, h.explanation, h.scheduleEffectDays, m.userId],
    );
    return { id: co!.id as string, number: co!.number as string };
  });
}

export async function saveChangeOrder(db: Db, userId: string, id: string, input: unknown) {
  const d = coHeaderSchema.extend({ lines: z.array(coLineSchema).max(200) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId, { lock: true });
    if (co.status !== "draft") throw conflict(`Change order ${co.number} is ${co.status} and can no longer be edited.`);
    for (const l of d.lines) {
      if (l.roomId) {
        const [r] = await tx.query("SELECT 1 FROM rooms WHERE id = $1 AND project_id = $2", [l.roomId, co.project_id]);
        if (!r) throw unprocessable(`Room for "${l.label}" is not part of this project.`);
      }
      if (l.amendsContractLineId) {
        const [cl] = await tx.query("SELECT method FROM contract_lines WHERE id = $1 AND project_id = $2 AND active", [l.amendsContractLineId, co.project_id]);
        if (!cl) throw unprocessable(`"${l.label}" amends a line that is not in the approved contract.`);
      }
    }
    await tx.query("DELETE FROM change_order_lines WHERE change_order_id = $1", [id]);
    for (const [i, l] of d.lines.entries()) {
      await tx.query(
        `INSERT INTO change_order_lines (org_id, change_order_id, room_id, amends_contract_line_id, label, description, bucket, method, role_code,
           hours_ch, cap_hours_ch, rate_cents, amount_cents, tax_class, sort)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [m.orgId, id, l.roomId, l.amendsContractLineId, l.label, l.description, l.bucket, l.method, l.roleCode, l.hoursCh, l.capHoursCh, l.rateCents, coLineAmount(l), l.taxClass, i],
      );
    }
    const original = await activeContractCents(tx, co.project_id);
    const s = changeOrderSummary(original, d.lines.map(coLineAmount));
    await tx.query(
      `UPDATE change_orders SET title = $2, category = $3, reason = $4, explanation = $5, schedule_effect_days = $6, amount_cents = $7,
         original_contract_cents = $8, revised_contract_cents = $9 WHERE id = $1`,
      [id, d.title, d.category, d.reason, d.explanation, d.scheduleEffectDays, s.modificationCents, s.originalContractCents, s.revisedContractCents],
    );
    return { ...s };
  });
}

export async function deleteChangeOrder(db: Db, userId: string, id: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId, { lock: true });
    if (co.status !== "draft") throw conflict("Only draft change orders can be deleted. Withdraw it instead.");
    await tx.query("DELETE FROM change_orders WHERE id = $1", [id]);
    return { ok: true };
  });
}

/** Issue a change order to the client: locks it with an immutable snapshot (owner or design manager). */
export async function submitChangeOrder(db: Db, userId: string, id: string) {
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId, { lock: true });
    if (co.status !== "draft") throw conflict(`Change order ${co.number} is already ${co.status}.`);
    const lines = await tx.query("SELECT * FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort", [id]);
    if (!lines.length) throw unprocessable("Add at least one line describing the change.");
    if (lines.some((l) => l.tax_class === "unclassified")) throw unprocessable("Every change-order line needs a tax classification.");
    const original = await activeContractCents(tx, co.project_id);
    const s = changeOrderSummary(original, lines.map((l) => num(l.amount_cents)));
    const tp = await projectTaxProfile(tx, co.project_id);
    const tax = computeInvoiceTax(lines.map((l) => ({ amountCents: num(l.amount_cents), taxClass: l.tax_class as TaxClass })), toInvoiceProfile(tp));
    const [p] = await tx.query("SELECT p.name, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = $1", [co.project_id]);
    const doc = {
      number: co.number, title: co.title, category: co.category, reason: co.reason, explanation: co.explanation, scheduleEffectDays: co.schedule_effect_days,
      project: p!.name, client: p!.client_name,
      lines: lines.map((l) => ({ label: l.label, description: l.description, method: l.method, hoursCh: l.hours_ch, capHoursCh: l.cap_hours_ch, rateCents: num(l.rate_cents), amountCents: num(l.amount_cents), taxClass: l.tax_class })),
      ...s, estimatedTaxCents: tax.taxCents, taxJurisdiction: tp?.jurisdiction ?? null,
    };
    const snap = await snapshot(tx, m, "change_orders", id, "change_order", doc, doc);
    await tx.query(
      `UPDATE change_orders SET status = 'submitted', submitted_at = now(), snapshot_id = $2, amount_cents = $3, original_contract_cents = $4,
         revised_contract_cents = $5, tax_cents = $6 WHERE id = $1`,
      [id, snap.id, s.modificationCents, s.originalContractCents, s.revisedContractCents, tax.taxCents],
    );
    return { snapshotSha256: snap.sha, ...s, estimatedTaxCents: tax.taxCents };
  });
}

/**
 * Records the client's decision (staff-recorded, e.g. signed PDF or written email). On acceptance the
 * change becomes approved scope: new contract lines (traced to the change order), tasks, and an updated budget.
 */
export async function decideChangeOrder(db: Db, userId: string, id: string, input: unknown) {
  const d = z.object({ decision: z.enum(["accepted", "rejected"]), name: z.string().trim().min(1).max(200), email: z.string().max(200).default(""), note: z.string().max(2000).default("") }).parse(input);
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId, { lock: true });
    if (co.status !== "submitted") throw conflict(`Change order ${co.number} is ${co.status}; only issued change orders can be decided.`);
    const [snap] = await tx.query("SELECT sha256 FROM document_snapshots WHERE id = $1", [co.snapshot_id]);
    const approvalId = await approval(tx, m, {
      entity: "change_orders", entityId: id, kind: "change_order_acceptance:staff_recorded", decision: d.decision,
      actorName: d.name, actorEmail: d.email, note: d.note, sha: snap?.sha256 ?? null,
    });
    await tx.query("UPDATE change_orders SET status = $2, decided_at = now(), approval_id = $3 WHERE id = $1", [id, d.decision, approvalId]);
    if (d.decision === "accepted") {
      const lines = await tx.query("SELECT * FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort", [id]);
      for (const l of lines) {
        const source = billingSourceOf(l.method, l.bucket);
        const [cl] = await tx.query(
          `INSERT INTO contract_lines (org_id, project_id, change_order_id, room_id, label, bucket, method, role_code, approved_hours_ch, cap_hours_ch,
             client_rate_cents, contract_cents, tax_class, billing_source, amends_contract_line_id, unit_price_cents, months)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
          [
            m.orgId, co.project_id, id, l.room_id, `${co.number}: ${l.label}`, l.bucket, l.method, l.role_code, l.hours_ch, l.cap_hours_ch,
            l.rate_cents, l.amount_cents, l.tax_class, source, l.amends_contract_line_id, source === "retainer" ? l.amount_cents : 0, source === "retainer" ? 1 : null,
          ],
        );
        if (l.bucket === "services" && num(l.hours_ch) > 0 && !l.amends_contract_line_id) {
          await tx.query("INSERT INTO tasks (org_id, project_id, room_id, contract_line_id, name, estimated_ch, sort) VALUES ($1, $2, $3, $4, $5, $6, 1000)", [m.orgId, co.project_id, l.room_id, cl!.id, `${co.number}: ${l.label}`, l.hours_ch]);
        }
        if (l.amends_contract_line_id && num(l.hours_ch) !== 0) {
          await tx.query("UPDATE tasks SET estimated_ch = GREATEST(0, estimated_ch + $2) WHERE contract_line_id = $1", [l.amends_contract_line_id, l.hours_ch]);
        }
      }
      await notify(tx, m.orgId, { kind: "change_order", title: `${co.number} accepted — contract updated`, entity: "change_orders", entityId: id, link: `/projects/${co.project_id}`, urgency: 3 });
    }
    return { ok: true, approvalId };
  });
}

export async function withdrawChangeOrder(db: Db, userId: string, id: string) {
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId, { lock: true });
    if (co.status !== "submitted") throw conflict("Only issued change orders can be withdrawn.");
    await tx.query("UPDATE change_orders SET status = 'withdrawn', decided_at = now() WHERE id = $1", [id]);
    return { ok: true };
  });
}

/* ───────── Billing milestones ───────── */

export async function markMilestoneReady(db: Db, userId: string, id: string, ready: boolean) {
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const ms = await loadOrg(tx, "billing_milestones", id, m.orgId, { lock: true });
    if (!ms.active || ms.status === "invoiced" || ms.status === "cancelled") throw conflict(`This milestone is ${ms.status}.`);
    await tx.query("UPDATE billing_milestones SET status = $2, ready_at = CASE WHEN $2 = 'ready' THEN now() END, ready_by = CASE WHEN $2 = 'ready' THEN $3::uuid END WHERE id = $1", [id, ready ? "ready" : "pending", m.userId]);
    await audit(tx, m, "billing_milestones", id, ready ? "milestone_ready" : "milestone_pending");
    if (ready) await notify(tx, m.orgId, { kind: "milestone_ready", title: `Milestone ready to invoice: ${ms.label}`, entity: "billing_milestones", entityId: id, link: `/invoices?tab=new&project=${ms.project_id}`, urgency: 2, dedupeKey: `milestone_ready:${id}` });
    return { ok: true };
  });
}

export async function listMilestones(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    const rows = await tx.query(
      `SELECT bm.id, bm.label, bm.basis, bm.share_ppm, bm.amount_cents, bm.trigger_text, bm.status, bm.is_final, bm.ready_at, bm.sort
       FROM billing_milestones bm WHERE bm.project_id = $1 AND bm.active ORDER BY bm.sort`,
      [projectId],
    );
    return rows.map((r) => ({ ...r, amount_cents: num(r.amount_cents) }));
  });
}

/* ───────── What can be billed (preview) ───────── */

interface DraftLine {
  contractLineId: string | null;
  changeOrderId: string | null;
  expenseId: string | null;
  milestoneId: string | null;
  milestoneLabel: string | null;
  roomId: string | null;
  description: string;
  quantityCh: number | null;
  rateCents: number | null;
  amountCents: number;
  taxClass: TaxClass;
  sourceKind: "milestone" | "time" | "retainer" | "expense" | "change_order";
  periodLabel: string;
  detail: unknown[];
  timeEntryIds: string[];
  claim: { kind: "milestone" | "retainer" | "expense" | "change_order_line"; key: string } | null;
}

async function billedByLine(tx: Tx, projectId: string, kind: string): Promise<Map<string, number>> {
  const rows = await tx.query(
    `SELECT il.contract_line_id AS id, sum(il.amount_cents) AS a, sum(COALESCE(il.quantity_ch, 0)) AS q FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
     WHERE i.project_id = $1 AND i.status <> 'void' AND il.source_kind = $2 AND il.contract_line_id IS NOT NULL GROUP BY il.contract_line_id`,
    [projectId, kind],
  );
  return new Map(rows.map((r) => [r.id as string, kind === "time" ? num(r.q) : num(r.a)]));
}

async function milestoneLines(tx: Tx, ms: Row, pendingByLine: Map<string, number> = new Map()): Promise<DraftLine[]> {
  const lines = await tx.query(
    `SELECT id, label, room_id, contract_cents, tax_class FROM contract_lines
     WHERE estimate_version_id = $1 AND active AND billing_source = 'schedule' AND bucket = $2 ORDER BY created_at, id`,
    [ms.estimate_version_id, ms.basis],
  );
  const billed = await billedByLine(tx, ms.project_id, "milestone");
  // Include milestones already split earlier in the same invoice, so a final milestone never over-bills.
  for (const [k, v] of pendingByLine) billed.set(k, (billed.get(k) ?? 0) + v);
  const parts = splitMilestone(lines.map((l) => ({ contractLineId: l.id, contractCents: num(l.contract_cents) })), num(ms.amount_cents), ms.is_final, billed);
  return parts
    .map((p, i) => ({ p, l: lines[i]! }))
    .filter(({ p }) => p.amountCents !== 0)
    .map(({ p, l }) => ({
      contractLineId: l.id, changeOrderId: null, expenseId: null, milestoneId: ms.id, milestoneLabel: ms.label, roomId: l.room_id,
      description: l.label, quantityCh: null, rateCents: null, amountCents: p.amountCents, taxClass: l.tax_class, sourceKind: "milestone" as const,
      periodLabel: "", detail: [], timeEntryIds: [], claim: null,
    }));
}

/** Approved, billable, not-yet-invoiced time on time-billed scope, with caps applied (oldest first). */
async function timeLines(tx: Tx, projectId: string, contractLineIds: string[] | null, through: string | null) {
  const lines = await tx.query(
    `SELECT cl.*, COALESCE((SELECT sum(a.cap_hours_ch) FROM contract_lines a WHERE a.amends_contract_line_id = cl.id AND a.active), 0) AS extra_cap
     FROM contract_lines cl WHERE cl.project_id = $1 AND cl.active AND cl.billing_source = 'time' AND ($2::uuid[] IS NULL OR cl.id = ANY($2))`,
    [projectId, contractLineIds],
  );
  const billedCh = await billedByLine(tx, projectId, "time");
  const out: DraftLine[] = [];
  const overCap: { contractLineId: string; label: string; overCapCh: number }[] = [];
  for (const cl of lines) {
    const entries = await tx.query(
      `SELECT te.id, te.work_date, te.billable_ch, te.billing_rate_cents, te.description, tm.name AS member_name
       FROM time_entries te JOIN team_members tm ON tm.id = te.team_member_id
       WHERE te.contract_line_id = $1 AND te.status = 'approved' AND te.billable AND te.billable_ch > 0 AND ($2::date IS NULL OR te.work_date <= $2)
         AND NOT EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = te.id AND ite.active)
       ORDER BY te.work_date, te.created_at, te.id`,
      [cl.id, through],
    );
    if (!entries.length) continue;
    const cap = cl.cap_hours_ch === null ? null : num(cl.cap_hours_ch) + num(cl.extra_cap);
    const split = applyCap(entries.map((e) => ({ id: e.id, ch: num(e.billable_ch) })), cap, billedCh.get(cl.id) ?? 0);
    const used = split.map((s, i) => ({ s, e: entries[i]! })).filter(({ s }) => s.billableCh > 0);
    const over = sum(split.map((s) => s.overCapCh));
    if (over > 0) overCap.push({ contractLineId: cl.id, label: cl.label, overCapCh: over });
    if (!used.length) continue;
    const qty = sum(used.map(({ s }) => s.billableCh));
    const amount = sum(used.map(({ s, e }) => hoursTimesRate(s.billableCh, num(e.billing_rate_cents) || num(cl.client_rate_cents))));
    out.push({
      contractLineId: cl.id, changeOrderId: cl.change_order_id, expenseId: null, milestoneId: null, milestoneLabel: null, roomId: cl.room_id,
      description: cl.label, quantityCh: qty, rateCents: num(cl.client_rate_cents), amountCents: amount, taxClass: cl.tax_class, sourceKind: "time",
      periodLabel: "",
      detail: used.map(({ s, e }) => ({ date: String(e.work_date).slice(0, 10), member: e.member_name, description: e.description, ch: s.billableCh, overCapCh: num(e.billable_ch) - s.billableCh })),
      timeEntryIds: used.map(({ e }) => e.id), claim: null,
    });
  }
  return { lines: out, overCap };
}

async function retainerItems(tx: Tx, projectId: string) {
  const lines = await tx.query("SELECT * FROM contract_lines WHERE project_id = $1 AND active AND billing_source = 'retainer' ORDER BY created_at", [projectId]);
  const claimed = new Set((await tx.query("SELECT item_key FROM invoice_claims WHERE kind = 'retainer' AND active AND item_key LIKE ANY($1)", [lines.map((l) => `${l.id}:%`)])).map((r) => r.item_key as string));
  const items: DraftLine[] = [];
  for (const cl of lines) {
    const months = Math.max(1, num(cl.months) || 1);
    const unit = num(cl.unit_price_cents) || Math.floor(num(cl.contract_cents) / months);
    for (let n = 1; n <= months; n++) {
      const key = `${cl.id}:${n}`;
      if (claimed.has(key)) continue;
      const amount = n < months ? unit : num(cl.contract_cents) - unit * (months - 1);
      items.push({
        contractLineId: cl.id, changeOrderId: cl.change_order_id, expenseId: null, milestoneId: null, milestoneLabel: null, roomId: cl.room_id,
        description: `${cl.label} — month ${n} of ${months}`, quantityCh: null, rateCents: null, amountCents: amount, taxClass: cl.tax_class,
        sourceKind: "retainer", periodLabel: `Month ${n} of ${months}`, detail: [{ month: n }], timeEntryIds: [], claim: { kind: "retainer", key },
      });
    }
  }
  return items;
}

async function expenseItems(tx: Tx, projectId: string, ids: string[] | null) {
  const rows = await tx.query(
    `SELECT e.* FROM expenses e WHERE e.project_id = $1 AND e.status = 'approved' AND e.reimbursable AND ($2::uuid[] IS NULL OR e.id = ANY($2))
       AND NOT EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'expense' AND c.item_key = e.id::text AND c.active) ORDER BY e.incurred_on`,
    [projectId, ids],
  );
  return rows.map(
    (e): DraftLine => ({
      contractLineId: null, changeOrderId: null, expenseId: e.id, milestoneId: null, milestoneLabel: null, roomId: e.room_id,
      description: `Reimbursable: ${e.description} (${String(e.incurred_on).slice(0, 10)})`, quantityCh: null, rateCents: null,
      amountCents: num(e.amount_cents) + applyPpm(num(e.amount_cents), e.markup_ppm), taxClass: e.tax_class, sourceKind: "expense",
      periodLabel: "", detail: [], timeEntryIds: [], claim: { kind: "expense", key: e.id },
    }),
  );
}

async function changeOrderItems(tx: Tx, projectId: string, ids: string[] | null) {
  const rows = await tx.query(
    `SELECT cl.*, co.number FROM contract_lines cl JOIN change_orders co ON co.id = cl.change_order_id
     WHERE cl.project_id = $1 AND cl.active AND cl.billing_source = 'schedule' AND ($2::uuid[] IS NULL OR cl.id = ANY($2))
       AND NOT EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'change_order_line' AND c.item_key = cl.id::text AND c.active)
     ORDER BY co.number, cl.created_at`,
    [projectId, ids],
  );
  return rows.map(
    (cl): DraftLine => ({
      contractLineId: cl.id, changeOrderId: cl.change_order_id, expenseId: null, milestoneId: null, milestoneLabel: null, roomId: cl.room_id,
      description: cl.label, quantityCh: null, rateCents: null, amountCents: num(cl.contract_cents), taxClass: cl.tax_class, sourceKind: "change_order",
      periodLabel: "", detail: [], timeEntryIds: [], claim: { kind: "change_order_line", key: cl.id },
    }),
  );
}

/** Everything that could be invoiced on a project right now (finance only). */
export async function billables(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    const milestones = await tx.query(
      `SELECT bm.*, EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'milestone' AND c.item_key = bm.id::text AND c.active) AS claimed
       FROM billing_milestones bm WHERE bm.project_id = $1 AND bm.active ORDER BY bm.sort`,
      [projectId],
    );
    const msOut = [];
    for (const ms of milestones) {
      const preview = ms.claimed || ms.status === "cancelled" ? [] : await milestoneLines(tx, ms);
      msOut.push({ ...ms, amount_cents: num(ms.amount_cents), bill_amount_cents: sum(preview.map((l) => l.amountCents)) });
    }
    const time = await timeLines(tx, projectId, null, null);
    const [untraced] = await tx.query(
      `SELECT count(*)::int AS n, COALESCE(sum(te.billable_ch), 0)::int AS ch FROM time_entries te
       LEFT JOIN contract_lines cl ON cl.id = te.contract_line_id
       WHERE te.project_id = $1 AND te.status = 'approved' AND te.billable AND (te.contract_line_id IS NULL OR NOT cl.active)`,
      [projectId],
    );
    return {
      milestones: msOut,
      time: time.lines.map(({ timeEntryIds, ...l }) => ({ ...l, entries: timeEntryIds.length })),
      overCap: time.overCap,
      untracedTime: untraced,
      retainers: await retainerItems(tx, projectId),
      expenses: await expenseItems(tx, projectId, null),
      changeOrderLines: await changeOrderItems(tx, projectId, null),
    };
  });
}

/* ───────── Invoice generation ───────── */

const generateSchema = z.object({
  idempotencyKey: z.string().min(8).max(100),
  milestoneIds: z.array(z.string().uuid()).default([]),
  timeContractLineIds: z.array(z.string().uuid()).default([]),
  timeThrough: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  retainerKeys: z.array(z.string().regex(/^[0-9a-f-]{36}:\d{1,3}$/)).default([]),
  expenseIds: z.array(z.string().uuid()).default([]),
  changeOrderLineIds: z.array(z.string().uuid()).default([]),
  kind: z.enum(["standard", "deposit", "milestone", "hourly", "retainer", "expenses", "change_order", "final"]).nullable().default(null),
  detailMode: z.enum(["summary", "entries"]).default("summary"),
  notes: z.string().max(4000).default(""),
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  taxProfileId: z.string().uuid().nullable().default(null),
});

async function insertLines(tx: Tx, orgId: string, invoiceId: string, lines: DraftLine[], taxRatePpm: number, lineTax: number[], startSort = 0) {
  for (const [i, l] of lines.entries()) {
    const [row] = await tx.query(
      `INSERT INTO invoice_lines (org_id, invoice_id, contract_line_id, change_order_id, expense_id, billing_milestone_id, milestone_label, room_id, description,
         quantity_ch, rate_cents, amount_cents, tax_class, tax_rate_ppm, tax_cents, source_kind, period_label, sort, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
      [
        orgId, invoiceId, l.contractLineId, l.changeOrderId, l.expenseId, l.milestoneId, l.milestoneLabel, l.roomId, l.description, l.quantityCh,
        l.rateCents, l.amountCents, l.taxClass, lineTax[i]! > 0 ? taxRatePpm : 0, lineTax[i] ?? 0, l.sourceKind, l.periodLabel, startSort + i, JSON.stringify(l.detail),
      ],
    );
    for (const te of l.timeEntryIds) {
      await tx.query("INSERT INTO invoice_time_entries (org_id, invoice_line_id, time_entry_id) VALUES ($1, $2, $3)", [orgId, row!.id, te]);
    }
  }
}

async function claim(tx: Tx, orgId: string, invoiceId: string, kind: string, key: string) {
  try {
    await tx.query("INSERT INTO invoice_claims (org_id, invoice_id, kind, item_key) VALUES ($1, $2, $3, $4)", [orgId, invoiceId, kind, key]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw conflict("Some of these items are already on another invoice. Refresh and try again.");
    throw e;
  }
}

/** Recomputes tax and totals of a draft from its lines. */
async function recomputeDraft(tx: Tx, invoiceId: string) {
  const [inv] = await tx.query("SELECT * FROM invoices WHERE id = $1", [invoiceId]);
  const lines = await tx.query("SELECT id, amount_cents, tax_class FROM invoice_lines WHERE invoice_id = $1 ORDER BY sort, id", [invoiceId]);
  const profile: InvoiceTaxProfile | null = inv!.tax_jurisdiction
    ? { ratePpm: inv!.tax_rate_ppm, taxableClasses: (await taxClassesOf(tx, inv!.tax_profile_id)) ?? ["merchandise", "fabrication"], exempt: !!inv!.tax_exempt_certificate }
    : null;
  const tax = computeInvoiceTax(lines.map((l) => ({ amountCents: num(l.amount_cents), taxClass: l.tax_class })), profile);
  for (const [i, l] of lines.entries()) {
    await tx.query("UPDATE invoice_lines SET tax_cents = $2, tax_rate_ppm = $3 WHERE id = $1", [l.id, tax.lineTaxCents[i], tax.lineTaxCents[i]! > 0 ? inv!.tax_rate_ppm : 0]);
  }
  await tx.query("UPDATE invoices SET subtotal_cents = $2, tax_cents = $3, total_cents = GREATEST(0, $4) WHERE id = $1", [invoiceId, tax.subtotalCents, tax.taxCents, tax.totalCents]);
  return tax;
}

async function taxClassesOf(tx: Tx, profileId: string | null): Promise<TaxClass[] | null> {
  if (!profileId) return null;
  const [p] = await tx.query("SELECT * FROM tax_profiles WHERE id = $1", [profileId]);
  return p ? rowToTaxProfile(p).taxableClasses : null;
}

/**
 * Builds a draft invoice from chosen billable items. Idempotent: the same key returns the same invoice.
 * Nothing is sent to the client; issuing is a separate, explicit step.
 */
export async function generateInvoice(db: Db, userId: string, projectId: string, input: unknown) {
  const g = generateSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const project = await loadOrg(tx, "projects", projectId, m.orgId, { lock: true });
    const [existing] = await tx.query("SELECT id, project_id FROM invoices WHERE org_id = $1 AND idempotency_key = $2", [m.orgId, g.idempotencyKey]);
    if (existing) {
      if (existing.project_id !== projectId) throw conflict("That request key was already used for another project.");
      return { invoiceId: existing.id as string, existing: true };
    }
    const lines: DraftLine[] = [];
    const claims: { kind: string; key: string }[] = [];
    let hasFinal = false;
    const chosen: Row[] = [];
    for (const id of new Set(g.milestoneIds)) {
      const ms = await loadOrg(tx, "billing_milestones", id, m.orgId, { lock: true });
      if (ms.project_id !== projectId || !ms.active) throw notFound("Milestone not found");
      if (ms.status !== "ready") throw conflict(`Milestone "${ms.label}" is ${ms.status}. Mark it ready when its trigger is met.`);
      chosen.push(ms);
    }
    const pendingByLine = new Map<string, number>();
    for (const ms of chosen.sort((a, b) => a.sort - b.sort)) {
      hasFinal ||= ms.is_final;
      claims.push({ kind: "milestone", key: ms.id });
      const ml = await milestoneLines(tx, ms, pendingByLine);
      for (const l of ml) pendingByLine.set(l.contractLineId!, (pendingByLine.get(l.contractLineId!) ?? 0) + l.amountCents);
      lines.push(...ml);
    }
    const overCap: { label: string; overCapCh: number }[] = [];
    if (g.timeContractLineIds.length) {
      const t = await timeLines(tx, projectId, g.timeContractLineIds, g.timeThrough);
      lines.push(...t.lines);
      overCap.push(...t.overCap);
    }
    if (g.retainerKeys.length) {
      const all = await retainerItems(tx, projectId);
      for (const k of g.retainerKeys) {
        const item = all.find((x) => x.claim!.key === k);
        if (!item) throw conflict("A retainer month is not available to invoice (already billed or not in the contract).");
        lines.push(item);
      }
    }
    if (g.expenseIds.length) {
      const ex = await expenseItems(tx, projectId, g.expenseIds);
      if (ex.length !== new Set(g.expenseIds).size) throw conflict("Some expenses are not approved, not reimbursable or already invoiced.");
      lines.push(...ex);
    }
    if (g.changeOrderLineIds.length) {
      const co = await changeOrderItems(tx, projectId, g.changeOrderLineIds);
      if (co.length !== new Set(g.changeOrderLineIds).size) throw conflict("Some change-order lines are not billable or already invoiced.");
      lines.push(...co);
    }
    for (const l of lines) if (l.claim) claims.push(l.claim);
    if (!lines.length && !claims.length) throw unprocessable("Choose at least one billable item.");
    if (!lines.length) throw unprocessable("These milestones have nothing left to bill.");

    // Tax profile: explicit choice, else the accepted proposal's (including any recorded exemption).
    let tp: TaxProfile | null = null;
    if (g.taxProfileId) tp = rowToTaxProfile(await loadOrg(tx, "tax_profiles", g.taxProfileId, m.orgId));
    else tp = await projectTaxProfile(tx, projectId);

    const kinds = new Set(lines.map((l) => l.sourceKind));
    const kind = g.kind ?? (hasFinal ? "final" : kinds.size > 1 ? "standard" : ({ milestone: "milestone", time: "hourly", retainer: "retainer", expense: "expenses", change_order: "change_order" } as const)[[...kinds][0]!]);
    const [inv] = await tx.query(
      `INSERT INTO invoices (org_id, project_id, client_id, idempotency_key, kind, detail_mode, notes, period_start, period_end, tax_profile_id,
         tax_jurisdiction, tax_rate_ppm, tax_exempt_certificate, tax_exempt_authorized_by, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [
        m.orgId, projectId, project.client_id, g.idempotencyKey, kind, g.detailMode, g.notes, g.periodStart, g.periodEnd, g.taxProfileId,
        tp?.jurisdiction ?? "", tp?.ratePpm ?? 0, tp?.exemption?.certificateRef ?? "", tp?.exemption?.authorizedBy ?? "", m.userId,
      ],
    );
    const invoiceId = inv!.id as string;
    for (const c of claims) await claim(tx, m.orgId, invoiceId, c.kind, c.key);
    await insertLines(tx, m.orgId, invoiceId, lines, tp?.ratePpm ?? 0, lines.map(() => 0));
    if (g.taxProfileId === null && tp) {
      // Project profile came from the snapshot; keep its taxable classes on the invoice via the live profile id when it still exists.
      const [live] = await tx.query("SELECT id FROM tax_profiles WHERE id = $1 AND org_id = $2", [tp.id, m.orgId]);
      if (live) await tx.query("UPDATE invoices SET tax_profile_id = $2 WHERE id = $1", [invoiceId, live.id]);
    }
    const tax = await recomputeDraft(tx, invoiceId);
    if (tax.totalCents < 0) throw unprocessable("These items total less than zero. Issue a credit note for scope reductions instead.");
    for (const id of g.milestoneIds) await tx.query("UPDATE billing_milestones SET status = 'invoiced' WHERE id = $1", [id]);
    return { invoiceId, existing: false, overCap, blocking: tax.blocking };
  });
}

/* ───────── Invoice reads ───────── */

export async function listInvoices(db: Db, userId: string, f: { projectId?: string | null; clientId?: string | null; status?: string | null }) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT i.id, i.number, i.status, i.kind, i.project_id, p.name AS project_name, i.client_id, c.name AS client_name, i.issue_date, i.due_date,
         i.subtotal_cents, i.tax_cents, i.total_cents, i.paid_cents, i.created_at
       FROM invoices i JOIN projects p ON p.id = i.project_id JOIN clients c ON c.id = i.client_id
       WHERE i.org_id = $1 AND ($2::uuid IS NULL OR i.project_id = $2) AND ($3::uuid IS NULL OR i.client_id = $3) AND ($4::text IS NULL OR i.status::text = $4)
       ORDER BY i.created_at DESC LIMIT 500`,
      [m.orgId, f.projectId ?? null, f.clientId ?? null, f.status ?? null],
    );
    const t = today();
    return rows.map((r) => ({
      ...r, subtotal_cents: num(r.subtotal_cents), tax_cents: num(r.tax_cents), total_cents: num(r.total_cents), paid_cents: num(r.paid_cents),
      balance_cents: r.status === "void" ? 0 : num(r.total_cents) - num(r.paid_cents),
      aging: r.due_date && !["draft", "void", "paid"].includes(r.status) ? agingBucket(String(r.due_date).slice(0, 10), t) : null,
    }));
  });
}

export async function loadInvoiceDoc(tx: Tx, orgId: string, invoiceId: string): Promise<Row> {
  const inv = await loadOrg(tx, "invoices", invoiceId, orgId);
  const lines = await tx.query(
    `SELECT il.*, r.name AS room_name FROM invoice_lines il LEFT JOIN rooms r ON r.id = il.room_id WHERE il.invoice_id = $1 ORDER BY il.sort, il.id`,
    [invoiceId],
  );
  const [ctx] = await tx.query(
    `SELECT p.name AS project_name, p.location, c.name AS client_name, c.business_name, c.billing_address,
       (SELECT cc.name FROM client_contacts cc WHERE cc.client_id = c.id AND cc.is_primary LIMIT 1) AS contact_name,
       (SELECT cc.email FROM client_contacts cc WHERE cc.client_id = c.id AND cc.is_primary LIMIT 1) AS contact_email,
       o.name AS org_name
     FROM projects p JOIN clients c ON c.id = p.client_id JOIN organizations o ON o.id = p.org_id WHERE p.id = $1`,
    [inv.project_id],
  );
  const payments = await tx.query(
    `SELECT a.amount_cents, a.created_at, COALESCE(p.method, 'credit') AS method, COALESCE(p.reference, cn.number) AS reference, p.received_on
     FROM payment_allocations a LEFT JOIN payments p ON p.id = a.payment_id LEFT JOIN credit_notes cn ON cn.id = a.credit_note_id
     WHERE a.invoice_id = $1 ORDER BY a.created_at`,
    [invoiceId],
  );
  return {
    ...inv,
    subtotal_cents: num(inv.subtotal_cents), tax_cents: num(inv.tax_cents), total_cents: num(inv.total_cents), paid_cents: num(inv.paid_cents),
    balance_cents: inv.status === "void" ? 0 : num(inv.total_cents) - num(inv.paid_cents),
    lines: lines.map((l) => ({ ...l, amount_cents: num(l.amount_cents), tax_cents: num(l.tax_cents), rate_cents: l.rate_cents === null ? null : num(l.rate_cents) })),
    context: ctx,
    payments: payments.map((p) => ({ ...p, amount_cents: num(p.amount_cents) })),
  };
}

export async function getInvoice(db: Db, userId: string, invoiceId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    return loadInvoiceDoc(tx, m.orgId, invoiceId);
  });
}

/* ───────── Draft editing, issue, void ───────── */

const draftEditSchema = z.object({
  notes: z.string().max(4000).optional(),
  detailMode: z.enum(["summary", "entries"]).optional(),
  removeLineIds: z.array(z.string().uuid()).default([]),
  descriptions: z.record(z.string().uuid(), z.string().trim().min(1).max(500)).default({}),
  exemption: z.object({ certificate: z.string().trim().min(1).max(200), authorizedBy: z.string().trim().min(1).max(200) }).nullable().optional(),
});

export async function updateDraftInvoice(db: Db, userId: string, invoiceId: string, input: unknown) {
  const d = draftEditSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const inv = await loadOrg(tx, "invoices", invoiceId, m.orgId, { lock: true });
    if (inv.status !== "draft") throw conflict(`Invoice ${inv.number} is issued and cannot be edited. Void it or issue a credit note.`);
    if (d.notes !== undefined || d.detailMode !== undefined) {
      await tx.query("UPDATE invoices SET notes = COALESCE($2, notes), detail_mode = COALESCE($3, detail_mode) WHERE id = $1", [invoiceId, d.notes ?? null, d.detailMode ?? null]);
    }
    if (d.exemption !== undefined) {
      await tx.query("UPDATE invoices SET tax_exempt_certificate = $2, tax_exempt_authorized_by = $3 WHERE id = $1", [invoiceId, d.exemption?.certificate ?? "", d.exemption?.authorizedBy ?? ""]);
    }
    for (const [id, text] of Object.entries(d.descriptions)) await tx.query("UPDATE invoice_lines SET description = $3 WHERE id = $1 AND invoice_id = $2", [id, invoiceId, text]);
    if (d.removeLineIds.length) {
      // Removing a milestone line removes the whole milestone; claims for anything no longer on the draft are released.
      const ms = await tx.query("SELECT DISTINCT billing_milestone_id AS id FROM invoice_lines WHERE id = ANY($1) AND invoice_id = $2 AND billing_milestone_id IS NOT NULL", [d.removeLineIds, invoiceId]);
      await tx.query("DELETE FROM invoice_lines WHERE invoice_id = $1 AND (id = ANY($2) OR billing_milestone_id = ANY($3))", [invoiceId, d.removeLineIds, ms.map((x) => x.id)]);
      for (const x of ms) {
        await tx.query("DELETE FROM invoice_claims WHERE invoice_id = $1 AND kind = 'milestone' AND item_key = $2", [invoiceId, x.id]);
        await tx.query("UPDATE billing_milestones SET status = 'ready' WHERE id = $1", [x.id]);
      }
      await tx.query(
        `DELETE FROM invoice_claims c WHERE c.invoice_id = $1 AND c.kind <> 'milestone' AND NOT EXISTS (
           SELECT 1 FROM invoice_lines il WHERE il.invoice_id = $1 AND (
             (c.kind = 'expense' AND il.expense_id::text = c.item_key) OR
             (c.kind = 'change_order_line' AND il.source_kind = 'change_order' AND il.contract_line_id::text = c.item_key) OR
             (c.kind = 'retainer' AND il.source_kind = 'retainer' AND il.contract_line_id::text || ':' || (il.detail->0->>'month') = c.item_key)))`,
        [invoiceId],
      );
    }
    const tax = await recomputeDraft(tx, invoiceId);
    return { ok: true, blocking: tax.blocking, totalCents: tax.totalCents };
  });
}

export async function deleteDraftInvoice(db: Db, userId: string, invoiceId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const inv = await loadOrg(tx, "invoices", invoiceId, m.orgId, { lock: true });
    if (inv.status !== "draft") throw conflict("Issued invoices cannot be deleted. Void it instead.");
    const ms = await tx.query("SELECT item_key FROM invoice_claims WHERE invoice_id = $1 AND kind = 'milestone'", [invoiceId]);
    await tx.query("DELETE FROM invoices WHERE id = $1", [invoiceId]);
    for (const x of ms) await tx.query("UPDATE billing_milestones SET status = 'ready' WHERE id = $1 AND status = 'invoiced'", [x.item_key]);
    return { ok: true };
  });
}

/** Client-safe invoice content (no costs, no internal notes on time). */
function clientInvoiceDoc(doc: Row) {
  return {
    number: doc.number, kind: doc.kind, issueDate: doc.issue_date, dueDate: doc.due_date, project: doc.context?.project_name, client: doc.context?.client_name,
    lines: (doc.lines as Row[]).map((l) => ({ description: l.description, milestone: l.milestone_label, room: l.room_name, quantityCh: l.quantity_ch, rateCents: l.rate_cents, amountCents: l.amount_cents, taxClass: l.tax_class, taxCents: l.tax_cents, period: l.period_label, detail: l.detail })),
    subtotalCents: doc.subtotal_cents, taxCents: doc.tax_cents, totalCents: doc.total_cents, taxJurisdiction: doc.tax_jurisdiction, taxRatePpm: doc.tax_rate_ppm,
    taxExemptCertificate: doc.tax_exempt_certificate, notes: doc.notes,
  };
}

export async function issueInvoice(db: Db, userId: string, invoiceId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const inv = await loadOrg(tx, "invoices", invoiceId, m.orgId, { lock: true });
    if (inv.status !== "draft") throw conflict(`Invoice ${inv.number} is already ${inv.status}.`);
    const tax = await recomputeDraft(tx, invoiceId);
    const [n] = await tx.query("SELECT count(*)::int AS n FROM invoice_lines WHERE invoice_id = $1", [invoiceId]);
    if (!n!.n) throw unprocessable("This invoice has no lines.");
    if (tax.blocking.length) throw unprocessable(tax.blocking.join(" "));
    if (inv.tax_exempt_certificate && !inv.tax_exempt_authorized_by) throw unprocessable("A tax exemption needs the name of the person who authorized it.");
    const s = await billingSettings(tx, m.orgId);
    const number = await nextNumber(tx, m.orgId, "invoice", "INV");
    const issueDate = today();
    await tx.query("UPDATE invoices SET number = $2, issue_date = $3, due_date = $4 WHERE id = $1", [invoiceId, number, issueDate, addDays(issueDate, s.dueDays)]);
    const doc = await loadInvoiceDoc(tx, m.orgId, invoiceId);
    const snap = await snapshot(tx, m, "invoices", invoiceId, "invoice", doc, clientInvoiceDoc(doc));
    await tx.query("UPDATE invoices SET status = 'issued', snapshot_id = $2, issued_by = $3 WHERE id = $1", [invoiceId, snap.id, m.userId]);
    return { number, snapshotSha256: snap.sha, totalCents: doc.total_cents };
  });
}

/** Voids an unpaid issued invoice and releases its items for re-billing. Paid invoices need a credit note. */
export async function voidInvoice(db: Db, userId: string, invoiceId: string, input: unknown) {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(1000) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const inv = await loadOrg(tx, "invoices", invoiceId, m.orgId, { lock: true });
    if (inv.status === "draft") throw conflict("Delete a draft instead of voiding it.");
    if (inv.status === "void") throw conflict("This invoice is already void.");
    if (num(inv.paid_cents) > 0) throw conflict(`Invoice ${inv.number} has payments applied. Issue a credit note instead of voiding.`);
    await setAuditReason(tx, reason);
    await tx.query("UPDATE invoices SET status = 'void', void_reason = $2, voided_at = now() WHERE id = $1", [invoiceId, reason]);
    await tx.query("UPDATE invoice_claims SET active = false WHERE invoice_id = $1", [invoiceId]);
    await tx.query("UPDATE invoice_time_entries SET active = false WHERE invoice_line_id IN (SELECT id FROM invoice_lines WHERE invoice_id = $1)", [invoiceId]);
    await tx.query("UPDATE billing_milestones SET status = 'ready' WHERE id IN (SELECT DISTINCT billing_milestone_id FROM invoice_lines WHERE invoice_id = $1) AND status = 'invoiced'", [invoiceId]);
    return { ok: true };
  });
}

/** Marks past-due invoices overdue and raises one notification per invoice (idempotent). */
export async function sweepOverdue(tx: Tx, orgId: string) {
  const rows = await tx.query(
    `UPDATE invoices SET status = 'overdue' WHERE org_id = $1 AND status IN ('issued', 'partially_paid') AND due_date < current_date AND paid_cents < total_cents
     RETURNING id, number, project_id, total_cents - paid_cents AS balance`,
    [orgId],
  );
  for (const r of rows) {
    await notify(tx, orgId, { kind: "invoice_overdue", title: `Invoice ${r.number} is overdue`, entity: "invoices", entityId: r.id, urgency: 1, link: `/invoices/${r.id}`, dedupeKey: `overdue:${r.id}` });
  }
  return rows.length;
}

/* ───────── Payments, deposits, allocations ───────── */

const CARD_LIKE = /(?:\d[ -]?){13,19}/;

const paymentSchema = z.object({
  clientId: z.string().uuid(),
  projectId: z.string().uuid().nullable().default(null),
  receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  method: z.enum(["bank_transfer", "check", "card_via_provider", "cash", "other"]),
  reference: z.string().max(120).default(""),
  amountCents: z.number().int().min(1).max(10_000_000_000),
  isDeposit: z.boolean().default(false),
  note: z.string().max(1000).default(""),
  allocations: z.array(z.object({ invoiceId: z.string().uuid(), amountCents: z.number().int().min(1) })).default([]),
});

/** Records money received. Card numbers are refused: only the payment provider's reference is stored. */
export async function recordPayment(db: Db, userId: string, input: unknown) {
  const p = paymentSchema.parse(input);
  if (CARD_LIKE.test(p.reference) || CARD_LIKE.test(p.note)) throw unprocessable("Never enter card numbers. Record only the payment provider's transaction reference.");
  if (p.receivedOn > today()) throw unprocessable("A payment cannot be received in the future.");
  if (sum(p.allocations.map((a) => a.amountCents)) > p.amountCents) throw unprocessable("Allocations exceed the payment amount.");
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "clients", p.clientId, m.orgId);
    if (p.projectId) {
      const proj = await loadOrg(tx, "projects", p.projectId, m.orgId);
      if (proj.client_id !== p.clientId) throw unprocessable("That project belongs to another client.");
    }
    let paymentId: string;
    try {
      const [row] = await tx.query(
        `INSERT INTO payments (org_id, client_id, project_id, received_on, method, reference, amount_cents, is_deposit, note, verified_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [m.orgId, p.clientId, p.projectId, p.receivedOn, p.method, p.reference, p.amountCents, p.isDeposit, p.note, m.userId],
      );
      paymentId = row!.id;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw conflict("This payment is already recorded (same client, method, reference, amount and date).");
      throw e;
    }
    for (const a of p.allocations) await allocateIn(tx, m, { paymentId, invoiceId: a.invoiceId, amountCents: a.amountCents });
    await audit(tx, m, "payments", paymentId, "payment_recorded", { amountCents: p.amountCents, method: p.method, isDeposit: p.isDeposit });
    return { paymentId };
  });
}

async function allocateIn(tx: Tx, m: Membership, a: { paymentId?: string | null; creditNoteId?: string | null; invoiceId: string; amountCents: number }) {
  const inv = await loadOrg(tx, "invoices", a.invoiceId, m.orgId);
  const source = a.paymentId ? await loadOrg(tx, "payments", a.paymentId, m.orgId) : await loadOrg(tx, "credit_notes", a.creditNoteId, m.orgId);
  if (source.client_id !== inv.client_id) throw unprocessable("Funds can only be applied to the same client's invoices.");
  await tx.query("INSERT INTO payment_allocations (org_id, payment_id, credit_note_id, invoice_id, amount_cents) VALUES ($1, $2, $3, $4, $5)", [
    m.orgId, a.paymentId ?? null, a.creditNoteId ?? null, a.invoiceId, a.amountCents,
  ]);
}

export async function allocateFunds(db: Db, userId: string, input: unknown) {
  const a = z
    .object({ paymentId: z.string().uuid().nullable().default(null), creditNoteId: z.string().uuid().nullable().default(null), invoiceId: z.string().uuid(), amountCents: z.number().int().min(1) })
    .refine((x) => !!x.paymentId !== !!x.creditNoteId, "Choose a payment or a credit note.")
    .parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await allocateIn(tx, m, a);
    return { ok: true };
  });
}

/** Records a refund already made (manually, outside the system). Owner or financial administrator. */
export async function recordRefund(db: Db, userId: string, input: unknown) {
  const r = z
    .object({
      paymentId: z.string().uuid().nullable().default(null), creditNoteId: z.string().uuid().nullable().default(null), amountCents: z.number().int().min(1),
      refundedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), method: z.enum(["bank_transfer", "check", "card_via_provider", "cash", "other"]),
      reference: z.string().max(120).default(""), note: z.string().trim().min(3).max(1000),
    })
    .refine((x) => !!x.paymentId !== !!x.creditNoteId, "Choose a payment or a credit note.")
    .parse(input);
  if (CARD_LIKE.test(r.reference)) throw unprocessable("Never enter card numbers. Record only the provider's reference.");
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const source = r.paymentId ? await loadOrg(tx, "payments", r.paymentId, m.orgId) : await loadOrg(tx, "credit_notes", r.creditNoteId, m.orgId);
    const [row] = await tx.query(
      `INSERT INTO refunds (org_id, client_id, payment_id, credit_note_id, amount_cents, refunded_on, method, reference, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [m.orgId, source.client_id, r.paymentId, r.creditNoteId, r.amountCents, r.refundedOn, r.method, r.reference, r.note, m.userId],
    );
    await audit(tx, m, "refunds", row!.id, "refund_recorded", { amountCents: r.amountCents }, null, r.note);
    return { refundId: row!.id as string };
  });
}

const creditSchema = z.object({
  clientId: z.string().uuid(),
  projectId: z.string().uuid().nullable().default(null),
  invoiceId: z.string().uuid().nullable().default(null),
  reason: z.string().trim().min(3).max(1000),
  amountCents: z.number().int().min(1).max(10_000_000_000),
  bucket: z.enum(["services", "goods", "pass_through"]).default("goods"),
  taxClass: z.enum(TAX_CLASSES).default("merchandise"),
  taxRatePpm: z.number().int().min(0).max(500_000).default(0),
  purchaseOrderItemId: z.string().uuid().nullable().default(null),
  returnedQuantity: z.number().int().min(0).default(0),
  applyToInvoice: z.boolean().default(false),
});

export async function issueCreditNoteIn(tx: Tx, m: Membership, input: unknown) {
  const c = creditSchema.parse(input);
  if (c.taxClass === "unclassified") throw unprocessable("Choose a tax classification for the credit.");
  await loadOrg(tx, "clients", c.clientId, m.orgId);
  if (c.invoiceId) {
    const inv = await loadOrg(tx, "invoices", c.invoiceId, m.orgId);
    if (inv.client_id !== c.clientId) throw unprocessable("That invoice belongs to another client.");
    if (["draft", "void"].includes(inv.status)) throw conflict("Credit notes apply to issued invoices.");
  }
  const number = await nextNumber(tx, m.orgId, "credit_note", "CN");
  const taxCents = c.taxRatePpm > 0 ? applyPpm(c.amountCents, c.taxRatePpm) : 0;
  const [row] = await tx.query(
    `INSERT INTO credit_notes (org_id, client_id, project_id, invoice_id, number, reason, amount_cents, tax_cents, bucket, tax_class, tax_rate_ppm,
       purchase_order_item_id, returned_quantity, issued_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [m.orgId, c.clientId, c.projectId, c.invoiceId, number, c.reason, c.amountCents, taxCents, c.bucket, c.taxClass, c.taxRatePpm, c.purchaseOrderItemId, c.returnedQuantity, m.userId],
  );
  if (c.applyToInvoice && c.invoiceId) {
    const inv = await loadOrg(tx, "invoices", c.invoiceId, m.orgId);
    const amount = Math.min(c.amountCents + taxCents, num(inv.total_cents) - num(inv.paid_cents));
    if (amount > 0) await allocateIn(tx, m, { creditNoteId: row!.id, invoiceId: c.invoiceId, amountCents: amount });
  }
  return { creditNoteId: row!.id as string, number, taxCents };
}

export async function issueCreditNote(db: Db, userId: string, input: unknown) {
  return db.system(async (tx) => issueCreditNoteIn(tx, await requireFinance(tx, userId), input));
}

/* ───────── Client account / receivables ───────── */

export async function clientAccount(tx: Tx, orgId: string, clientId: string) {
  const client = await loadOrg(tx, "clients", clientId, orgId);
  const invoices = await tx.query(
    "SELECT id, number, status, kind, issue_date, due_date, total_cents, paid_cents, project_id FROM invoices WHERE client_id = $1 AND status NOT IN ('draft') ORDER BY issue_date, number",
    [clientId],
  );
  const payments = await tx.query(
    `SELECT p.*, ow_source_used(p.id, NULL) AS used FROM payments p WHERE p.client_id = $1 ORDER BY p.received_on, p.created_at`,
    [clientId],
  );
  const credits = await tx.query(`SELECT cn.*, ow_source_used(NULL, cn.id) AS used FROM credit_notes cn WHERE cn.client_id = $1 ORDER BY cn.created_at`, [clientId]);
  const refunds = await tx.query("SELECT * FROM refunds WHERE client_id = $1 ORDER BY refunded_on", [clientId]);
  const inv = invoices.map((i): Row => ({ ...i, total_cents: num(i.total_cents), paid_cents: num(i.paid_cents), balance_cents: i.status === "void" ? 0 : num(i.total_cents) - num(i.paid_cents) }));
  const pay = payments.map((p): Row => ({ ...p, amount_cents: num(p.amount_cents), unapplied_cents: num(p.amount_cents) - num(p.used) }));
  const cr = credits.map((c): Row => ({ ...c, amount_cents: num(c.amount_cents), tax_cents: num(c.tax_cents), unapplied_cents: num(c.amount_cents) + num(c.tax_cents) - num(c.used) }));
  const openBalance = sum(inv.map((i) => i.balance_cents));
  const unapplied = sum(pay.map((p) => p.unapplied_cents)) + sum(cr.map((c) => c.unapplied_cents));
  return {
    client: { id: client.id, name: client.name, business_name: client.business_name, billing_address: client.billing_address },
    invoices: inv, payments: pay, credits: cr, refunds: refunds.map((r): Row => ({ ...r, amount_cents: num(r.amount_cents) })),
    openBalanceCents: openBalance, unappliedCents: unapplied, netDueCents: openBalance - unapplied,
  };
}

export async function getClientAccount(db: Db, userId: string, clientId: string) {
  return db.system(async (tx) => clientAccount(tx, (await requireFinance(tx, userId)).orgId, clientId));
}

export async function receivables(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await sweepOverdue(tx, m.orgId);
    const rows = await tx.query(
      `SELECT i.id, i.number, i.status, i.due_date, i.total_cents - i.paid_cents AS balance, c.name AS client_name, p.name AS project_name, i.client_id
       FROM invoices i JOIN clients c ON c.id = i.client_id JOIN projects p ON p.id = i.project_id
       WHERE i.org_id = $1 AND i.status IN ('issued', 'partially_paid', 'overdue') ORDER BY i.due_date`,
      [m.orgId],
    );
    const t = today();
    const buckets: Record<string, number> = { current: 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
    const items = rows.map((r): Row => {
      const aging = agingBucket(String(r.due_date).slice(0, 10), t);
      buckets[aging] = (buckets[aging] ?? 0) + num(r.balance);
      return { ...r, balance_cents: num(r.balance), aging };
    });
    const [u] = await tx.query(
      `SELECT COALESCE((SELECT sum(amount_cents - ow_source_used(id, NULL)) FROM payments WHERE org_id = $1), 0) +
              COALESCE((SELECT sum(amount_cents + tax_cents - ow_source_used(NULL, id)) FROM credit_notes WHERE org_id = $1), 0) AS unapplied,
              COALESCE((SELECT sum(amount_cents - ow_source_used(id, NULL)) FROM payments WHERE org_id = $1 AND is_deposit), 0) AS deposits`,
      [m.orgId],
    );
    return { items, buckets, totalCents: sum(items.map((i) => i.balance_cents)), unappliedCents: num(u!.unapplied), depositsHeldCents: num(u!.deposits) };
  });
}

export async function listPayments(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT p.*, c.name AS client_name, pr.name AS project_name, ow_source_used(p.id, NULL) AS used FROM payments p JOIN clients c ON c.id = p.client_id
       LEFT JOIN projects pr ON pr.id = p.project_id WHERE p.org_id = $1 ORDER BY p.received_on DESC, p.created_at DESC LIMIT 500`,
      [m.orgId],
    );
    const credits = await tx.query(
      `SELECT cn.*, c.name AS client_name, ow_source_used(NULL, cn.id) AS used FROM credit_notes cn JOIN clients c ON c.id = cn.client_id
       WHERE cn.org_id = $1 ORDER BY cn.created_at DESC LIMIT 500`,
      [m.orgId],
    );
    return {
      payments: rows.map((p) => ({ ...p, amount_cents: num(p.amount_cents), unapplied_cents: num(p.amount_cents) - num(p.used) })),
      credits: credits.map((c) => ({ ...c, amount_cents: num(c.amount_cents), tax_cents: num(c.tax_cents), unapplied_cents: num(c.amount_cents) + num(c.tax_cents) - num(c.used) })),
    };
  });
}

