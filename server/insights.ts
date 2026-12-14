/**
 * Team & Contractors, owner dashboard, estimated-vs-actual reporting, service-template recommendations,
 * project completion and reconciliation, accounting CSV exports and the sales-tax report.
 *
 * Contribution figures are labelled "contribution", never "net profit". Recommendations are suggestions:
 * nothing here changes the rate card, service templates or estimation formulas.
 */
import { z } from "zod";
import { agingBucket } from "../src/domain/billing";
import { formatPpm, mulDiv, PPM_ONE, ratioPpm, sum } from "../src/domain/money";
import { loadedCostCents } from "../src/domain/rates";
import { ROLE_CODES, type CostBasis } from "../src/domain/types";
import { audit, loadOrg, num, requireFinance, requireOwner, requireStaffM, snapshot, today, type Row } from "./common";
import type { Db, Tx } from "./db";
import { conflict, forbidden, unprocessable } from "./errors";
import { sweepOverdue } from "./invoicing";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/* ───────── Team & Contractors ───────── */

const memberSchema = z.object({
  userId: z.string().uuid().nullable().default(null),
  name: z.string().trim().min(1).max(200),
  /** Recorded by the owner after their own legal/accounting review — never inferred. */
  kind: z.enum(["owner", "employee", "independent_business", "vendor"]),
  roleCode: z.enum(ROLE_CODES).nullable().default(null),
  skills: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  weeklyCapacityCh: z.number().int().min(0).max(8000).default(4000),
  agreementStatus: z.enum(["not_applicable", "not_started", "pending_review", "signed", "expired"]).default("not_started"),
  email: z.string().max(200).default(""),
  notes: z.string().max(4000).default(""),
  availability: z.string().max(500).default(""),
  active: z.boolean().default(true),
});

const costBasisSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("employee"), baseHourlyCents: z.number().int().min(0), burdenPpm: z.number().int().min(0).max(2_000_000) }),
  z.object({ kind: z.literal("contractor"), contractorHourlyCents: z.number().int().min(0) }),
  z.object({ kind: z.literal("owner_imputed"), imputedHourlyCents: z.number().int().min(0) }),
  z.object({ kind: z.literal("assumption"), hourlyCents: z.number().int().min(0) }),
]);

function weekBounds(d = today()) {
  const t = new Date(`${d}T12:00:00Z`);
  const dow = (t.getUTCDay() + 6) % 7; // Monday = 0
  const start = new Date(t.getTime() - dow * 86_400_000).toISOString().slice(0, 10);
  const end = new Date(t.getTime() + (6 - dow) * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

export async function listTeam(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const w = weekBounds();
    const rows = await tx.query(
      `SELECT tm.*,
         COALESCE((SELECT sum(GREATEST(t.estimated_ch - COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.task_id = t.id AND te.status <> 'rejected'), 0), 0))
                   FROM tasks t WHERE t.assignee_id = tm.id AND t.status IN ('open','in_progress')), 0)::int AS assigned_remaining_ch,
         COALESCE((SELECT count(*) FROM tasks t WHERE t.assignee_id = tm.id AND t.status IN ('open','in_progress')), 0)::int AS open_tasks,
         COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.team_member_id = tm.id AND te.work_date BETWEEN $2 AND $3 AND te.status <> 'rejected'), 0)::int AS week_logged_ch,
         COALESCE((SELECT sum(billable_ch) FROM time_entries te WHERE te.team_member_id = tm.id AND te.work_date BETWEEN $2 AND $3 AND te.status <> 'rejected' AND te.billable), 0)::int AS week_billable_ch
       FROM team_members tm WHERE tm.org_id = $1 ORDER BY tm.active DESC, tm.name`,
      [m.orgId, w.start, w.end],
    );
    let comp = new Map<string, Row[]>();
    if (m.canSeeCosts && rows.length) {
      const c = await tx.query("SELECT * FROM team_member_compensation WHERE team_member_id = ANY($1) ORDER BY effective_from DESC", [rows.map((r) => r.id)]);
      for (const x of c) comp.set(x.team_member_id, [...(comp.get(x.team_member_id) ?? []), { ...x, loaded_cost_cents: loadedCostCents(x.cost_basis as CostBasis), client_rate_cents: x.client_rate_cents === null ? null : num(x.client_rate_cents) }]);
    } else comp = new Map();
    return {
      week: w,
      members: rows.map((r) => {
        const out: Row = { ...r, utilization_ppm: r.weekly_capacity_ch > 0 ? mulDiv(r.week_logged_ch, PPM_ONE, r.weekly_capacity_ch) : null };
        if (m.canSeeCosts) out.compensation = comp.get(r.id) ?? [];
        else delete out.notes;
        return out;
      }),
    };
  });
}

