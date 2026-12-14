/**
 * Phase 2 — Time & Expenses and tasks (Sections 12–13).
 * Every operation runs with an explicit role check; time and cost rates are snapshotted on each entry
 * so later rate changes never rewrite history. Compensation hours (duration_ch) are never rounded.
 */
import { z } from "zod";
import { billableHours, budgetThresholdReached, secondsToCh, type TimeRounding } from "../src/domain/billing";
import { formatPpm } from "../src/domain/money";
import { loadedCostCents } from "../src/domain/rates";
import type { CostBasis } from "../src/domain/types";
import { loadOrg, notify, num, requireFinance, requireManager, requireMember, requireStaffM, requireText, setAuditReason, today, type Row } from "./common";
import { currentRateCardVersionId } from "./catalog";
import type { Db, Tx } from "./db";
import { conflict, forbidden, notFound, unprocessable } from "./errors";
import type { Membership } from "./estimates";

/* ───────── Settings ───────── */

export interface BillingSettings {
  incrementCh: number;
  rounding: TimeRounding;
  thresholdsPpm: number[];
  dueDays: number;
  receiptRequiredOverCents: number;
}

export async function billingSettings(tx: Tx, orgId: string): Promise<BillingSettings> {
  const [s] = await tx.query("SELECT * FROM pricing_settings WHERE org_id = $1", [orgId]);
  return {
    incrementCh: s?.time_increment_ch ?? 25,
    rounding: (s?.time_rounding ?? "nearest") as TimeRounding,
    thresholdsPpm: (s?.budget_thresholds_ppm ?? [750_000, 900_000, 1_000_000]).map(Number),
    dueDays: s?.invoice_due_days ?? 30,
    receiptRequiredOverCents: Number(s?.receipt_required_over_cents ?? 7500),
  };
}

export const billingSettingsSchema = z.object({
  incrementCh: z.number().int().min(1).max(100),
  rounding: z.enum(["none", "nearest", "up"]),
  thresholdsPpm: z.array(z.number().int().min(1).max(2_000_000)).min(1).max(5),
  dueDays: z.number().int().min(0).max(120),
  receiptRequiredOverCents: z.number().int().min(0),
});

export async function saveBillingSettings(db: Db, userId: string, input: unknown) {
  const s = billingSettingsSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await tx.query(
      `UPDATE pricing_settings SET time_increment_ch = $2, time_rounding = $3, budget_thresholds_ppm = $4, invoice_due_days = $5, receipt_required_over_cents = $6 WHERE org_id = $1`,
      [m.orgId, s.incrementCh, s.rounding, s.thresholdsPpm.sort((a, b) => a - b), s.dueDays, s.receiptRequiredOverCents],
    );
    return { ok: true };
  });
}

/* ───────── Team member of the signed-in user ───────── */

export async function myTeamMember(tx: Tx, m: Membership): Promise<Row> {
  const [t] = await tx.query("SELECT * FROM team_members WHERE org_id = $1 AND user_id = $2 AND active", [m.orgId, m.userId]);
  if (!t) throw conflict("Your account has no team profile yet. Ask the owner to add you under Team & Contractors.");
  return t;
}

/** Resolves whose entry this is: yourself, or (finance/owner only) another team member. */
async function entryOwner(tx: Tx, m: Membership, teamMemberId?: string | null): Promise<Row> {
  if (!teamMemberId) return myTeamMember(tx, m);
  const t = await loadOrg(tx, "team_members", teamMemberId, m.orgId);
  if (t.user_id !== m.userId && !m.canSeeCosts) throw forbidden("You can only log your own time.");
  return t;
}

/* ───────── Rate snapshot ───────── */

/**
 * Billing rate: the approved contract line's rate, else the member's project rate, else the rate card.
 * Cost rate: the member's compensation effective on the work date, else the rate card's role cost.
 */
