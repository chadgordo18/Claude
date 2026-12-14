/**
 * Phase 2 end-to-end: accepted proposal → milestones, tasks, time, change orders, invoices, payments, credits.
 * Runs on embedded Postgres (PGlite) by default; set DB_TEST_URL to an EMPTY database to run on a real server.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, openPglite, openPostgres, type Db } from "../server/db";
import { getVersion, ownerApprove, reviseEstimate, staffRecordAcceptance, submitVersion } from "../server/estimates";
import {
  allocateFunds,
  billables,
  createChangeOrder,
  decideChangeOrder,
  generateInvoice,
  getClientAccount,
  getInvoice,
  issueCreditNote,
  issueInvoice,
  listScope,
  markMilestoneReady,
  receivables,
  recordPayment,
  recordRefund,
  saveChangeOrder,
  submitChangeOrder,
  sweepOverdue,
  updateDraftInvoice,
  voidInvoice,
} from "../server/invoicing";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";
import { createEntry, createExpense, decideExpense, decideEntries, listTasks, listTime, pauseTimer, resumeTimer, startTimer, stopTimer, submitEntries } from "../server/work";

let db: Db;
let s: { orgId: string; projectId: string; estimateId: string; versionId: string };
let clientId: string;
let taxProfileId: string;
const key = () => `test-${Math.random().toString(36).slice(2)}-${Date.now()}`;

beforeAll(async () => {
  db = process.env.DB_TEST_URL ? await openPostgres(process.env.DB_TEST_URL) : await openPglite();
  await migrate(db, { local: true });
  s = (await seedSandbox(db)) as typeof s;
  const v = await getVersion(db, U.owner.id, s.versionId);
  if (v.result.requiresOwnerApproval) await ownerApprove(db, U.owner.id, s.versionId, "Founding client");
  await submitVersion(db, U.owner.id, s.versionId);
  await staffRecordAcceptance(db, U.owner.id, s.versionId, { name: "Dana Rivera", email: "dana@example.invalid", note: "Signed PDF", ip: null, userAgent: null });
  const [p] = await db.system((tx) => tx.query("SELECT client_id FROM projects WHERE id = $1", [s.projectId]));
  clientId = p!.client_id;
  const [t] = await db.system((tx) =>
    tx.query("INSERT INTO tax_profiles (org_id, name, jurisdiction, rate_ppm, taxable_classes, source) VALUES ($1, 'Test 9.25%', 'Test County, CA', 92500, '{merchandise,fabrication}', 'test') RETURNING id", [s.orgId]),
  );
  taxProfileId = t!.id;
});
afterAll(() => db.close());

const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((tx) => tx.query<T>(sql, p));

describe("Acceptance → billing set-up", () => {
  it("turns the accepted payment schedule into milestones that reconcile to schedule-billed scope", async () => {
    const ms = await q("SELECT basis, amount_cents, is_final FROM billing_milestones WHERE project_id = $1 AND active ORDER BY sort", [s.projectId]);
    expect(ms.length).toBeGreaterThan(1);
    for (const basis of ["services", "goods"]) {
      const lines = await q("SELECT COALESCE(sum(contract_cents),0)::bigint AS c FROM contract_lines WHERE project_id = $1 AND active AND billing_source = 'schedule' AND bucket = $2", [s.projectId, basis]);
      const sched = ms.filter((m) => m.basis === basis);
      if (!sched.length) continue;
      expect(sched.reduce((a, m) => a + Number(m.amount_cents), 0)).toBe(Number(lines[0]!.c));
      expect(sched.filter((m) => m.is_final)).toHaveLength(1);
    }
  });

  it("classifies every contract line's billing source and creates suggested tasks for service lines", async () => {
    const lines = await q("SELECT billing_source, bucket, method FROM contract_lines WHERE project_id = $1", [s.projectId]);
    expect(lines.some((l) => l.billing_source === "expense" && l.bucket === "pass_through")).toBe(true);
    const tasks = await listTasks(db, U.designer.id, s.projectId);
    expect(tasks.length).toBeGreaterThan(3);
    expect(tasks.every((t) => t.estimated_ch > 0)).toBe(true);
  });

  it("hides contract amounts from non-finance scope views", async () => {
    const scope = await listScope(db, U.contractor.id, s.projectId);
    expect(scope.length).toBeGreaterThan(0);
    expect(scope.every((l) => !("contract_cents" in l) && !("client_rate_cents" in l))).toBe(true);
  });
});

describe("Acceptance 12 — time tracking", () => {
  let entryId: string;
  it("runs a server-side timer that survives pause and resume, and refuses a second timer", async () => {
    const tasks = await listTasks(db, U.designer.id, s.projectId);
    const r = await startTimer(db, U.designer.id, { projectId: s.projectId, taskId: tasks[0]!.id, description: "Concept boards" });
    entryId = r.id;
    await expect(startTimer(db, U.designer.id, { projectId: s.projectId })).rejects.toThrow(/already have a timer running/);
    // Simulate 50 minutes of work, a pause, then 20 more minutes.
    await q("UPDATE time_entries SET started_at = now() - interval '2 hours', segment_started_at = now() - interval '50 minutes' WHERE id = $1", [entryId]);
    await pauseTimer(db, U.designer.id, entryId);
    await resumeTimer(db, U.designer.id, entryId);
    await q("UPDATE time_entries SET segment_started_at = now() - interval '20 minutes' WHERE id = $1", [entryId]);
    const stopped = await stopTimer(db, U.designer.id, entryId);
    // 70 minutes = 1.17 h exact; billed in quarter hours (nearest) = 1.25 h. Compensation hours are never rounded.
    expect(stopped.durationCh).toBe(117);
    expect(stopped.billableCh).toBe(125);
  });

  it("snapshots billing and cost rates, and shows cost rates only to finance", async () => {
    const mine = await listTime(db, U.designer.id, { scope: "mine" });
    const e = mine.entries.find((x) => x.id === entryId)!;
    expect(e.billing_rate_cents).toBeGreaterThan(0);
    expect("cost_rate_cents" in e).toBe(false);
    const all = await listTime(db, U.finance.id, { scope: "all" });
    expect(all.entries.find((x) => x.id === entryId)!.cost_rate_cents).toBe(4880); // 40.00 + 22% burden
  });

  it("requires approval by an authorized person; contractors and designers cannot approve", async () => {
    await submitEntries(db, U.designer.id, { ids: [entryId] });
    await expect(decideEntries(db, U.designer.id, { ids: [entryId], decision: "approved" })).rejects.toThrow(/Only the owner/);
    await expect(decideEntries(db, U.contractor.id, { ids: [entryId], decision: "approved" })).rejects.toThrow(/Only the owner/);
    await expect(decideEntries(db, U.manager.id, { ids: [entryId], decision: "rejected" })).rejects.toThrow(/Explain why/);
    expect((await decideEntries(db, U.manager.id, { ids: [entryId], decision: "approved" })).updated).toBe(1);
  });

  it("a user without a team profile cannot log time", async () => {
    await expect(startTimer(db, U.client.id, { projectId: s.projectId })).rejects.toThrow();
  });
});

describe("Acceptance 13–14 — change orders, capped hourly, budget warnings", () => {
  let coId: string;
  let cappedLineId: string;

  it("drafts, issues and records acceptance of a change order, updating the contract", async () => {
    const before = await q("SELECT COALESCE(sum(contract_cents),0)::bigint AS c FROM contract_lines WHERE project_id = $1 AND active", [s.projectId]);
    const co = await createChangeOrder(db, U.designer.id, s.projectId, { title: "Additional consult room support", category: "new_requirements", reason: "Client added a second consult room." });
    coId = co.id;
    expect(co.number).toMatch(/^CO-\d{4}-\d{4}$/);
    const sum = await saveChangeOrder(db, U.designer.id, coId, {
      title: "Additional consult room support", category: "new_requirements", reason: "Client added a second consult room.",
      lines: [
        { label: "Technical detailing (capped)", bucket: "services", method: "capped_hourly", roleCode: "technical", hoursCh: 1000, capHoursCh: 1000, rateCents: 15000, taxClass: "professional_service" },
        { label: "Remove sample mood board round", bucket: "services", method: "fixed_fee", amountCents: -20000, taxClass: "professional_service" },
      ],
    });
    expect(sum.modificationCents).toBe(150000 - 20000);
    expect(sum.revisedContractCents).toBe(Number(before[0]!.c) + 130000);
    await expect(submitChangeOrder(db, U.designer.id, coId)).rejects.toThrow(/Only the owner/);
    await submitChangeOrder(db, U.manager.id, coId);
    await expect(saveChangeOrder(db, U.manager.id, coId, { title: "x", category: "other", reason: "x", lines: [] })).rejects.toThrow(/can no longer be edited/);
    await expect(q("UPDATE change_order_lines SET amount_cents = 1 WHERE change_order_id = $1", [coId])).rejects.toThrow(/immutable/);
    await decideChangeOrder(db, U.manager.id, coId, { decision: "accepted", name: "Dana Rivera", note: "Signed CO" });
    const lines = await q("SELECT id, billing_source, cap_hours_ch, contract_cents FROM contract_lines WHERE change_order_id = $1 ORDER BY contract_cents DESC", [coId]);
    expect(lines.map((l) => l.billing_source)).toEqual(["time", "schedule"]);
    cappedLineId = lines[0]!.id;
    await expect(q("UPDATE change_orders SET reason = 'x' WHERE id = $1", [coId])).rejects.toThrow(/immutable/);
  });

  it("warns at budget thresholds once each and bills only up to the cap", async () => {
    // 12 hours of approved time against a 10-hour cap.
    const a = await createEntry(db, U.designer.id, { projectId: s.projectId, contractLineId: cappedLineId, workDate: "2026-12-01", durationCh: 600, description: "Detailing A" });
    const b = await createEntry(db, U.designer.id, { projectId: s.projectId, contractLineId: cappedLineId, workDate: "2026-12-02", durationCh: 600, description: "Detailing B" });
    const n = await q("SELECT title FROM notifications WHERE entity_id = $1 ORDER BY created_at", [cappedLineId]);
    expect(n.map((x) => x.title).join("|")).toMatch(/100%/);
    await submitEntries(db, U.designer.id, { ids: [a.id, b.id] });
    await decideEntries(db, U.finance.id, { ids: [a.id, b.id], decision: "approved" });
    const again = await q("SELECT count(*)::int AS n FROM notifications WHERE entity_id = $1 AND dedupe_key LIKE 'budget:%:1000000'", [cappedLineId]);
    expect(again[0]!.n).toBe(1);

    const preview = await billables(db, U.finance.id, s.projectId);
    const t = preview.time.find((x) => x.contractLineId === cappedLineId)!;
    expect(t.quantityCh).toBe(1000);
    expect(t.amountCents).toBe(150000);
    expect(preview.overCap.find((x) => x.contractLineId === cappedLineId)!.overCapCh).toBe(200);
  });

  it("designers cannot see billable amounts or invoices", async () => {
    await expect(billables(db, U.designer.id, s.projectId)).rejects.toThrow(/Only the owner or financial administrator/);
  });

  it("Acceptance 18 — generating an invoice is idempotent and never bills an item twice", async () => {
    const k = key();
    const r1 = await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: k, timeContractLineIds: [cappedLineId] });
    const r2 = await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: k, timeContractLineIds: [cappedLineId] });
    expect(r2.invoiceId).toBe(r1.invoiceId);
    expect(r2.existing).toBe(true);
    await expect(generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), timeContractLineIds: [cappedLineId] })).rejects.toThrow(/Choose at least one billable item/);
    const inv = await getInvoice(db, U.finance.id, r1.invoiceId);
    expect(inv.kind).toBe("hourly");
    expect(inv.total_cents).toBe(150000);
    // Time on a draft invoice is frozen.
    const [te] = await q("SELECT time_entry_id FROM invoice_time_entries ite JOIN invoice_lines il ON il.id = ite.invoice_line_id WHERE il.invoice_id = $1 LIMIT 1", [r1.invoiceId]);
    await expect(q("UPDATE time_entries SET billable_ch = 1 WHERE id = $1", [te!.time_entry_id])).rejects.toThrow(/on an invoice/);
  });
});

describe("Acceptance 4 / 5 / 7 — milestone invoices, tax, payments, deposits, credits", () => {
  let invoiceId: string;
  let invoiceNumber: string;

  it("refuses to invoice a milestone before its trigger is marked met", async () => {
    const [ms] = await q("SELECT id FROM billing_milestones WHERE project_id = $1 AND active ORDER BY sort LIMIT 1", [s.projectId]);
    await expect(generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), milestoneIds: [ms!.id] })).rejects.toThrow(/Mark it ready/);
    await expect(markMilestoneReady(db, U.designer.id, ms!.id, true)).rejects.toThrow(/Only the owner/);
    await markMilestoneReady(db, U.manager.id, ms!.id, true);
    const r = await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), milestoneIds: [ms!.id], taxProfileId });
    invoiceId = r.invoiceId;
    const inv = await getInvoice(db, U.finance.id, invoiceId);
    const [m] = await q("SELECT amount_cents FROM billing_milestones WHERE id = $1", [ms!.id]);
    expect(inv.subtotal_cents).toBe(Number(m!.amount_cents));
    expect(inv.lines.every((l: { contract_line_id: string | null }) => l.contract_line_id)).toBe(true);
    // The same milestone cannot be claimed by a second invoice.
    await expect(generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), milestoneIds: [ms!.id] })).rejects.toThrow(/invoiced/);
  });

  it("issues with a document number and immutable snapshot", async () => {
    const r = await issueInvoice(db, U.finance.id, invoiceId);
    invoiceNumber = r.number;
    expect(r.number).toMatch(/^INV-\d{4}-0001$/);
    await expect(q("UPDATE invoices SET total_cents = 1 WHERE id = $1", [invoiceId])).rejects.toThrow(/immutable/);
    await expect(q("UPDATE invoice_lines SET amount_cents = 1 WHERE invoice_id = $1", [invoiceId])).rejects.toThrow(/immutable/);
    await expect(updateDraftInvoice(db, U.finance.id, invoiceId, { notes: "x" })).rejects.toThrow(/issued and cannot be edited/);
    await expect(q("UPDATE invoice_claims SET active = false WHERE invoice_id = $1", [invoiceId])).rejects.toThrow(/stay claimed/);
  });

  it("final milestones bill each line's remaining balance so the schedule reconciles to the cent", async () => {
    const ms = await q("SELECT id FROM billing_milestones WHERE project_id = $1 AND active AND status = 'pending' ORDER BY sort", [s.projectId]);
    for (const m of ms) await markMilestoneReady(db, U.owner.id, m.id, true);
    const r = await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), milestoneIds: ms.map((m) => m.id), taxProfileId });
    const inv = await getInvoice(db, U.finance.id, r.invoiceId);
    expect(inv.kind).toBe("final");
    const billed = await q(
      `SELECT cl.id, cl.contract_cents, COALESCE(sum(il.amount_cents), 0) AS billed FROM contract_lines cl
       LEFT JOIN invoice_lines il ON il.contract_line_id = cl.id AND il.source_kind = 'milestone'
       WHERE cl.estimate_version_id = $1 AND cl.billing_source = 'schedule' GROUP BY cl.id, cl.contract_cents`,
      [s.versionId],
    );
    for (const b of billed) expect(Number(b.billed)).toBe(Number(b.contract_cents));
    // Merchandise is taxed at 9.25% on the taxable base; services are not.
    const goods = inv.lines.filter((l: { tax_class: string }) => l.tax_class === "merchandise");
    expect(goods.length).toBeGreaterThan(0);
    const base = goods.reduce((a: number, l: { amount_cents: number }) => a + l.amount_cents, 0);
    expect(inv.tax_cents).toBe(Math.round((base * 92500) / 1_000_000));
    expect(inv.lines.filter((l: { tax_class: string }) => l.tax_class === "professional_service").every((l: { tax_cents: number }) => l.tax_cents === 0)).toBe(true);
    await issueInvoice(db, U.finance.id, r.invoiceId);
  });

  it("holds a deposit as unapplied funds and applies it once, never double-counting", async () => {
    const dep = await recordPayment(db, U.finance.id, { clientId, projectId: s.projectId, receivedOn: "2026-12-01", method: "bank_transfer", reference: "WIRE-001", amountCents: 100000, isDeposit: true });
    let acct = await getClientAccount(db, U.finance.id, clientId);
    expect(acct.unappliedCents).toBe(100000);
    const before = acct.openBalanceCents;
    await allocateFunds(db, U.finance.id, { paymentId: dep.paymentId, invoiceId, amountCents: 60000 });
    await expect(allocateFunds(db, U.finance.id, { paymentId: dep.paymentId, invoiceId, amountCents: 50000 })).rejects.toThrow(/unapplied funds/);
    acct = await getClientAccount(db, U.finance.id, clientId);
    expect(acct.unappliedCents).toBe(40000);
    expect(acct.openBalanceCents).toBe(before - 60000);
    expect(acct.invoices.find((i) => i.id === invoiceId)!.status).toBe("partially_paid");
  });

  it("refuses card numbers, duplicate payments, over-allocation and voiding a paid invoice", async () => {
    await expect(recordPayment(db, U.finance.id, { clientId, receivedOn: "2026-12-01", method: "card_via_provider", reference: "4111 1111 1111 1111", amountCents: 100 })).rejects.toThrow(/Never enter card numbers/);
    await recordPayment(db, U.finance.id, { clientId, receivedOn: "2026-12-02", method: "check", reference: "CHK-77", amountCents: 500 });
    await expect(recordPayment(db, U.finance.id, { clientId, receivedOn: "2026-12-02", method: "check", reference: "CHK-77", amountCents: 500 })).rejects.toThrow(/already recorded/);
    const inv = await getInvoice(db, U.finance.id, invoiceId);
    await expect(recordPayment(db, U.finance.id, { clientId, receivedOn: "2026-12-02", method: "check", reference: "BIG", amountCents: inv.balance_cents + 1, allocations: [{ invoiceId, amountCents: inv.balance_cents + 1 }] })).rejects.toThrow(/exceeds the invoice balance/);
    await expect(voidInvoice(db, U.finance.id, invoiceId, { reason: "Wrong amount" })).rejects.toThrow(/credit note instead/);
    await expect(recordPayment(db, U.designer.id, { clientId, receivedOn: "2026-12-02", method: "check", reference: "D", amountCents: 1 })).rejects.toThrow(/Only the owner/);
  });

  it("issues a credit note, applies it, and refunds only unapplied funds", async () => {
    const inv = await getInvoice(db, U.finance.id, invoiceId);
    const cn = await issueCreditNote(db, U.finance.id, { clientId, projectId: s.projectId, invoiceId, reason: "Courtesy credit", amountCents: 10000, bucket: "services", taxClass: "professional_service", applyToInvoice: true });
    expect(cn.number).toMatch(/^CN-\d{4}-0001$/);
    const after = await getInvoice(db, U.finance.id, invoiceId);
    expect(after.paid_cents).toBe(inv.paid_cents + 10000);
    const [dep] = await q("SELECT id FROM payments WHERE reference = 'WIRE-001'");
    await expect(recordRefund(db, U.finance.id, { paymentId: dep!.id, amountCents: 40001, refundedOn: "2026-12-03", method: "bank_transfer", note: "Return of deposit" })).rejects.toThrow(/unapplied funds/);
    await recordRefund(db, U.finance.id, { paymentId: dep!.id, amountCents: 40000, refundedOn: "2026-12-03", method: "bank_transfer", note: "Return of unused deposit" });
    const acct = await getClientAccount(db, U.finance.id, clientId);
    expect(acct.payments.find((p) => p.id === dep!.id)!.unapplied_cents).toBe(0);
  });

  it("voiding an unpaid invoice releases its time for re-billing", async () => {
    const [hourly] = await q("SELECT id FROM invoices WHERE project_id = $1 AND kind = 'hourly'", [s.projectId]);
    await issueInvoice(db, U.finance.id, hourly!.id);
    await voidInvoice(db, U.finance.id, hourly!.id, { reason: "Re-issue with corrected period" });
    const preview = await billables(db, U.finance.id, s.projectId);
    expect(preview.time.some((t) => t.quantityCh === 1000)).toBe(true);
  });

  it("bills approved reimbursable expenses once, marks past-due invoices overdue and reports aging", async () => {
    const e = await createExpense(db, U.designer.id, { projectId: s.projectId, category: "mileage", description: "Site visit mileage", amountCents: 4200, reimbursable: true, incurredOn: "2026-12-01" });
    await expect(generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), expenseIds: [e.id] })).rejects.toThrow(/not approved/);
    await decideExpense(db, U.finance.id, e.id, { decision: "approved" });
    const r = await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), expenseIds: [e.id] });
    await expect(generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: key(), expenseIds: [e.id] })).rejects.toThrow(/already invoiced/);
    await issueInvoice(db, U.finance.id, r.invoiceId);
    // Test-only: back-date the due date (the guard forbids this in normal operation).
    await db.system(async (tx) => {
      await tx.query("ALTER TABLE invoices DISABLE TRIGGER invoices_guard");
      await tx.query("UPDATE invoices SET due_date = current_date - 10 WHERE id = $1", [r.invoiceId]);
      await tx.query("ALTER TABLE invoices ENABLE TRIGGER invoices_guard");
    });
    expect(await db.system((tx) => sweepOverdue(tx, s.orgId))).toBe(1);
    expect(await db.system((tx) => sweepOverdue(tx, s.orgId))).toBe(0);
    const rec = await receivables(db, U.finance.id);
    expect(rec.items.find((x) => x.id === r.invoiceId)!.aging).toBe("1-30");
    expect(rec.buckets["1-30"]).toBe(4200);
    const n = await q("SELECT count(*)::int AS n FROM notifications WHERE dedupe_key = $1", [`overdue:${r.invoiceId}`]);
    expect(n[0]!.n).toBe(1);
    expect(invoiceNumber).toBeTruthy();
  });

  it("refuses to accept a revised proposal once billing has started", async () => {
    const rev = await reviseEstimate(db, U.owner.id, s.estimateId);
    const v = await getVersion(db, U.owner.id, rev.versionId);
    if (v.result.requiresOwnerApproval) await ownerApprove(db, U.owner.id, rev.versionId, "ok");
    await submitVersion(db, U.owner.id, rev.versionId);
    await expect(staffRecordAcceptance(db, U.owner.id, rev.versionId, { name: "Dana", email: "", note: "", ip: null, userAgent: null })).rejects.toThrow(/change order instead/);
  });
});