export async function saveTeamMember(db: Db, userId: string, id: string | null, input: unknown) {
  const t = memberSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    if (t.userId) {
      const [mem] = await tx.query("SELECT role FROM organization_memberships WHERE org_id = $1 AND user_id = $2 AND active", [m.orgId, t.userId]);
      if (!mem) throw unprocessable("That user is not a member of this studio.");
      if (mem.role === "client") throw unprocessable("Client accounts cannot be team members.");
    }
    if (id) {
      const before = await loadOrg(tx, "team_members", id, m.orgId, { lock: true });
      if (before.kind !== t.kind && !m.isOwner) throw forbidden("Only the owner records worker classification.");
      await tx.query(
        `UPDATE team_members SET user_id = $2, name = $3, kind = $4, role_code = $5, skills = $6, weekly_capacity_ch = $7, agreement_status = $8, email = $9, notes = $10,
           availability = $11, active = $12 WHERE id = $1`,
        [id, t.userId, t.name, t.kind, t.roleCode, t.skills, t.weeklyCapacityCh, t.agreementStatus, t.email, t.notes, t.availability, t.active],
      );
      if (before.kind !== t.kind) await audit(tx, m, "team_members", id, "classification_recorded", { kind: t.kind }, { kind: before.kind }, "Recorded by the owner");
      return { id };
    }
    if (!m.isOwner) throw forbidden("Only the owner adds team members and records their classification.");
    const [row] = await tx.query(
      `INSERT INTO team_members (org_id, user_id, name, kind, role_code, skills, weekly_capacity_ch, agreement_status, email, notes, availability, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [m.orgId, t.userId, t.name, t.kind, t.roleCode, t.skills, t.weeklyCapacityCh, t.agreementStatus, t.email, t.notes, t.availability, t.active],
    );
    return { id: row!.id as string };
  });
}

/** Effective-dated compensation; a change creates a new dated row, never rewriting history. */
export async function saveCompensation(db: Db, userId: string, memberId: string, input: unknown) {
  const c = z.object({ effectiveFrom: isoDate, costBasis: costBasisSchema, clientRateCents: z.number().int().min(0).nullable().default(null), reason: z.string().trim().min(3).max(500) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const tm = await loadOrg(tx, "team_members", memberId, m.orgId);
    if (tm.kind === "independent_business" && c.costBasis.kind === "employee") throw unprocessable("This person is recorded as an independent business; use a contractor cost basis or change the classification first.");
    await tx.query("SELECT set_config('ow.audit_reason', $1, true)", [c.reason]);
    await tx.query(
      `INSERT INTO team_member_compensation (org_id, team_member_id, cost_basis, client_rate_cents, effective_from) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (team_member_id, effective_from) DO UPDATE SET cost_basis = EXCLUDED.cost_basis, client_rate_cents = EXCLUDED.client_rate_cents`,
      [m.orgId, memberId, JSON.stringify(c.costBasis), c.clientRateCents, c.effectiveFrom],
    );
    return { ok: true, loadedCostCents: loadedCostCents(c.costBasis as CostBasis) };
  });
}

/**
 * Approved time valued at each entry's snapshotted cost rate, per person, for a period. For contractors this
 * is the amount their approved hours support; it is compared with invoices they submitted. Not payroll.
 */
export async function compensationSummary(db: Db, userId: string, from: string, to: string) {
  isoDate.parse(from);
  isoDate.parse(to);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT tm.id, tm.name, tm.kind, tm.role_code,
         COALESCE(sum(te.duration_ch), 0)::int AS approved_ch,
         COALESCE(sum(te.billable_ch) FILTER (WHERE te.billable), 0)::int AS billable_ch,
         COALESCE(sum((te.duration_ch * te.cost_rate_cents + 50) / 100), 0)::bigint AS approved_cost_cents,
         COALESCE((SELECT sum(amount_cents) FROM supplier_bills b WHERE b.team_member_id = tm.id AND b.status <> 'void' AND b.bill_date BETWEEN $2 AND $3), 0)::bigint AS invoiced_cents,
         COALESCE((SELECT sum(amount_cents) FROM supplier_bills b WHERE b.team_member_id = tm.id AND b.status = 'paid' AND b.bill_date BETWEEN $2 AND $3), 0)::bigint AS paid_cents
       FROM team_members tm LEFT JOIN time_entries te ON te.team_member_id = tm.id AND te.status = 'approved' AND te.work_date BETWEEN $2 AND $3
       WHERE tm.org_id = $1 GROUP BY tm.id ORDER BY tm.name`,
      [m.orgId, from, to],
    );
    return {
      from, to,
      note: "Approved hours valued at the cost rate recorded on each entry. This is not payroll: wages, overtime and employment taxes are handled by your payroll provider.",
      members: rows.map((r) => ({ ...r, approved_cost_cents: num(r.approved_cost_cents), invoiced_cents: num(r.invoiced_cents), paid_cents: num(r.paid_cents), difference_cents: r.kind === "independent_business" ? num(r.invoiced_cents) - num(r.approved_cost_cents) : null })),
    };
  });
}

/* ───────── Estimated vs actual ───────── */

export async function projectActuals(tx: Tx, projectId: string) {
  const lines = await tx.query(
    `SELECT cl.id, cl.label, cl.room_id, r.name AS room_name, cl.bucket, cl.method, cl.role_code, cl.billing_source, cl.change_order_id,
       cl.approved_hours_ch, cl.cap_hours_ch, cl.contract_cents, st.code AS service_code, st.name AS service_name,
       COALESCE(elc.labor_cost_cents, 0) AS est_labor_cost_cents, COALESCE(elc.vendor_cost_cents, 0) AS est_vendor_cost_cents,
       COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.contract_line_id = cl.id AND te.status = 'approved'), 0)::int AS actual_ch,
       COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.contract_line_id = cl.id AND te.status IN ('draft','submitted','running')), 0)::int AS pending_ch,
       COALESCE((SELECT sum((duration_ch * cost_rate_cents + 50) / 100) FROM time_entries te WHERE te.contract_line_id = cl.id AND te.status = 'approved'), 0)::bigint AS actual_labor_cost_cents,
       COALESCE((SELECT sum(il.amount_cents) FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id WHERE il.contract_line_id = cl.id AND i.status NOT IN ('draft','void')), 0)::bigint AS billed_cents
     FROM contract_lines cl LEFT JOIN rooms r ON r.id = cl.room_id LEFT JOIN estimate_line_items eli ON eli.id = cl.source_line_id
     LEFT JOIN service_templates st ON st.id = eli.service_template_id LEFT JOIN estimate_line_costs elc ON elc.line_id = eli.id
     WHERE cl.project_id = $1 AND cl.active ORDER BY cl.change_order_id NULLS FIRST, r.name NULLS FIRST, cl.created_at`,
    [projectId],
  );
  const out = lines.map((l): Row => {
    const est = num(l.approved_hours_ch);
    const act = num(l.actual_ch);
    return {
      ...l, contract_cents: num(l.contract_cents), est_labor_cost_cents: num(l.est_labor_cost_cents), est_vendor_cost_cents: num(l.est_vendor_cost_cents),
      actual_labor_cost_cents: num(l.actual_labor_cost_cents), billed_cents: num(l.billed_cents),
      variance_ch: act - est, used_ppm: est > 0 ? mulDiv(act, PPM_ONE, est) : null,
    };
  });
  const [untracked] = await tx.query(
    `SELECT COALESCE(sum(duration_ch), 0)::int AS ch, COALESCE(sum((duration_ch * cost_rate_cents + 50) / 100), 0)::bigint AS cost
     FROM time_entries te WHERE te.project_id = $1 AND te.status = 'approved' AND (te.contract_line_id IS NULL OR te.contract_line_id NOT IN (SELECT id FROM contract_lines WHERE active))`,
    [projectId],
  );
  const [goods] = await tx.query(
    `SELECT COALESCE(sum(poi.unit_cost_cents * (poi.quantity - poi.returned_quantity) + poi.allocated_freight_cents) FILTER (WHERE po.status NOT IN ('draft','cancelled') AND poi.status <> 'cancelled'), 0)::bigint AS committed
     FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.purchase_order_id WHERE po.project_id = $1`,
    [projectId],
  );
  const [exp] = await tx.query("SELECT COALESCE(sum(amount_cents), 0)::bigint AS c FROM expenses WHERE project_id = $1 AND status = 'approved'", [projectId]);
  const [bills] = await tx.query(
    "SELECT COALESCE(sum(amount_cents), 0)::bigint AS c FROM supplier_bills WHERE project_id = $1 AND status <> 'void' AND purchase_order_id IS NULL AND NOT is_contractor_invoice",
    [projectId],
  );
  const [fab] = await tx.query("SELECT COALESCE(sum(GREATEST(actual_cents, committed_cents)), 0)::bigint AS c FROM fabrication_estimates WHERE project_id = $1 AND status IN ('committed','complete')", [projectId]);
  const [money] = await tx.query(
    `SELECT COALESCE(sum(subtotal_cents) FILTER (WHERE status NOT IN ('draft','void')), 0)::bigint AS billed,
            COALESCE(sum(tax_cents) FILTER (WHERE status NOT IN ('draft','void')), 0)::bigint AS tax,
            COALESCE(sum(paid_cents) FILTER (WHERE status <> 'void'), 0)::bigint AS collected,
            COALESCE(sum(total_cents - paid_cents) FILTER (WHERE status IN ('issued','partially_paid','overdue')), 0)::bigint AS outstanding
     FROM invoices WHERE project_id = $1`,
    [projectId],
  );
  const [credits] = await tx.query("SELECT COALESCE(sum(amount_cents), 0)::bigint AS c FROM credit_notes WHERE project_id = $1", [projectId]);
  const totals = {
    contractCents: sum(out.map((l) => l.contract_cents)),
    originalContractCents: sum(out.filter((l) => !l.change_order_id).map((l) => l.contract_cents)),
    changeOrderCents: sum(out.filter((l) => l.change_order_id).map((l) => l.contract_cents)),
    estHoursCh: sum(out.map((l) => num(l.approved_hours_ch))),
    actualHoursCh: sum(out.map((l) => num(l.actual_ch))) + num(untracked!.ch),
    untrackedHoursCh: num(untracked!.ch),
    estLaborCostCents: sum(out.map((l) => l.est_labor_cost_cents)),
    actualLaborCostCents: sum(out.map((l) => l.actual_labor_cost_cents)) + num(untracked!.cost),
    estVendorCostCents: sum(out.map((l) => l.est_vendor_cost_cents)),
    actualGoodsCostCents: num(goods!.committed) + num(fab!.c),
    expensesCents: num(exp!.c),
    otherBillsCents: num(bills!.c),
    billedCents: num(money!.billed),
    taxBilledCents: num(money!.tax),
    collectedCents: num(money!.collected),
    outstandingCents: num(money!.outstanding),
    creditsCents: num(credits!.c),
  };
  const actualCosts = totals.actualLaborCostCents + totals.actualGoodsCostCents + totals.expensesCents + totals.otherBillsCents;
  const estCosts = totals.estLaborCostCents + totals.estVendorCostCents;
  const revenueToDate = totals.billedCents - totals.creditsCents;
  return {
    lines: out,
    totals: {
      ...totals,
      estContributionCents: totals.contractCents - estCosts,
      contributionToDateCents: revenueToDate - actualCosts,
      contributionToDatePpm: ratioPpm(revenueToDate - actualCosts, revenueToDate),
      effectiveHourlyCents: totals.actualHoursCh > 0 ? mulDiv(sum(out.filter((l) => l.bucket === "services").map((l) => l.billed_cents)), 100, totals.actualHoursCh) : null,
    },
    byRoom: Object.values(
      out.reduce<Record<string, { room: string; estCh: number; actualCh: number; contractCents: number }>>((acc, l) => {
        const k = l.room_name ?? "Project-wide";
        acc[k] ??= { room: k, estCh: 0, actualCh: 0, contractCents: 0 };
        acc[k].estCh += num(l.approved_hours_ch);
        acc[k].actualCh += num(l.actual_ch);
        acc[k].contractCents += l.contract_cents;
        return acc;
      }, {}),
    ),
  };
}