export async function rateSnapshot(tx: Tx, orgId: string, member: Row, contractLineId: string | null, workDate: string) {
  let billing: number | null = null;
  if (contractLineId) {
    const [cl] = await tx.query("SELECT client_rate_cents FROM contract_lines WHERE id = $1", [contractLineId]);
    if (cl && num(cl.client_rate_cents) > 0) billing = num(cl.client_rate_cents);
  }
  const [comp] = await tx.query(
    "SELECT cost_basis, client_rate_cents FROM team_member_compensation WHERE team_member_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC LIMIT 1",
    [member.id, workDate],
  );
  if (billing === null && comp?.client_rate_cents) billing = num(comp.client_rate_cents);
  let cost: number | null = comp ? loadedCostCents(comp.cost_basis as CostBasis) : null;
  if ((billing === null || cost === null) && member.role_code) {
    const v = await currentRateCardVersionId(tx, orgId);
    const [r] = await tx.query(
      `SELECT r.client_rate_cents, c.cost_rate_cents FROM rate_card_roles r
       LEFT JOIN rate_card_role_costs c ON c.version_id = r.version_id AND c.role_code = r.role_code
       WHERE r.version_id = $1 AND r.role_code = $2`,
      [v, member.role_code],
    );
    if (billing === null && r) billing = num(r.client_rate_cents);
    if (cost === null && r) cost = num(r.cost_rate_cents);
  }
  return { billingRateCents: billing ?? 0, costRateCents: cost ?? 0 };
}

/* ───────── Scope references ───────── */

async function checkRefs(tx: Tx, orgId: string, r: { projectId: string; roomId?: string | null; taskId?: string | null; contractLineId?: string | null }) {
  const project = await loadOrg(tx, "projects", r.projectId, orgId);
  if (project.status === "completed" || project.status === "cancelled") throw conflict(`This project is ${project.status}; time and expenses can no longer be added.`);
  let contractLineId = r.contractLineId ?? null;
  if (r.roomId) {
    const [x] = await tx.query("SELECT 1 FROM rooms WHERE id = $1 AND project_id = $2", [r.roomId, project.id]);
    if (!x) throw unprocessable("That room is not part of this project.");
  }
  if (r.taskId) {
    const [t] = await tx.query("SELECT contract_line_id FROM tasks WHERE id = $1 AND project_id = $2", [r.taskId, project.id]);
    if (!t) throw unprocessable("That task is not part of this project.");
    contractLineId = contractLineId ?? t.contract_line_id;
  }
  if (contractLineId) {
    const [cl] = await tx.query("SELECT 1 FROM contract_lines WHERE id = $1 AND project_id = $2 AND active", [contractLineId, project.id]);
    if (!cl) throw unprocessable("That scope line is not part of this project's approved contract.");
  }
  return { project, contractLineId };
}

/* ───────── Budget warnings ───────── */

/** Notifies (once per threshold) when logged hours reach 75 / 90 / 100 % of approved or capped hours. */
export async function checkBudget(tx: Tx, orgId: string, contractLineId: string | null) {
  if (!contractLineId) return null;
  const [cl] = await tx.query(
    `SELECT cl.*, p.name AS project_name,
       COALESCE((SELECT sum(cap_hours_ch) FROM contract_lines a WHERE a.amends_contract_line_id = cl.id AND a.active), 0) AS extra_cap,
       COALESCE((SELECT sum(approved_hours_ch) FROM contract_lines a WHERE a.amends_contract_line_id = cl.id AND a.active), 0) AS extra_hours
     FROM contract_lines cl JOIN projects p ON p.id = cl.project_id WHERE cl.id = $1`,
    [contractLineId],
  );
  if (!cl) return null;
  const approved = cl.cap_hours_ch !== null ? num(cl.cap_hours_ch) + num(cl.extra_cap) : num(cl.approved_hours_ch) + num(cl.extra_hours);
  const [u] = await tx.query("SELECT COALESCE(sum(duration_ch), 0) AS used FROM time_entries WHERE contract_line_id = $1 AND status <> 'rejected'", [contractLineId]);
  const used = num(u!.used);
  const s = await billingSettings(tx, orgId);
  const hit = budgetThresholdReached(used, approved, s.thresholdsPpm);
  if (hit !== null) {
    const capped = cl.method === "capped_hourly";
    await notify(tx, orgId, {
      kind: "budget",
      title: `${cl.project_name}: ${cl.label} at ${formatPpm(hit, 0)} of ${capped ? "the hourly cap" : "approved hours"}`,
      body: hit >= 1_000_000 ? (capped ? "Hours beyond the cap are not billable without a change order." : "Consider a change order before continuing.") : "Review progress against the estimate.",
      entity: "contract_lines",
      entityId: contractLineId,
      urgency: hit >= 1_000_000 ? 1 : 2,
      link: `/projects/${cl.project_id}`,
      dedupeKey: `budget:${contractLineId}:${hit}`,
    });
  }
  return { usedCh: used, approvedCh: approved, thresholdPpm: hit };
}

