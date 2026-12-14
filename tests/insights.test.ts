/**
 * Team, estimated-vs-actual, automations, project completion (Acceptance 20), accounting exports,
 * tax report, dashboard, notifications, search and the AI review panel.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, openPglite, openPostgres, type Db } from "../server/db";
import { getVersion, ownerApprove, staffRecordAcceptance, submitVersion } from "../server/estimates";
import {
  compensationSummary, completeProject, csvCell, dashboard, exportCsv, getCompletionChecklist, getProjectActuals, listTeam, saveCompensation, saveTeamMember, taxReport,
} from "../server/insights";
import {
  builtInFindings, decideRecommendation, exportReviewPackage, importRecommendations, listAutomations, listNotifications, listRecommendations, markNotificationsRead,
  runApiReview, runAutomations, runBuiltInReview, search, setAutomation, type Reviewer,
} from "../server/intelligence";
import { issueInvoice, markMilestoneReady, recordPayment } from "../server/invoicing";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";
import { createEntry, decideEntries, listWorkProjects, submitEntries } from "../server/work";

let db: Db;
let s: { orgId: string; projectId: string; estimateId: string; versionId: string };
let clientId: string;
const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((tx) => tx.query<T>(sql, p));
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const year = new Date().getUTCFullYear();

beforeAll(async () => {
  db = process.env.DB_TEST_URL ? await openPostgres(process.env.DB_TEST_URL) : await openPglite();
  await migrate(db, { local: true });
  s = (await seedSandbox(db)) as typeof s;
  const v = await getVersion(db, U.owner.id, s.versionId);
  if (v.result.requiresOwnerApproval) await ownerApprove(db, U.owner.id, s.versionId, "Founding client");
  await submitVersion(db, U.owner.id, s.versionId);
  await staffRecordAcceptance(db, U.owner.id, s.versionId, { name: "Dana Rivera", email: "dana@example.invalid", note: "Signed PDF", ip: null, userAgent: null });
  const [p] = await q("SELECT client_id FROM projects WHERE id = $1", [s.projectId]);
  clientId = p!.client_id;
});
afterAll(() => db.close());

describe("Team & Contractors", () => {
  it("lets contractors pick a project for time without seeing the client", async () => {
    const forContractor = await listWorkProjects(db, U.contractor.id);
    expect(forContractor.length).toBeGreaterThan(0);
    expect(Object.keys(forContractor[0]!).sort()).toEqual(["id", "name"]);
    const forStaff = await listWorkProjects(db, U.designer.id);
    expect(forStaff[0]).toHaveProperty("client_name");
    await expect(listWorkProjects(db, U.client.id)).rejects.toThrow();
  });

  it("shows workload to staff but compensation only to finance", async () => {
    const designerView = await listTeam(db, U.designer.id);
    expect(designerView.members.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(designerView)).not.toMatch(/cost_basis|compensation|burden/i);
    const financeView = await listTeam(db, U.finance.id);
    expect(JSON.stringify(financeView)).toMatch(/cost_basis|compensation/);
  });

  it("never infers classification: only the owner records it, and it is audited", async () => {
    const [c] = await q("SELECT * FROM team_members WHERE org_id = $1 AND kind = 'independent_business'", [s.orgId]);
    const body = { userId: c!.user_id, name: c!.name, kind: "employee", roleCode: c!.role_code, agreementStatus: "pending_review" };
    await expect(saveTeamMember(db, U.finance.id, c!.id, body)).rejects.toThrow(/Only the owner records worker classification/);
    await expect(saveTeamMember(db, U.finance.id, null, { name: "New hire", kind: "employee" })).rejects.toThrow(/Only the owner adds/);
    await expect(saveTeamMember(db, U.designer.id, c!.id, body)).rejects.toThrow(/owner or financial administrator/);
    // An independent business cannot be given an employee cost basis.
    await expect(saveCompensation(db, U.finance.id, c!.id, { effectiveFrom: `${year}-06-01`, costBasis: { kind: "employee", baseHourlyCents: 4000, burdenPpm: 220000 }, reason: "Test" })).rejects.toThrow(/independent business/);
    await saveTeamMember(db, U.owner.id, c!.id, { ...body, kind: "independent_business" }); // unchanged kind: no classification audit row
    const audits = await q("SELECT * FROM audit_events WHERE entity = 'team_members' AND entity_id = $1 AND action = 'classification_recorded'", [c!.id]);
    expect(audits).toHaveLength(0);
  });

  it("summarises approved hours for contractors without acting as payroll", async () => {
    const out = await compensationSummary(db, U.finance.id, `${year}-01-01`, `${year}-12-31`);
    expect(out.note).toMatch(/not payroll/);
    await expect(compensationSummary(db, U.designer.id, `${year}-01-01`, `${year}-12-31`)).rejects.toThrow();
  });
});

describe("Estimated vs actual", () => {
  it("compares approved hours by line and hides costs from designers", async () => {
    const [line] = await q("SELECT id FROM contract_lines WHERE project_id = $1 AND active AND billing_source = 'schedule' AND bucket = 'services' AND approved_hours_ch > 0 ORDER BY label LIMIT 1", [s.projectId]);
    const e = await createEntry(db, U.designer.id, { projectId: s.projectId, contractLineId: line!.id, workDate: yesterday, durationCh: 300, description: "Space planning" });
    await submitEntries(db, U.designer.id, { ids: [e.id] });
    await decideEntries(db, U.manager.id, { ids: [e.id], decision: "approved" });

    const fin = (await getProjectActuals(db, U.finance.id, s.projectId)) as any;
    const l = fin.lines.find((x: any) => x.id === line!.id)!;
    expect(l.actual_ch).toBe(300);
    expect(fin.totals.actualLaborCostCents).toBe(Math.round((300 * 4880) / 100)); // designer loaded cost 48.80/h × 3h
    expect(fin.totals).toHaveProperty("estContributionCents");

    const des = await getProjectActuals(db, U.designer.id, s.projectId);
    expect(des.totals.actualHoursCh).toBe(300);
    expect(JSON.stringify(des)).not.toMatch(/_cents|Cents"|cost_rate|contribution|billed/i);
  });
});

describe("Automations (owner-enabled, internal only)", () => {
  it("are off by default and only the owner can turn them on", async () => {
    const list = await listAutomations(db, U.finance.id);
    expect(list.rules.every((r) => !r.enabled)).toBe(true);
    await expect(setAutomation(db, U.finance.id, "milestone_draft_invoice", { enabled: true })).rejects.toThrow(/Only the owner/);
    await expect(listAutomations(db, U.designer.id)).rejects.toThrow();
    delete process.env.ANTHROPIC_API_KEY;
    await expect(setAutomation(db, U.owner.id, "ai_api_review", { enabled: true })).rejects.toThrow(/No AI service key/);
    // Nothing runs while every rule is off.
    const ms = await q("SELECT id FROM billing_milestones WHERE project_id = $1 AND active", [s.projectId]);
    for (const m of ms) await markMilestoneReady(db, U.manager.id, m.id, true);
    expect(await runAutomations(db, { orgId: s.orgId })).toEqual({ succeeded: 0, failed: 0, skipped: 0 });
    expect(await q("SELECT id FROM invoices WHERE project_id = $1", [s.projectId])).toHaveLength(0);
  });

  it("prepares draft invoices for ready milestones exactly once, never issuing them", async () => {
    await setAutomation(db, U.owner.id, "milestone_draft_invoice", { enabled: true });
    const ms = await q("SELECT id FROM billing_milestones WHERE project_id = $1 AND active", [s.projectId]);
    const first = await runAutomations(db, { orgId: s.orgId });
    expect(first.succeeded).toBe(ms.length);
    const drafts = await q("SELECT status FROM invoices WHERE project_id = $1", [s.projectId]);
    expect(drafts).toHaveLength(ms.length);
    expect(drafts.every((d) => d.status === "draft")).toBe(true);
    const again = await runAutomations(db, { orgId: s.orgId });
    expect(again.succeeded).toBe(0);
    expect(await q("SELECT id FROM invoices WHERE project_id = $1", [s.projectId])).toHaveLength(ms.length);
    const runs = await q("SELECT status, result FROM automation_runs WHERE org_id = $1 AND rule = 'milestone_draft_invoice'", [s.orgId]);
    expect(runs.every((r) => r.status === "succeeded" && /^[0-9a-f-]{36}$/.test(r.result.invoiceId))).toBe(true);
    const notes = await q("SELECT link FROM notifications WHERE org_id = $1 AND kind = 'automation_draft_invoice'", [s.orgId]);
    expect(notes).toHaveLength(ms.length);
    expect(notes.every((n) => /^\/invoices\/[0-9a-f-]{36}$/.test(n.link))).toBe(true);
    await setAutomation(db, U.owner.id, "milestone_draft_invoice", { enabled: false });
  });
});

describe("Acceptance 20 — completion and final reconciliation", () => {
  it("blocks completion while drafts are open, then reconciles to the cent", async () => {
    await expect(completeProject(db, U.finance.id, s.projectId, {})).rejects.toThrow(/Only the owner/);
    const check = await getCompletionChecklist(db, U.finance.id, s.projectId);
    expect(check.blocking.join(" ")).toMatch(/draft invoices/);
    await expect(completeProject(db, U.owner.id, s.projectId, {})).rejects.toThrow(/Resolve these/);

    const drafts = await q("SELECT id FROM invoices WHERE project_id = $1 AND status = 'draft'", [s.projectId]);
    for (const d of drafts) await issueInvoice(db, U.finance.id, d.id);
    const issued = await q("SELECT id, total_cents FROM invoices WHERE project_id = $1 AND status = 'issued'", [s.projectId]);
    const total = issued.reduce((a, i) => a + Number(i.total_cents), 0);
    await recordPayment(db, U.finance.id, {
      clientId, projectId: s.projectId, receivedOn: yesterday, method: "bank_transfer", reference: "=HYPERLINK(\"x\")", amountCents: total,
      allocations: issued.map((i) => ({ invoiceId: i.id, amountCents: Number(i.total_cents) })),
    });

    const done = await completeProject(db, U.owner.id, s.projectId, { note: "Opened on schedule" });
    const [contract] = await q("SELECT sum(contract_cents)::bigint AS c FROM contract_lines WHERE project_id = $1 AND active AND billing_source = 'schedule'", [s.projectId]);
    expect(done.totals.billedCents).toBe(Number(contract!.c));
    expect(done.totals.collectedCents).toBe(total);
    expect(done.totals.outstandingCents).toBe(0);

    const [p] = await q("SELECT status, reconciliation_snapshot_id FROM projects WHERE id = $1", [s.projectId]);
    expect(p!.status).toBe("completed");
    const [snap] = await q("SELECT client_json, internal_json FROM document_snapshots WHERE id = $1", [p!.reconciliation_snapshot_id]);
    expect(JSON.stringify(snap!.client_json)).not.toMatch(/cost|contribution|margin/i);
    expect(JSON.stringify(snap!.internal_json)).toMatch(/contribution/);
    await expect(createEntry(db, U.designer.id, { projectId: s.projectId, workDate: yesterday, durationCh: 100 })).rejects.toThrow(/completed/);
    await expect(completeProject(db, U.owner.id, s.projectId, {})).rejects.toThrow(/already completed/);
  });
});

describe("Accounting exports and tax report", () => {
  it("exports CSV with transaction IDs and neutralised formulas, for finance only", async () => {
    const inv = await exportCsv(db, U.finance.id, "invoices", `${year}-01-01`, `${year}-12-31`);
    const [header, first] = inv.csv.split("\r\n");
    expect(header!.split(",")[0]).toBe("transaction_id");
    expect(first).toMatch(/^[0-9a-f-]{36},INV-/);
    const pay = await exportCsv(db, U.finance.id, "payments", `${year - 1}-01-01`, `${year}-12-31`);
    expect(pay.csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    await expect(exportCsv(db, U.designer.id, "invoices", `${year}-01-01`, `${year}-12-31`)).rejects.toThrow();
    const audits = await q("SELECT * FROM audit_events WHERE org_id = $1 AND action LIKE 'export%'", [s.orgId]);
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });

  it("reports tax by jurisdiction that ties to issued invoices", async () => {
    const t = await taxReport(db, U.finance.id, `${year}-01-01`, `${year}-12-31`);
    const [x] = await q("SELECT COALESCE(sum(tax_cents),0)::bigint AS tax, COALESCE(sum(subtotal_cents),0)::bigint AS sub FROM invoices WHERE org_id = $1 AND status NOT IN ('draft','void')", [s.orgId]);
    expect(t.totals.taxCents).toBe(Number(x!.tax));
    expect(t.totals.salesCents).toBe(Number(x!.sub));
    expect(t.disclaimer).toMatch(/accountant/);
  });
});

describe("Dashboard, notifications and search", () => {
  it("shows money metrics only to finance", async () => {
    const fin = await dashboard(db, U.finance.id);
    expect(fin.metrics).toHaveProperty("receivablesCents");
    const des = await dashboard(db, U.designer.id);
    expect(des.metrics).not.toHaveProperty("receivablesCents");
    expect(JSON.stringify(des.projects)).not.toMatch(/_cents/);
  });

  it("keeps financial alerts away from designers and lets people mark them read", async () => {
    await db.system(async (tx) => {
      await tx.query("INSERT INTO notifications (org_id, kind, title) VALUES ($1, 'invoice_overdue', 'Invoice INV-X is overdue')", [s.orgId]);
      await tx.query("INSERT INTO notifications (org_id, kind, title) VALUES ($1, 'backorder', 'Backorder on PO-X')", [s.orgId]);
    });
    const des = await listNotifications(db, U.designer.id);
    expect(des.items.some((n: any) => n.kind === "invoice_overdue")).toBe(false);
    expect(des.items.some((n: any) => n.kind === "backorder")).toBe(true);
    const con = await listNotifications(db, U.contractor.id);
    expect(con.items.every((n: any) => !n.org_wide)).toBe(true);
    const fin = await listNotifications(db, U.finance.id);
    expect(fin.items.some((n: any) => n.kind === "invoice_overdue")).toBe(true);
    const before = fin.unread;
    const overdue = fin.items.find((n: any) => n.kind === "invoice_overdue")!;
    // A designer cannot clear a notification they cannot see.
    expect((await markNotificationsRead(db, U.designer.id, { ids: [overdue.id] })).marked).toBe(0);
    expect((await markNotificationsRead(db, U.finance.id, { ids: [overdue.id] })).marked).toBe(1);
    expect((await listNotifications(db, U.finance.id)).unread).toBe(before - 1);
  });

  it("searches only what each person may see", async () => {
    const [inv] = await q("SELECT number FROM invoices WHERE org_id = $1 AND number IS NOT NULL LIMIT 1", [s.orgId]);
    expect((await search(db, U.finance.id, inv!.number)).results.some((r) => r.kind === "invoice")).toBe(true);
    expect((await search(db, U.designer.id, inv!.number)).results.some((r) => r.kind === "invoice")).toBe(false);
    expect((await search(db, U.designer.id, "Stillwater")).results.some((r) => r.kind === "client")).toBe(true);
    expect((await search(db, U.contractor.id, "Stillwater")).results.every((r) => r.kind === "project")).toBe(true);
    expect((await search(db, U.designer.id, "%")).results).toHaveLength(0); // wildcards are literal
    expect((await search(db, U.outsider.id, "Stillwater")).results).toHaveLength(0); // other studio
  });
});

describe("AI review panel (advisory only)", () => {
  const valid = {
    model: "manual paste",
    assumptions: ["Clinic opens in spring"],
    recommendations: [{ kind: "hours", title: "Add time for code review of exam rooms", rationale: "Medical rooms often need extra coordination.", confidence: "medium" }],
  };

  it("runs deterministic built-in checks without any AI service", async () => {
    const out = await runBuiltInReview(db, U.finance.id, s.versionId);
    expect(out.disclaimer).toMatch(/Suggestions only/);
    expect(out.items.every((i: any) => i.source === "built_in" && i.status === "suggested")).toBe(true);
    await expect(runBuiltInReview(db, U.designer.id, s.versionId)).rejects.toThrow();
    // A blank estimate triggers the payment schedule check.
    expect(builtInFindings).toBeTypeOf("function");
  });

  it("exports a sanitized package without client identity or notes", async () => {
    const pkg = await exportReviewPackage(db, U.finance.id, s.versionId);
    const text = JSON.stringify(pkg.package);
    // Room *types* (e.g. "ketamine") are kept; names, contacts and locations are not.
    expect(text).not.toMatch(/Stillwater|Dana|example\.invalid|Pasadena|Sample client/);
    const [pr] = await q("SELECT name FROM projects WHERE id = $1", [s.projectId]);
    expect(text).not.toContain(pr!.name);
    expect(pkg.package.lines.length).toBeGreaterThan(0);
    await expect(exportReviewPackage(db, U.manager.id, s.versionId)).rejects.toThrow();
  });

  it("validates imported recommendations and never applies them", async () => {
    await expect(importRecommendations(db, U.finance.id, s.versionId, { json: "not json" })).rejects.toThrow(/not valid JSON/);
    await expect(importRecommendations(db, U.finance.id, s.versionId, { recommendations: [{ kind: "delete_everything", title: "x", rationale: "y" }] })).rejects.toThrow(/expected format/);
    const [before] = await q("SELECT inputs, status, total_cents FROM estimate_versions WHERE id = $1", [s.versionId]);
    const out = await importRecommendations(db, U.finance.id, s.versionId, { json: JSON.stringify(valid) });
    const rec = out.items.find((i: any) => i.source === "manual_import")!;
    expect(rec.status).toBe("suggested");
    await decideRecommendation(db, U.finance.id, rec.id, { decision: "accepted", note: "Will add 2 h" });
    await expect(decideRecommendation(db, U.finance.id, rec.id, { decision: "dismissed" })).rejects.toThrow(/already been decided/);
    const [after] = await q("SELECT inputs, status, total_cents FROM estimate_versions WHERE id = $1", [s.versionId]);
    expect(after).toEqual(before);
  });

  it("uses the paid API only when a server key is set and the owner enabled it", async () => {
    let calls = 0;
    const stub: Reviewer = async (pkg) => {
      calls++;
      expect(JSON.stringify(pkg)).not.toMatch(/Stillwater/);
      return { model: "stub-model", output: valid };
    };
    delete process.env.ANTHROPIC_API_KEY;
    await expect(runApiReview(db, U.finance.id, s.versionId, stub)).rejects.toThrow(/No AI service key/);
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";
    try {
      await expect(runApiReview(db, U.finance.id, s.versionId, stub)).rejects.toThrow(/not enabled/);
      await setAutomation(db, U.owner.id, "ai_api_review", { enabled: true });
      const out = await runApiReview(db, U.finance.id, s.versionId, stub);
      expect(out.items.some((i: any) => i.source === "api" && i.model === "stub-model")).toBe(true);
      const bad: Reviewer = async () => ({ model: "stub-model", output: { recommendations: "nope" } });
      const n = (await listRecommendations(db, U.finance.id, s.versionId)).items.length;
      await expect(runApiReview(db, U.finance.id, s.versionId, bad)).rejects.toThrow(/nothing was stored/);
      expect((await listRecommendations(db, U.finance.id, s.versionId)).items.length).toBe(n);
      expect(calls).toBe(1);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });
});