export async function getProjectActuals(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const p = await loadOrg(tx, "projects", projectId, m.orgId);
    const a = await projectActuals(tx, projectId);
    if (m.canSeeCosts) return { project: { id: p.id, name: p.name, status: p.status }, ...a };
    // Hours only for non-finance staff.
    return {
      project: { id: p.id, name: p.name, status: p.status },
      lines: a.lines.map((l) => ({ id: l.id, label: l.label, room_name: l.room_name, method: l.method, role_code: l.role_code, approved_hours_ch: l.approved_hours_ch, actual_ch: l.actual_ch, pending_ch: l.pending_ch, variance_ch: l.variance_ch, used_ppm: l.used_ppm })),
      totals: { estHoursCh: a.totals.estHoursCh, actualHoursCh: a.totals.actualHoursCh, untrackedHoursCh: a.totals.untrackedHoursCh },
      byRoom: a.byRoom.map(({ room, estCh, actualCh }) => ({ room, estCh, actualCh })),
    };
  });
}

/**
 * Service-template calibration from completed projects: the actual/estimated hours ratio per service with
 * its sample size. Suggestions only (needs at least 3 projects); templates are never changed automatically.
 */
export async function templateRecommendations(db: Db, userId: string, minSamples = 3) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const rows = await tx.query(
      `SELECT st.id, st.code, st.name, st.baseline_ch, cl.project_id, sum(cl.approved_hours_ch)::int AS est_ch,
         COALESCE(sum((SELECT sum(duration_ch) FROM time_entries te WHERE te.contract_line_id = cl.id AND te.status = 'approved')), 0)::int AS actual_ch
       FROM contract_lines cl JOIN projects p ON p.id = cl.project_id JOIN estimate_line_items eli ON eli.id = cl.source_line_id
       JOIN service_templates st ON st.id = eli.service_template_id
       WHERE cl.org_id = $1 AND p.status = 'completed' AND cl.active AND cl.approved_hours_ch > 0
       GROUP BY st.id, cl.project_id`,
      [m.orgId],
    );
    const byService = new Map<string, Row[]>();
    for (const r of rows) byService.set(r.id, [...(byService.get(r.id) ?? []), r]);
    return [...byService.values()].map((samples) => {
      const s0 = samples[0]!;
      const ratios = samples.map((x) => mulDiv(x.actual_ch, PPM_ONE, x.est_ch));
      const avg = Math.round(sum(ratios) / ratios.length);
      const n = samples.length;
      const deviation = avg - PPM_ONE;
      let suggestion: string;
      if (n < minSamples) suggestion = `Not enough data yet (${n} of ${minSamples} completed projects).`;
      else if (Math.abs(deviation) <= 100_000) suggestion = "Estimates are within 10% of actual hours. No change suggested.";
      else suggestion = `Actual hours average ${formatPpm(avg, 0)} of estimate across ${n} projects. Consider ${deviation > 0 ? "increasing" : "reducing"} this service's hours by about ${formatPpm(Math.abs(deviation), 0)} — review before changing the template.`;
      return { serviceId: s0.id, code: s0.code, name: s0.name, samples: n, avgActualToEstimatePpm: avg, minRatioPpm: Math.min(...ratios), maxRatioPpm: Math.max(...ratios), suggestion, actionable: n >= minSamples && Math.abs(deviation) > 100_000 };
    }).sort((a, b) => Number(b.actionable) - Number(a.actionable) || b.samples - a.samples);
  });
}