/** Projects open for time and expenses, for any member's picker. Contractors receive names only. */
export async function listWorkProjects(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const rows = await tx.query(
      `SELECT p.id, p.name, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id
       WHERE p.org_id = $1 AND p.status NOT IN ('completed', 'cancelled') ORDER BY p.name`,
      [m.orgId],
    );
    return m.isStaff ? rows : rows.map(({ id, name }) => ({ id, name }));
  });
}

/* ───────── Tasks ───────── */

const taskSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4000).default(""),
  roomId: z.string().uuid().nullable().default(null),
  contractLineId: z.string().uuid().nullable().default(null),
  assigneeId: z.string().uuid().nullable().default(null),
  estimatedCh: z.number().int().min(0).max(1_000_000).default(0),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  status: z.enum(["open", "in_progress", "done", "cancelled"]).default("open"),
});

export async function listTasks(db: Db, userId: string, projectId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    await loadOrg(tx, "projects", projectId, m.orgId);
    return tx.query(
      `SELECT t.id, t.name, t.description, t.room_id, t.contract_line_id, t.assignee_id, t.estimated_ch, t.due_date, t.status, t.sort,
         r.name AS room_name, tm.name AS assignee_name,
         COALESCE((SELECT sum(duration_ch) FROM time_entries te WHERE te.task_id = t.id AND te.status <> 'rejected'), 0)::int AS actual_ch
       FROM tasks t LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN team_members tm ON tm.id = t.assignee_id
       WHERE t.project_id = $1 ORDER BY t.sort, t.created_at`,
      [projectId],
    );
  });
}

export async function saveTask(db: Db, userId: string, projectId: string, taskId: string | null, input: unknown) {
  const t = taskSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    await checkRefs(tx, m.orgId, { projectId, roomId: t.roomId, contractLineId: t.contractLineId });
    if (t.assigneeId) await loadOrg(tx, "team_members", t.assigneeId, m.orgId);
    if (taskId) {
      const existing = await loadOrg(tx, "tasks", taskId, m.orgId, { lock: true });
      if (existing.project_id !== projectId) throw notFound();
      await tx.query(
        `UPDATE tasks SET name = $2, description = $3, room_id = $4, contract_line_id = $5, assignee_id = $6, estimated_ch = $7, due_date = $8, status = $9,
           completed_at = CASE WHEN $9 = 'done' THEN COALESCE(completed_at, now()) ELSE NULL END WHERE id = $1`,
        [taskId, t.name, t.description, t.roomId, t.contractLineId, t.assigneeId, t.estimatedCh, t.dueDate, t.status],
      );
      return { id: taskId };
    }
    const [row] = await tx.query(
      `INSERT INTO tasks (org_id, project_id, name, description, room_id, contract_line_id, assignee_id, estimated_ch, due_date, status, sort)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, (SELECT COALESCE(max(sort), 0) + 1 FROM tasks WHERE project_id = $2)) RETURNING id`,
      [m.orgId, projectId, t.name, t.description, t.roomId, t.contractLineId, t.assigneeId, t.estimatedCh, t.dueDate, t.status],
    );
    return { id: row!.id as string };
  });
}

/* ───────── Time entries ───────── */

const TIME_COLUMNS = `te.id, te.team_member_id, tm.name AS member_name, te.project_id, p.name AS project_name, te.room_id, r.name AS room_name,
  te.task_id, t.name AS task_name, te.contract_line_id, cl.label AS contract_line_label, cl.method AS contract_method, te.work_date, te.started_at, te.ended_at,
  te.segment_started_at, te.accrued_seconds, te.duration_ch, te.billable_ch, te.description, te.billable, te.billing_rate_cents, te.cost_rate_cents,
  te.status, te.approved_at, te.rejection_reason, te.edited_reason, te.created_at,
  EXISTS (SELECT 1 FROM invoice_time_entries ite WHERE ite.time_entry_id = te.id AND ite.active) AS invoiced`;
const TIME_FROM = `time_entries te JOIN team_members tm ON tm.id = te.team_member_id JOIN projects p ON p.id = te.project_id
  LEFT JOIN rooms r ON r.id = te.room_id LEFT JOIN tasks t ON t.id = te.task_id LEFT JOIN contract_lines cl ON cl.id = te.contract_line_id`;

/** Internal cost rates are visible only to the owner and financial administrator. */
function shapeEntry(row: Row, m: Membership) {
  const out: Row = { ...row, billing_rate_cents: num(row.billing_rate_cents) };
  if (!m.canSeeCosts) delete out.cost_rate_cents;
  else out.cost_rate_cents = num(row.cost_rate_cents);
  return out;
}

export async function listTime(db: Db, userId: string, f: { scope: "mine" | "approvals" | "all"; projectId?: string | null; from?: string | null; to?: string | null; status?: string | null }) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const where = ["te.org_id = $1"];
    const params: unknown[] = [m.orgId];
    if (f.scope === "mine") {
      const me = await myTeamMember(tx, m).catch(() => null);
      if (!me) return { entries: [], running: null };
      params.push(me.id);
      where.push(`te.team_member_id = $${params.length}`);
    } else {
      if (!m.canSeeCosts && !m.canManageDesign) throw forbidden("Only the owner, a design manager or the financial administrator can review everyone's time.");
      if (f.scope === "approvals") where.push("te.status = 'submitted'");
    }
    if (f.projectId) (params.push(f.projectId), where.push(`te.project_id = $${params.length}`));
    if (f.from) (params.push(f.from), where.push(`te.work_date >= $${params.length}`));
    if (f.to) (params.push(f.to), where.push(`te.work_date <= $${params.length}`));
    if (f.status) (params.push(f.status), where.push(`te.status::text = $${params.length}`));
    const rows = await tx.query(`SELECT ${TIME_COLUMNS}, now() AS server_now FROM ${TIME_FROM} WHERE ${where.join(" AND ")} ORDER BY te.work_date DESC, te.created_at DESC LIMIT 500`, params);
    const entries = rows.map((r) => shapeEntry(r, m));
    return { entries, running: entries.find((e) => e.status === "running") ?? null };
  });
}

const timerStartSchema = z.object({
  projectId: z.string().uuid(),
  roomId: z.string().uuid().nullable().default(null),
  taskId: z.string().uuid().nullable().default(null),
  contractLineId: z.string().uuid().nullable().default(null),
  description: z.string().max(2000).default(""),
  billable: z.boolean().default(true),
});

export async function startTimer(db: Db, userId: string, input: unknown) {
  const i = timerStartSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const me = await myTeamMember(tx, m);
    const [running] = await tx.query("SELECT id FROM time_entries WHERE team_member_id = $1 AND status = 'running'", [me.id]);
    if (running) throw conflict("You already have a timer running. Stop it before starting another.", { entryId: running.id });
    const { contractLineId } = await checkRefs(tx, m.orgId, i);
    const rates = await rateSnapshot(tx, m.orgId, me, contractLineId, today());
    const [row] = await tx.query(
      `INSERT INTO time_entries (org_id, team_member_id, project_id, room_id, task_id, contract_line_id, work_date, started_at, segment_started_at,
         description, billable, billing_rate_cents, cost_rate_cents, status)
       VALUES ($1, $2, $3, $4, $5, $6, current_date, now(), now(), $7, $8, $9, $10, 'running') RETURNING id`,
      [m.orgId, me.id, i.projectId, i.roomId, i.taskId, contractLineId, i.description, i.billable, rates.billingRateCents, rates.costRateCents],
    );
    if (i.taskId) await tx.query("UPDATE tasks SET status = 'in_progress' WHERE id = $1 AND status = 'open'", [i.taskId]);
    return { id: row!.id as string };
  });
}

async function loadOwnRunning(tx: Tx, m: Membership, entryId: string) {
  const e = await loadOrg(tx, "time_entries", entryId, m.orgId, { lock: true });
  const me = await myTeamMember(tx, m);
  if (e.team_member_id !== me.id) throw notFound();
  if (e.status !== "running") throw conflict("This timer is no longer running.");
  return { e, me };
}

export async function pauseTimer(db: Db, userId: string, entryId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const { e } = await loadOwnRunning(tx, m, entryId);
    if (!e.segment_started_at) return { paused: true };
    await tx.query(
      `UPDATE time_entries SET accrued_seconds = accrued_seconds + GREATEST(0, floor(EXTRACT(EPOCH FROM now() - segment_started_at)))::int, segment_started_at = NULL WHERE id = $1`,
      [entryId],
    );
    return { paused: true };
  });
}