/* ───────── Project completion & reconciliation (Acceptance 20) ───────── */

export async function completionChecklist(tx: Tx, projectId: string) {
  const [c] = await tx.query(
    `SELECT
       (SELECT count(*)::int FROM time_entries WHERE project_id = $1 AND status IN ('running','draft','submitted')) AS open_time,
       (SELECT count(*)::int FROM time_entries te JOIN contract_lines cl ON cl.id = te.contract_line_id WHERE te.project_id = $1 AND te.status = 'approved' AND te.billable
          AND te.billable_ch > 0 AND cl.billing_source = 'time' AND cl.active AND NOT EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = te.id AND ite.active)) AS unbilled_time,
       (SELECT count(*)::int FROM billing_milestones bm WHERE bm.project_id = $1 AND bm.active AND bm.status IN ('pending','ready')) AS unbilled_milestones,
       (SELECT count(*)::int FROM expenses e WHERE e.project_id = $1 AND e.status = 'approved' AND e.reimbursable AND NOT EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'expense' AND c.item_key = e.id::text AND c.active)) AS unbilled_expenses,
       (SELECT count(*)::int FROM expenses e WHERE e.project_id = $1 AND e.status = 'submitted') AS pending_expenses,
       (SELECT count(*)::int FROM invoices WHERE project_id = $1 AND status = 'draft') AS draft_invoices,
       (SELECT count(*)::int FROM change_orders WHERE project_id = $1 AND status IN ('draft','submitted')) AS open_change_orders,
       (SELECT count(*)::int FROM purchase_orders WHERE project_id = $1 AND status NOT IN ('received','installed','cancelled','returned')) AS open_pos,
       (SELECT count(*)::int FROM supplier_bills WHERE project_id = $1 AND status IN ('open','approved')) AS unpaid_bills,
       (SELECT COALESCE(sum(total_cents - paid_cents), 0)::bigint FROM invoices WHERE project_id = $1 AND status IN ('issued','partially_paid','overdue')) AS open_balance`,
    [projectId],
  );
  const blocking: string[] = [];
  const warnings: string[] = [];
  if (c!.open_time) blocking.push(`${c!.open_time} time entries are running, draft or awaiting approval.`);
  if (c!.unbilled_time) blocking.push(`${c!.unbilled_time} approved billable time entries are not invoiced.`);
  if (c!.unbilled_milestones) blocking.push(`${c!.unbilled_milestones} payment milestones are not invoiced.`);
  if (c!.unbilled_expenses) blocking.push(`${c!.unbilled_expenses} approved reimbursable expenses are not invoiced.`);
  if (c!.pending_expenses) blocking.push(`${c!.pending_expenses} expenses await approval.`);
  if (c!.draft_invoices) blocking.push(`${c!.draft_invoices} draft invoices are not issued or deleted.`);
  if (c!.open_change_orders) blocking.push(`${c!.open_change_orders} change orders are still open.`);
  if (c!.open_pos) blocking.push(`${c!.open_pos} purchase orders are not received or closed.`);
  if (c!.unpaid_bills) warnings.push(`${c!.unpaid_bills} supplier bills or contractor invoices are unpaid.`);
  if (num(c!.open_balance) > 0) warnings.push(`The client still owes ${(num(c!.open_balance) / 100).toFixed(2)} on issued invoices.`);
  return { blocking, warnings, counts: { ...c, open_balance: num(c!.open_balance) } };
}

export async function getCompletionChecklist(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    return completionChecklist(tx, projectId);
  });
}

/** Closes a project with an immutable reconciliation snapshot. Owner only; blocking items must be resolved. */
export async function completeProject(db: Db, userId: string, projectId: string, input: unknown) {
  const { note, acknowledgeWarnings } = z.object({ note: z.string().max(2000).default(""), acknowledgeWarnings: z.boolean().default(false) }).parse(input ?? {});
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const p = await loadOrg(tx, "projects", projectId, m.orgId, { lock: true });
    if (p.status === "completed") throw conflict("This project is already completed.");
    if (p.status !== "active" && p.status !== "on_hold") throw conflict(`Only active projects can be completed; this one is ${p.status}.`);
    const check = await completionChecklist(tx, projectId);
    if (check.blocking.length) throw conflict("Resolve these before completing the project.", check);
    if (check.warnings.length && !acknowledgeWarnings) throw conflict("Review these warnings, then confirm to complete.", check);
    const [ctx] = await tx.query("SELECT p.name, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = $1", [projectId]);
    const actuals = await projectActuals(tx, projectId);
    const internal = { project: ctx, completedOn: today(), note, warnings: check.warnings, ...actuals };
    // Client-facing reconciliation: contract, billing and payments only — never costs or contribution.
    const client = {
      project: ctx!.name, client: ctx!.client_name, completedOn: today(),
      originalContractCents: actuals.totals.originalContractCents, changeOrderCents: actuals.totals.changeOrderCents, contractCents: actuals.totals.contractCents,
      billedCents: actuals.totals.billedCents, taxBilledCents: actuals.totals.taxBilledCents, creditsCents: actuals.totals.creditsCents,
      collectedCents: actuals.totals.collectedCents, outstandingCents: actuals.totals.outstandingCents,
    };
    const snap = await snapshot(tx, m, "projects", projectId, "final_reconciliation", internal, client);
    await tx.query("SELECT set_config('ow.audit_reason', $1, true)", [note || "Project completed"]);
    await tx.query("UPDATE projects SET status = 'completed', completed_at = now(), reconciliation_snapshot_id = $2 WHERE id = $1", [projectId, snap.id]);
    await tx.query("UPDATE tasks SET status = 'done', completed_at = COALESCE(completed_at, now()) WHERE project_id = $1 AND status IN ('open','in_progress')", [projectId]);
    return { snapshotSha256: snap.sha, totals: actuals.totals };
  });
}

/* ───────── Owner dashboard ───────── */