export async function resumeTimer(db: Db, userId: string, entryId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const { e } = await loadOwnRunning(tx, m, entryId);
    if (e.segment_started_at) return { running: true };
    await tx.query("UPDATE time_entries SET segment_started_at = now() WHERE id = $1", [entryId]);
    return { running: true };
  });
}

export async function stopTimer(db: Db, userId: string, entryId: string, input: unknown = {}) {
  const { description } = z.object({ description: z.string().max(2000).optional() }).parse(input ?? {});
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const { e } = await loadOwnRunning(tx, m, entryId);
    const [x] = await tx.query(
      "SELECT $1::int + CASE WHEN $2::timestamptz IS NULL THEN 0 ELSE GREATEST(0, floor(EXTRACT(EPOCH FROM now() - $2::timestamptz)))::int END AS secs",
      [e.accrued_seconds, e.segment_started_at],
    );
    const seconds = num(x!.secs);
    const durationCh = secondsToCh(seconds);
    const s = await billingSettings(tx, m.orgId);
    const billableCh = e.billable ? billableHours(durationCh, s.incrementCh, s.rounding) : 0;
    await tx.query(
      `UPDATE time_entries SET status = 'draft', ended_at = now(), segment_started_at = NULL, accrued_seconds = $2, duration_ch = $3, billable_ch = $4,
         description = COALESCE($5, description) WHERE id = $1`,
      [entryId, seconds, durationCh, billableCh, description ?? null],
    );
    const budget = await checkBudget(tx, m.orgId, e.contract_line_id);
    return { id: entryId, durationCh, billableCh, budget };
  });
}

const entrySchema = z.object({
  teamMemberId: z.string().uuid().nullable().optional(),
  projectId: z.string().uuid(),
  roomId: z.string().uuid().nullable().default(null),
  taskId: z.string().uuid().nullable().default(null),
  contractLineId: z.string().uuid().nullable().default(null),
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  durationCh: z.number().int().min(1).max(2400),
  description: z.string().max(2000).default(""),
  billable: z.boolean().default(true),
});

async function insertEntry(tx: Tx, m: Membership, i: z.infer<typeof entrySchema>) {
  const owner = await entryOwner(tx, m, i.teamMemberId);
  const { contractLineId } = await checkRefs(tx, m.orgId, i);
  if (i.workDate > today()) throw unprocessable("Time cannot be logged for a future date.");
  const rates = await rateSnapshot(tx, m.orgId, owner, contractLineId, i.workDate);
  const s = await billingSettings(tx, m.orgId);
  const [row] = await tx.query(
    `INSERT INTO time_entries (org_id, team_member_id, project_id, room_id, task_id, contract_line_id, work_date, duration_ch, billable_ch,
       description, billable, billing_rate_cents, cost_rate_cents, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'draft') RETURNING id`,
    [
      m.orgId, owner.id, i.projectId, i.roomId, i.taskId, contractLineId, i.workDate, i.durationCh,
      i.billable ? billableHours(i.durationCh, s.incrementCh, s.rounding) : 0, i.description, i.billable, rates.billingRateCents, rates.costRateCents,
    ],
  );
  await checkBudget(tx, m.orgId, contractLineId);
  return row!.id as string;
}

export async function createEntry(db: Db, userId: string, input: unknown) {
  const i = entrySchema.parse(input);
  return db.system(async (tx) => ({ id: await insertEntry(tx, await requireMember(tx, userId), i) }));
}

/** Weekly timesheet: several entries saved together (all or nothing). */
export async function saveTimesheet(db: Db, userId: string, input: unknown) {
  const { entries } = z.object({ entries: z.array(entrySchema).min(1).max(200) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const ids: string[] = [];
    for (const e of entries) ids.push(await insertEntry(tx, m, e));
    return { ids };
  });
}

const entryEditSchema = entrySchema.omit({ teamMemberId: true }).extend({ reason: z.string().max(500).optional() });

/**
 * Members edit their own draft or rejected entries. The owner or financial administrator may correct a
 * submitted or approved (not yet invoiced) entry, with a reason that is recorded in the audit trail.
 */
export async function updateEntry(db: Db, userId: string, entryId: string, input: unknown) {
  const i = entryEditSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const e = await loadOrg(tx, "time_entries", entryId, m.orgId, { lock: true });
    const me = await myTeamMember(tx, m).catch(() => null);
    const own = me?.id === e.team_member_id;
    let status = e.status;
    let reason = "";
    if (own && ["draft", "rejected"].includes(e.status)) {
      status = "draft";
    } else if (m.canSeeCosts && ["submitted", "approved", "draft", "rejected"].includes(e.status)) {
      reason = requireText(i.reason, "Give a reason for changing this time entry.");
    } else if (e.status === "running") {
      throw conflict("Stop the timer before editing.");
    } else {
      throw forbidden("Submitted and approved time can only be corrected by the owner or financial administrator.");
    }
    const { contractLineId } = await checkRefs(tx, m.orgId, i);
    const s = await billingSettings(tx, m.orgId);
    const owner = await loadOrg(tx, "team_members", e.team_member_id, m.orgId);
    const rates = contractLineId !== e.contract_line_id ? await rateSnapshot(tx, m.orgId, owner, contractLineId, i.workDate) : null;
    if (reason) await setAuditReason(tx, reason);
    await tx.query(
      `UPDATE time_entries SET project_id = $2, room_id = $3, task_id = $4, contract_line_id = $5, work_date = $6, duration_ch = $7, billable_ch = $8,
         description = $9, billable = $10, status = $11, edited_reason = $12, rejection_reason = CASE WHEN $11 = 'draft' THEN '' ELSE rejection_reason END,
         billing_rate_cents = COALESCE($13, billing_rate_cents), cost_rate_cents = COALESCE($14, cost_rate_cents) WHERE id = $1`,
      [
        entryId, i.projectId, i.roomId, i.taskId, contractLineId, i.workDate, i.durationCh, i.billable ? billableHours(i.durationCh, s.incrementCh, s.rounding) : 0,
        i.description, i.billable, status, reason || e.edited_reason, rates?.billingRateCents ?? null, rates?.costRateCents ?? null,
      ],
    );
    return { ok: true };
  });
}

export async function deleteEntry(db: Db, userId: string, entryId: string) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const e = await loadOrg(tx, "time_entries", entryId, m.orgId, { lock: true });
    const me = await myTeamMember(tx, m).catch(() => null);
    if (me?.id !== e.team_member_id) throw forbidden("You can only delete your own time.");
    if (!["draft", "rejected", "running"].includes(e.status)) throw conflict("Submitted time cannot be deleted. Ask an approver to reject it first.");
    await tx.query("DELETE FROM time_entries WHERE id = $1", [entryId]);
    return { ok: true };
  });
}

export async function submitEntries(db: Db, userId: string, input: unknown) {
  const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const me = await myTeamMember(tx, m);
    const rows = await tx.query(
      "UPDATE time_entries SET status = 'submitted' WHERE id = ANY($1) AND team_member_id = $2 AND status IN ('draft','rejected') RETURNING id",
      [ids, me.id],
    );
    if (rows.length) {
      await notify(tx, m.orgId, { kind: "time_submitted", title: `${me.name} submitted ${rows.length} time ${rows.length === 1 ? "entry" : "entries"} for approval`, link: "/time?tab=approvals", urgency: 3 });
    }
    return { submitted: rows.length };
  });
}

export async function decideEntries(db: Db, userId: string, input: unknown) {
  const d = z
    .object({ ids: z.array(z.string().uuid()).min(1).max(500), decision: z.enum(["approved", "rejected"]), reason: z.string().max(500).default("") })
    .parse(input);
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    if (d.decision === "rejected") requireText(d.reason, "Explain why the time is rejected so it can be corrected.");
    const rows = await tx.query(
      `UPDATE time_entries SET status = $3::ow_time_status, approved_by = CASE WHEN $3 = 'approved' THEN $4::uuid END,
         approved_at = CASE WHEN $3 = 'approved' THEN now() END, rejection_reason = CASE WHEN $3 = 'rejected' THEN $5 ELSE '' END
       WHERE id = ANY($1) AND org_id = $2 AND status = 'submitted' RETURNING id, contract_line_id, team_member_id`,
      [d.ids, m.orgId, d.decision, m.userId, d.reason],
    );
    for (const cl of new Set(rows.map((r) => r.contract_line_id as string | null))) await checkBudget(tx, m.orgId, cl);
    if (d.decision === "rejected") {
      for (const tm of new Set(rows.map((r) => r.team_member_id as string))) {
        const [u] = await tx.query("SELECT user_id FROM team_members WHERE id = $1", [tm]);
        if (u?.user_id) await notify(tx, m.orgId, { kind: "time_rejected", userId: u.user_id, title: "Time entries need correction", body: d.reason, link: "/time", urgency: 2 });
      }
    }
    return { updated: rows.length };
  });
}