export async function dashboard(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    if (m.canSeeCosts) await sweepOverdue(tx, m.orgId);
    const t = today();
    const monthStart = `${t.slice(0, 8)}01`;
    const yearStart = `${t.slice(0, 4)}-01-01`;
    const w = weekBounds();
    const [k] = await tx.query(
      `SELECT
         (SELECT count(*)::int FROM projects WHERE org_id = $1 AND status = 'active') AS active_projects,
         (SELECT count(*)::int FROM projects WHERE org_id = $1 AND status IN ('intake','estimating','proposed')) AS pipeline_projects,
         (SELECT COALESCE(sum(contract_cents),0)::bigint FROM estimate_versions WHERE org_id = $1 AND status = 'submitted' AND (valid_until IS NULL OR valid_until >= current_date)) AS pipeline_cents,
         (SELECT COALESCE(sum(contract_cents),0)::bigint FROM contract_lines cl JOIN projects p ON p.id = cl.project_id WHERE cl.org_id = $1 AND cl.active AND p.status IN ('active','on_hold')) AS active_contract_cents,
         (SELECT COALESCE(sum(subtotal_cents),0)::bigint FROM invoices WHERE org_id = $1 AND status NOT IN ('draft','void') AND issue_date >= $2) AS invoiced_mtd,
         (SELECT COALESCE(sum(subtotal_cents),0)::bigint FROM invoices WHERE org_id = $1 AND status NOT IN ('draft','void') AND issue_date >= $3) AS invoiced_ytd,
         (SELECT COALESCE(sum(amount_cents),0)::bigint FROM payments WHERE org_id = $1 AND received_on >= $2) - (SELECT COALESCE(sum(amount_cents),0)::bigint FROM refunds WHERE org_id = $1 AND refunded_on >= $2) AS collected_mtd,
         (SELECT COALESCE(sum(amount_cents),0)::bigint FROM payments WHERE org_id = $1 AND received_on >= $3) - (SELECT COALESCE(sum(amount_cents),0)::bigint FROM refunds WHERE org_id = $1 AND refunded_on >= $3) AS collected_ytd,
         (SELECT COALESCE(sum(total_cents - paid_cents),0)::bigint FROM invoices WHERE org_id = $1 AND status IN ('issued','partially_paid','overdue')) AS ar_cents,
         (SELECT COALESCE(sum(total_cents - paid_cents),0)::bigint FROM invoices WHERE org_id = $1 AND status = 'overdue') AS overdue_cents,
         (SELECT COALESCE(sum(amount_cents - ow_source_used(id, NULL)),0)::bigint FROM payments WHERE org_id = $1 AND is_deposit) AS deposits_held_cents,
         (SELECT COALESCE(sum((te.billable_ch * te.billing_rate_cents + 50) / 100),0)::bigint FROM time_entries te JOIN contract_lines cl ON cl.id = te.contract_line_id
            WHERE te.org_id = $1 AND te.status = 'approved' AND te.billable AND cl.billing_source = 'time' AND cl.active
            AND NOT EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = te.id AND ite.active)) AS unbilled_time_cents,
         (SELECT COALESCE(sum(amount_cents),0)::bigint FROM billing_milestones WHERE org_id = $1 AND active AND status = 'ready') AS ready_milestones_cents,
         (SELECT COALESCE(sum(e.amount_cents),0)::bigint FROM expenses e WHERE e.org_id = $1 AND e.status = 'approved' AND e.reimbursable
            AND NOT EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'expense' AND c.item_key = e.id::text AND c.active)) AS unbilled_expenses_cents,
         (SELECT COALESCE(sum(weekly_capacity_ch),0)::int FROM team_members WHERE org_id = $1 AND active) AS week_capacity_ch,
         (SELECT COALESCE(sum(duration_ch),0)::int FROM time_entries WHERE org_id = $1 AND work_date BETWEEN $4 AND $5 AND status <> 'rejected') AS week_logged_ch,
         (SELECT COALESCE(sum(billable_ch),0)::int FROM time_entries WHERE org_id = $1 AND work_date BETWEEN $4 AND $5 AND status <> 'rejected' AND billable) AS week_billable_ch,
         (SELECT COALESCE(sum(amount_cents),0)::bigint FROM supplier_bills WHERE org_id = $1 AND status IN ('open','approved')) AS payables_cents`,
      [m.orgId, monthStart, yearStart, w.start, w.end],
    );
    const n = (x: unknown) => num(x);
    const metrics: Row = {
      activeProjects: k!.active_projects, pipelineProjects: k!.pipeline_projects, pipelineCents: n(k!.pipeline_cents),
      weekCapacityCh: k!.week_capacity_ch, weekLoggedCh: k!.week_logged_ch, weekBillableCh: k!.week_billable_ch,
      utilizationPpm: k!.week_capacity_ch ? mulDiv(k!.week_billable_ch, PPM_ONE, k!.week_capacity_ch) : null,
    };
    if (m.canSeeCosts) {
      Object.assign(metrics, {
        activeContractCents: n(k!.active_contract_cents), invoicedMtdCents: n(k!.invoiced_mtd), invoicedYtdCents: n(k!.invoiced_ytd),
        collectedMtdCents: n(k!.collected_mtd), collectedYtdCents: n(k!.collected_ytd), receivablesCents: n(k!.ar_cents), overdueCents: n(k!.overdue_cents),
        depositsHeldCents: n(k!.deposits_held_cents), unbilledCents: n(k!.unbilled_time_cents) + n(k!.ready_milestones_cents) + n(k!.unbilled_expenses_cents),
        unbilledBreakdown: { timeCents: n(k!.unbilled_time_cents), milestonesCents: n(k!.ready_milestones_cents), expensesCents: n(k!.unbilled_expenses_cents) },
        payablesCents: n(k!.payables_cents),
      });
    }

    // Project health: hours burn and billing progress.
    const projects = await tx.query(
      `SELECT p.id, p.name, c.name AS client_name, p.status,
         COALESCE((SELECT sum(approved_hours_ch) FROM contract_lines WHERE project_id = p.id AND active), 0)::int AS est_ch,
         COALESCE((SELECT sum(duration_ch) FROM time_entries WHERE project_id = p.id AND status <> 'rejected'), 0)::int AS actual_ch,
         COALESCE((SELECT sum(contract_cents) FROM contract_lines WHERE project_id = p.id AND active), 0)::bigint AS contract_cents,
         COALESCE((SELECT sum(subtotal_cents) FROM invoices WHERE project_id = p.id AND status NOT IN ('draft','void')), 0)::bigint AS billed_cents,
         COALESCE((SELECT sum(paid_cents) FROM invoices WHERE project_id = p.id AND status <> 'void'), 0)::bigint AS collected_cents
       FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.org_id = $1 AND p.status IN ('active','on_hold') ORDER BY p.name`,
      [m.orgId],
    );
    const health = projects.map((p) => {
      const out: Row = { id: p.id, name: p.name, client_name: p.client_name, status: p.status, est_ch: p.est_ch, actual_ch: p.actual_ch, hours_used_ppm: p.est_ch ? mulDiv(p.actual_ch, PPM_ONE, p.est_ch) : null };
      if (m.canSeeCosts) Object.assign(out, { contract_cents: n(p.contract_cents), billed_cents: n(p.billed_cents), collected_cents: n(p.collected_cents), billed_ppm: n(p.contract_cents) ? mulDiv(n(p.billed_cents), PPM_ONE, n(p.contract_cents)) : null });
      return out;
    });

    return { metrics, projects: health, actions: await actionQueue(tx, m.orgId, m), asOf: t };
  });
}