/* ───────── Expenses ───────── */

const expenseSchema = z.object({
  teamMemberId: z.string().uuid().nullable().optional(),
  projectId: z.string().uuid(),
  roomId: z.string().uuid().nullable().default(null),
  vendorId: z.string().uuid().nullable().default(null),
  purchaseOrderId: z.string().uuid().nullable().default(null),
  category: z.enum(["travel", "mileage", "samples", "printing", "shipping", "supplies", "meals", "software", "subcontractor", "merchandise", "other"]),
  description: z.string().trim().min(1).max(2000),
  amountCents: z.number().int().min(1).max(100_000_000),
  reimbursable: z.boolean().default(false),
  markupPpm: z.number().int().min(0).max(1_000_000).default(0),
  taxClass: z.enum(["reimbursable", "merchandise", "shipping", "taxable_service", "exempt", "professional_service", "fabrication", "installation"]).default("reimbursable"),
  incurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  receiptAttachmentId: z.string().uuid().nullable().default(null),
});

export async function listExpenses(db: Db, userId: string, f: { scope: "mine" | "all"; projectId?: string | null; status?: string | null }) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const where = ["e.org_id = $1"];
    const params: unknown[] = [m.orgId];
    if (f.scope === "mine" || !m.canSeeCosts) {
      const me = await myTeamMember(tx, m).catch(() => null);
      if (!me) return [];
      params.push(me.id);
      where.push(`e.team_member_id = $${params.length}`);
    }
    if (f.projectId) (params.push(f.projectId), where.push(`e.project_id = $${params.length}`));
    if (f.status) (params.push(f.status), where.push(`e.status = $${params.length}`));
    return tx.query(
      `SELECT e.*, p.name AS project_name, v.name AS vendor_name, tm.name AS member_name, a.file_name AS receipt_name,
         EXISTS (SELECT 1 FROM invoice_claims c WHERE c.kind = 'expense' AND c.item_key = e.id::text AND c.active) AS invoiced
       FROM expenses e JOIN projects p ON p.id = e.project_id LEFT JOIN vendors v ON v.id = e.vendor_id
       LEFT JOIN team_members tm ON tm.id = e.team_member_id LEFT JOIN attachments a ON a.id = e.receipt_attachment_id
       WHERE ${where.join(" AND ")} ORDER BY e.incurred_on DESC, e.created_at DESC LIMIT 500`,
      params,
    );
  });
}

export async function createExpense(db: Db, userId: string, input: unknown) {
  const i = expenseSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const owner = await entryOwner(tx, m, i.teamMemberId);
    await checkRefs(tx, m.orgId, { projectId: i.projectId, roomId: i.roomId });
    if (i.vendorId) await loadOrg(tx, "vendors", i.vendorId, m.orgId);
    if (i.purchaseOrderId) await loadOrg(tx, "purchase_orders", i.purchaseOrderId, m.orgId);
    if (i.markupPpm > 0 && !m.canSeeCosts) throw forbidden("Only the owner or financial administrator can set a markup.");
    const s = await billingSettings(tx, m.orgId);
    if (i.amountCents > s.receiptRequiredOverCents && !i.receiptAttachmentId) throw unprocessable("Attach a receipt for expenses over the receipt threshold.");
    if (i.receiptAttachmentId) await loadOrg(tx, "attachments", i.receiptAttachmentId, m.orgId);
    const [row] = await tx.query(
      `INSERT INTO expenses (org_id, project_id, room_id, team_member_id, vendor_id, purchase_order_id, category, description, amount_cents, reimbursable,
         markup_ppm, tax_class, incurred_on, receipt_attachment_id, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'submitted', $15) RETURNING id`,
      [m.orgId, i.projectId, i.roomId, owner.id, i.vendorId, i.purchaseOrderId, i.category, i.description, i.amountCents, i.reimbursable, i.markupPpm, i.taxClass, i.incurredOn, i.receiptAttachmentId, m.userId],
    );
    if (i.receiptAttachmentId) await tx.query("UPDATE attachments SET entity = 'expenses', entity_id = $2 WHERE id = $1", [i.receiptAttachmentId, row!.id]);
    await notify(tx, m.orgId, { kind: "expense_submitted", title: `Expense awaiting approval: ${i.description}`, entity: "expenses", entityId: row!.id, link: "/time?tab=expenses", urgency: 3 });
    return { id: row!.id as string };
  });
}

/** Approving an expense records a cost; it never pays anyone or bills the client by itself. */
export async function decideExpense(db: Db, userId: string, expenseId: string, input: unknown) {
  const d = z.object({ decision: z.enum(["approved", "rejected"]), reason: z.string().max(500).default(""), markupPpm: z.number().int().min(0).max(1_000_000).optional() }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const e = await loadOrg(tx, "expenses", expenseId, m.orgId, { lock: true });
    if (e.status !== "submitted") throw conflict(`This expense is already ${e.status}.`);
    if (d.decision === "rejected") requireText(d.reason, "Explain why the expense is rejected.");
    await setAuditReason(tx, d.reason || d.decision);
    await tx.query(
      "UPDATE expenses SET status = $2, decided_by = $3, rejection_reason = $4, markup_ppm = COALESCE($5, markup_ppm) WHERE id = $1",
      [expenseId, d.decision, m.userId, d.decision === "rejected" ? d.reason : "", d.markupPpm ?? null],
    );
    return { ok: true };
  });
}

/* ───────── Attachments (local storage driver) ───────── */

export const ATTACHMENT_TYPES: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
};
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export interface FileStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

export function localFileStore(dir: string): FileStore {
  return {
    async put(key, bytes) {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const full = path.join(dir, key);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, bytes, { flag: "wx" });
    },
    async get(key) {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      return new Uint8Array(await fs.readFile(path.join(dir, key)));
    },
  };
}

export function memoryFileStore(): FileStore {
  const m = new Map<string, Uint8Array>();
  return { put: async (k, b) => void m.set(k, b), get: async (k) => m.get(k) ?? new Uint8Array() };
}

const uploadSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string(),
  dataBase64: z.string().min(1),
  entity: z.enum(["expenses", "supplier_bills", "furniture_products", "projects", "purchase_orders", "pending"]).default("pending"),
  entityId: z.string().uuid().nullable().default(null),
  /** Uploader confirms the file contains no protected patient information. */
  noPatientInfo: z.literal(true, { errorMap: () => ({ message: "Confirm the file contains no patient-identifiable or medical information." }) }),
});

/** Verifies file type from magic bytes as well as the declared type. */
function sniff(bytes: Uint8Array): string | null {
  const b = (i: number) => bytes[i];
  if (b(0) === 0x25 && b(1) === 0x50 && b(2) === 0x44 && b(3) === 0x46) return "application/pdf";
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return "image/png";
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 && b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50) return "image/webp";
  return null;
}

export async function uploadAttachment(db: Db, store: FileStore, userId: string, input: unknown) {
  const u = uploadSchema.parse(input);
  if (!ATTACHMENT_TYPES[u.mimeType]) throw unprocessable("Upload a PDF, PNG, JPEG or WebP file.");
  const bytes = new Uint8Array(Buffer.from(u.dataBase64, "base64"));
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) throw unprocessable("Files must be under 8 MB.");
  if (sniff(bytes) !== u.mimeType) throw unprocessable("The file's contents do not match its type.");
  const crypto = await import("node:crypto");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    if (u.entityId && u.entity !== "pending") await loadOrg(tx, u.entity, u.entityId, m.orgId);
    const id = crypto.randomUUID();
    const key = `${m.orgId}/${id}${ATTACHMENT_TYPES[u.mimeType]}`;
    await store.put(key, bytes);
    await tx.query(
      `INSERT INTO attachments (id, org_id, entity, entity_id, storage_path, file_name, mime_type, byte_size, sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, m.orgId, u.entity, u.entityId ?? id, key, u.fileName.replace(/[^\w .()-]/g, "_"), u.mimeType, bytes.length, sha, m.userId],
    );
    return { id, fileName: u.fileName, byteSize: bytes.length };
  });
}

/** Uploader, owner and financial administrator may download; staff may download project/furniture files. */
export async function downloadAttachment(db: Db, store: FileStore, userId: string, id: string) {
  const a = await db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const row = await loadOrg(tx, "attachments", id, m.orgId);
    const shared = ["projects", "furniture_products"].includes(row.entity) && m.isStaff;
    if (row.created_by !== m.userId && !m.canSeeCosts && !shared) throw notFound();
    return row;
  });
  return { bytes: await store.get(a.storage_path), mimeType: a.mime_type as string, fileName: a.file_name as string };
}