async function actionQueue(tx: Tx, orgId: string, m: { isOwner: boolean; canSeeCosts: boolean; canManageDesign: boolean; userId: string }) {
  const items: Row[] = [];
  const add = (urgency: number, kind: string, label: string, link: string, who: "owner" | "finance" | "manager" | "staff", entityId?: string) => {
    const allowed = who === "staff" || (who === "owner" && m.isOwner) || (who === "finance" && m.canSeeCosts) || (who === "manager" && (m.canManageDesign || m.canSeeCosts));
    if (allowed) items.push({ urgency, kind, label, link, entityId });
  };
  for (const r of await tx.query(
    `SELECT v.id, e.number, p.name FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
     WHERE v.org_id = $1 AND v.status = 'draft' AND v.requires_owner_approval AND v.owner_approval_id IS NULL`, [orgId])) add(1, "estimate_approval", `Approve pricing on ${r.number} (${r.name})`, `/version/${r.id}`, "owner", r.id);
  for (const r of await tx.query("SELECT po.id, po.number, v.name FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id WHERE po.org_id = $1 AND po.status = 'draft' AND EXISTS (SELECT 1 FROM purchase_order_items WHERE purchase_order_id = po.id)", [orgId]))
    add(1, "po_approval", `Approve purchase order ${r.number} (${r.name})`, `/procurement/po/${r.id}`, "owner", r.id);
  const [fp] = await tx.query("SELECT count(*)::int AS n FROM furniture_products WHERE org_id = $1 AND approval_status = 'client_approved' AND NOT archived", [orgId]);
  if (fp!.n) add(2, "furniture_approval", `${fp!.n} client-approved selections await your purchase approval`, "/procurement?tab=selections", "owner");
  for (const r of await tx.query("SELECT b.id, b.bill_number, COALESCE(v.name, tm.name) AS party FROM supplier_bills b LEFT JOIN vendors v ON v.id = b.vendor_id LEFT JOIN team_members tm ON tm.id = b.team_member_id WHERE b.org_id = $1 AND b.status = 'open'", [orgId]))
    add(2, "bill_approval", `Approve bill ${r.bill_number} from ${r.party}`, "/procurement?tab=bills", "owner", r.id);
  for (const r of await tx.query("SELECT i.id, i.number, c.name, i.total_cents - i.paid_cents AS bal FROM invoices i JOIN clients c ON c.id = i.client_id WHERE i.org_id = $1 AND i.status = 'overdue' ORDER BY i.due_date", [orgId]))
    add(1, "overdue_invoice", `Follow up: ${r.number} overdue (${r.name}, ${(num(r.bal) / 100).toFixed(2)} due)`, `/invoices/${r.id}`, "finance", r.id);
  for (const r of await tx.query("SELECT bm.id, bm.label, p.name, p.id AS pid FROM billing_milestones bm JOIN projects p ON p.id = bm.project_id WHERE bm.org_id = $1 AND bm.active AND bm.status = 'ready'", [orgId]))
    add(2, "milestone_ready", `Invoice milestone "${r.label}" (${r.name})`, `/invoices?tab=new&project=${r.pid}`, "finance", r.id);
  const [di] = await tx.query("SELECT count(*)::int AS n FROM invoices WHERE org_id = $1 AND status = 'draft'", [orgId]);
  if (di!.n) add(3, "draft_invoices", `${di!.n} draft invoices to review and issue`, "/invoices?tab=invoices", "finance");
  const [ta] = await tx.query("SELECT count(*)::int AS n FROM time_entries WHERE org_id = $1 AND status = 'submitted'", [orgId]);
  if (ta!.n) add(2, "time_approval", `${ta!.n} time entries await approval`, "/time?tab=approvals", "manager");
  const [ea] = await tx.query("SELECT count(*)::int AS n FROM expenses WHERE org_id = $1 AND status = 'submitted'", [orgId]);
  if (ea!.n) add(2, "expense_approval", `${ea!.n} expenses await approval`, "/time?tab=expenses", "finance");
  for (const r of await tx.query("SELECT co.id, co.number, p.name, p.id AS pid FROM change_orders co JOIN projects p ON p.id = co.project_id WHERE co.org_id = $1 AND co.status = 'submitted'", [orgId]))
    add(3, "change_order", `Record the client's decision on ${r.number} (${r.name})`, `/projects/${r.pid}?tab=change-orders`, "manager", r.id);
  for (const r of await tx.query(
    `SELECT v.id, e.number, p.name, v.valid_until FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
     WHERE v.org_id = $1 AND v.status = 'submitted' AND v.valid_until <= current_date + 7`, [orgId]))
    add(String(r.valid_until) < today() ? 2 : 3, "proposal_expiry", `${r.number} (${r.name}) ${String(r.valid_until) < today() ? "expired" : "expires " + r.valid_until} — follow up`, `/version/${r.id}`, "staff", r.id);
  for (const r of await tx.query("SELECT n.title, n.link, n.entity_id FROM notifications n WHERE n.org_id = $1 AND n.kind IN ('budget','backorder') AND n.read_at IS NULL ORDER BY n.created_at DESC LIMIT 20", [orgId]))
    add(2, "alert", r.title, r.link || "/", "manager", r.entity_id);
  return items.sort((a, b) => a.urgency - b.urgency);
}

/* ───────── Accounting exports (CSV) ───────── */

export const EXPORT_KINDS = ["invoices", "invoice_lines", "payments", "allocations", "credit_notes", "refunds", "expenses", "supplier_bills", "time", "contractors"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/** CSV cell: quoted, and neutralized against spreadsheet formula injection. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const toCsv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
const money = (c: unknown) => (num(c) / 100).toFixed(2);
const hours = (ch: unknown) => (num(ch) / 100).toFixed(2);

export async function exportCsv(db: Db, userId: string, kind: ExportKind, from: string, to: string): Promise<{ csv: string; filename: string }> {
  if (!EXPORT_KINDS.includes(kind)) throw unprocessable("Unknown export.");
  isoDate.parse(from);
  isoDate.parse(to);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const P = [m.orgId, from, to];
    let header: string[];
    let rows: unknown[][];
    switch (kind) {
      case "invoices": {
        header = ["transaction_id", "invoice_number", "status", "kind", "issue_date", "due_date", "client", "project", "subtotal", "tax", "total", "paid", "balance", "tax_jurisdiction", "tax_rate_pct", "exempt_certificate", "void_reason"];
        const r = await tx.query(
          `SELECT i.*, c.name AS client, p.name AS project FROM invoices i JOIN clients c ON c.id = i.client_id JOIN projects p ON p.id = i.project_id
           WHERE i.org_id = $1 AND i.status <> 'draft' AND i.issue_date BETWEEN $2 AND $3 ORDER BY i.issue_date, i.number`, P);
        rows = r.map((x) => [x.id, x.number, x.status, x.kind, x.issue_date, x.due_date, x.client, x.project, money(x.subtotal_cents), money(x.tax_cents), money(x.total_cents), money(x.paid_cents), money(x.status === "void" ? 0 : num(x.total_cents) - num(x.paid_cents)), x.tax_jurisdiction, (x.tax_rate_ppm / 10_000).toFixed(4), x.tax_exempt_certificate, x.void_reason]);
        break;
      }
      case "invoice_lines": {
        header = ["transaction_id", "invoice_id", "invoice_number", "issue_date", "source", "description", "milestone", "hours", "rate", "amount", "tax_class", "tax", "contract_line_id", "change_order_id", "expense_id"];
        const r = await tx.query(
          `SELECT il.*, i.number, i.issue_date FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
           WHERE i.org_id = $1 AND i.status NOT IN ('draft','void') AND i.issue_date BETWEEN $2 AND $3 ORDER BY i.issue_date, i.number, il.sort`, P);
        rows = r.map((x) => [x.id, x.invoice_id, x.number, x.issue_date, x.source_kind, x.description, x.milestone_label, x.quantity_ch === null ? "" : hours(x.quantity_ch), x.rate_cents === null ? "" : money(x.rate_cents), money(x.amount_cents), x.tax_class, money(x.tax_cents), x.contract_line_id, x.change_order_id, x.expense_id]);
        break;
      }
      case "payments": {
        header = ["transaction_id", "received_on", "client", "project", "method", "reference", "amount", "deposit", "applied", "unapplied", "note"];
        const r = await tx.query(
          `SELECT p.*, c.name AS client, pr.name AS project, ow_source_used(p.id, NULL) AS used FROM payments p JOIN clients c ON c.id = p.client_id LEFT JOIN projects pr ON pr.id = p.project_id
           WHERE p.org_id = $1 AND p.received_on BETWEEN $2 AND $3 ORDER BY p.received_on`, P);
        rows = r.map((x) => [x.id, x.received_on, x.client, x.project, x.method, x.reference, money(x.amount_cents), x.is_deposit ? "yes" : "no", money(x.used), money(num(x.amount_cents) - num(x.used)), x.note]);
        break;
      }
      case "allocations": {
        header = ["transaction_id", "applied_at", "source_type", "source_id", "source_reference", "invoice_id", "invoice_number", "amount"];
        const r = await tx.query(
          `SELECT a.*, i.number, p.reference, cn.number AS cn_number FROM payment_allocations a JOIN invoices i ON i.id = a.invoice_id LEFT JOIN payments p ON p.id = a.payment_id
           LEFT JOIN credit_notes cn ON cn.id = a.credit_note_id WHERE a.org_id = $1 AND a.created_at::date BETWEEN $2 AND $3 ORDER BY a.created_at`, P);
        rows = r.map((x) => [x.id, x.created_at, x.payment_id ? "payment" : "credit_note", x.payment_id ?? x.credit_note_id, x.reference ?? x.cn_number, x.invoice_id, x.number, money(x.amount_cents)]);
        break;
      }
      case "credit_notes": {
        header = ["transaction_id", "credit_note_number", "issued_at", "client", "invoice_id", "reason", "amount", "tax", "tax_class", "bucket", "returned_quantity"];
        const r = await tx.query("SELECT cn.*, c.name AS client FROM credit_notes cn JOIN clients c ON c.id = cn.client_id WHERE cn.org_id = $1 AND cn.created_at::date BETWEEN $2 AND $3 ORDER BY cn.created_at", P);
        rows = r.map((x) => [x.id, x.number, x.created_at, x.client, x.invoice_id, x.reason, money(x.amount_cents), money(x.tax_cents), x.tax_class, x.bucket, x.returned_quantity]);
        break;
      }
      case "refunds": {
        header = ["transaction_id", "refunded_on", "client", "source_type", "source_id", "method", "reference", "amount", "note"];
        const r = await tx.query("SELECT rf.*, c.name AS client FROM refunds rf JOIN clients c ON c.id = rf.client_id WHERE rf.org_id = $1 AND rf.refunded_on BETWEEN $2 AND $3 ORDER BY rf.refunded_on", P);
        rows = r.map((x) => [x.id, x.refunded_on, x.client, x.payment_id ? "payment" : "credit_note", x.payment_id ?? x.credit_note_id, x.method, x.reference, money(x.amount_cents), x.note]);
        break;
      }
      case "expenses": {
        header = ["transaction_id", "incurred_on", "project", "person", "vendor", "category", "description", "amount", "reimbursable", "markup_pct", "tax_class", "status", "receipt_attached"];
        const r = await tx.query(
          `SELECT e.*, p.name AS project, tm.name AS person, v.name AS vendor FROM expenses e JOIN projects p ON p.id = e.project_id LEFT JOIN team_members tm ON tm.id = e.team_member_id
           LEFT JOIN vendors v ON v.id = e.vendor_id WHERE e.org_id = $1 AND e.incurred_on BETWEEN $2 AND $3 ORDER BY e.incurred_on`, P);
        rows = r.map((x) => [x.id, x.incurred_on, x.project, x.person, x.vendor, x.category, x.description, money(x.amount_cents), x.reimbursable ? "yes" : "no", (x.markup_ppm / 10_000).toFixed(2), x.tax_class, x.status, x.receipt_attachment_id ? "yes" : "no"]);
        break;
      }
      case "supplier_bills": {
        header = ["transaction_id", "bill_date", "party", "party_type", "bill_number", "po_number", "project", "category", "amount", "due_on", "status", "paid_on"];
        const r = await tx.query(
          `SELECT b.*, COALESCE(v.name, tm.name) AS party, po.number AS po_number, p.name AS project FROM supplier_bills b LEFT JOIN vendors v ON v.id = b.vendor_id
           LEFT JOIN team_members tm ON tm.id = b.team_member_id LEFT JOIN purchase_orders po ON po.id = b.purchase_order_id LEFT JOIN projects p ON p.id = b.project_id
           WHERE b.org_id = $1 AND COALESCE(b.bill_date, b.created_at::date) BETWEEN $2 AND $3 ORDER BY b.bill_date`, P);
        rows = r.map((x) => [x.id, x.bill_date, x.party, x.is_contractor_invoice ? "contractor" : "vendor", x.bill_number, x.po_number, x.project, x.category, money(x.amount_cents), x.due_on, x.status, x.paid_on]);
        break;
      }
      case "time": {
        header = ["transaction_id", "work_date", "person", "project", "scope_line", "hours_worked", "billable_hours", "billing_rate", "cost_rate", "status", "invoiced", "description"];
        const r = await tx.query(
          `SELECT te.*, tm.name AS person, p.name AS project, cl.label AS line,
             EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = te.id AND ite.active) AS invoiced
           FROM time_entries te JOIN team_members tm ON tm.id = te.team_member_id JOIN projects p ON p.id = te.project_id LEFT JOIN contract_lines cl ON cl.id = te.contract_line_id
           WHERE te.org_id = $1 AND te.status = 'approved' AND te.work_date BETWEEN $2 AND $3 ORDER BY te.work_date`, P);
        rows = r.map((x) => [x.id, x.work_date, x.person, x.project, x.line, hours(x.duration_ch), hours(x.billable_ch), money(x.billing_rate_cents), money(x.cost_rate_cents), x.status, x.invoiced ? "yes" : "no", x.description]);
        break;
      }
      case "contractors": {
        header = ["team_member_id", "name", "classification_recorded", "agreement_status", "approved_hours", "approved_cost", "invoiced", "paid"];
        const s = await compensationSummaryIn(tx, m.orgId, from, to);
        rows = s.filter((x) => x.kind === "independent_business").map((x) => [x.id, x.name, x.kind, x.agreement_status, hours(x.approved_ch), money(x.approved_cost_cents), money(x.invoiced_cents), money(x.paid_cents)]);
        break;
      }
    }
    await tx.query("INSERT INTO audit_events (org_id, actor_user_id, entity, action, after) VALUES ($1, $2, 'exports', 'csv_export', $3)", [m.orgId, m.userId, JSON.stringify({ kind, from, to, rows: rows.length })]);
    await audit(tx, m, "exports", null, `export_${kind}`, { from, to, rows: rows.length });
    return { csv: toCsv(header, rows), filename: `otherwell-${kind}-${from}-to-${to}.csv` };
  });
}

async function compensationSummaryIn(tx: Tx, orgId: string, from: string, to: string) {
  return tx.query(
    `SELECT tm.id, tm.name, tm.kind, tm.agreement_status, COALESCE(sum(te.duration_ch), 0)::int AS approved_ch,
       COALESCE(sum((te.duration_ch * te.cost_rate_cents + 50) / 100), 0)::bigint AS approved_cost_cents,
       COALESCE((SELECT sum(amount_cents) FROM supplier_bills b WHERE b.team_member_id = tm.id AND b.status <> 'void' AND b.bill_date BETWEEN $2 AND $3), 0)::bigint AS invoiced_cents,
       COALESCE((SELECT sum(amount_cents) FROM supplier_bills b WHERE b.team_member_id = tm.id AND b.status = 'paid' AND b.bill_date BETWEEN $2 AND $3), 0)::bigint AS paid_cents
     FROM team_members tm LEFT JOIN time_entries te ON te.team_member_id = tm.id AND te.status = 'approved' AND te.work_date BETWEEN $2 AND $3
     WHERE tm.org_id = $1 GROUP BY tm.id ORDER BY tm.name`,
    [orgId, from, to],
  );
}

/* ───────── Sales-tax report ───────── */

/**
 * Taxable, exempt and non-taxable sales and tax billed, by jurisdiction and tax class, for invoices issued in
 * the period (void invoices excluded), less credit notes issued in the period. For filing preparation only:
 * rates and classifications must be verified by the studio's accountant.
 */
export async function taxReport(db: Db, userId: string, from: string, to: string) {
  isoDate.parse(from);
  isoDate.parse(to);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const lines = await tx.query(
      `SELECT i.tax_jurisdiction AS jurisdiction, i.tax_rate_ppm, il.tax_class, (i.tax_exempt_certificate <> '') AS exempt,
         sum(il.amount_cents)::bigint AS sales, sum(il.tax_cents)::bigint AS tax, sum(il.amount_cents) FILTER (WHERE il.tax_cents > 0)::bigint AS taxable
       FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
       WHERE i.org_id = $1 AND i.status NOT IN ('draft','void') AND i.issue_date BETWEEN $2 AND $3
       GROUP BY 1, 2, 3, 4 ORDER BY 1, 3`,
      [m.orgId, from, to],
    );
    const credits = await tx.query(
      `SELECT COALESCE(i.tax_jurisdiction, '') AS jurisdiction, cn.tax_class, sum(cn.amount_cents)::bigint AS amount, sum(cn.tax_cents)::bigint AS tax
       FROM credit_notes cn LEFT JOIN invoices i ON i.id = cn.invoice_id WHERE cn.org_id = $1 AND cn.created_at::date BETWEEN $2 AND $3 GROUP BY 1, 2`,
      [m.orgId, from, to],
    );
    const rows = lines.map((l) => ({
      jurisdiction: l.jurisdiction || "(no tax profile)", taxRatePpm: l.tax_rate_ppm, taxClass: l.tax_class, salesCents: num(l.sales),
      taxableSalesCents: num(l.taxable), exemptSalesCents: l.exempt ? num(l.sales) : 0, nonTaxableSalesCents: l.exempt ? 0 : num(l.sales) - num(l.taxable), taxCents: num(l.tax),
    }));
    const creditRows = credits.map((c) => ({ jurisdiction: c.jurisdiction || "(not linked to an invoice)", taxClass: c.tax_class, amountCents: num(c.amount), taxCents: num(c.tax) }));
    return {
      from, to, rows, credits: creditRows,
      totals: {
        salesCents: sum(rows.map((r) => r.salesCents)), taxableSalesCents: sum(rows.map((r) => r.taxableSalesCents)), exemptSalesCents: sum(rows.map((r) => r.exemptSalesCents)),
        taxCents: sum(rows.map((r) => r.taxCents)), creditTaxCents: sum(creditRows.map((c) => c.taxCents)), netTaxCents: sum(rows.map((r) => r.taxCents)) - sum(creditRows.map((c) => c.taxCents)),
      },
      disclaimer: "Prepared from issued invoices for filing preparation. Tax rates, taxability of each class and exemption certificates must be verified by your accountant before filing.",
    };
  });
}

export async function receivablesAging(tx: Tx, orgId: string) {
  const rows = await tx.query("SELECT due_date, total_cents - paid_cents AS bal FROM invoices WHERE org_id = $1 AND status IN ('issued','partially_paid','overdue')", [orgId]);
  const out: Record<string, number> = { current: 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  for (const r of rows) out[agingBucket(String(r.due_date), today())] = (out[agingBucket(String(r.due_date), today())] ?? 0) + num(r.bal);
  return out;
}

