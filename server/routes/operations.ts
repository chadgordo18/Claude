/** HTTP routes for Phase 2: tasks, time, expenses, attachments, change orders, invoicing and payments. */
import { requireStaffM } from "../common";
import type { Db } from "../db";
import { HttpError, notFound } from "../errors";
import { FileResponse, type Ctx, type Router } from "../http";
import * as inv from "../invoicing";
import * as work from "../work";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const idParam = (c: Ctx, k = "id") => {
  const v = c.params[k];
  if (!v || !UUID.test(v)) throw notFound();
  return v;
};
export const userOf = (c: Ctx) => {
  if (!c.userId) throw new HttpError(401, "Sign in to continue.");
  return c.userId;
};
const qp = (c: Ctx, k: string) => c.query.get(k) || null;
const uuidQ = (c: Ctx, k: string) => {
  const v = qp(c, k);
  if (v && !UUID.test(v)) throw notFound();
  return v;
};

export function registerOperations(r: Router, db: Db, files: work.FileStore) {
  /* Settings */
  r.get("/api/settings/billing", async (c) =>
    db.system(async (tx) => {
      const m = await requireStaffM(tx, userOf(c));
      const [a] = await tx.query("SELECT agreement_reviewed_by, agreement_reviewed_on FROM pricing_settings WHERE org_id = $1", [m.orgId]);
      return { ...(await work.billingSettings(tx, m.orgId)), agreementReviewedBy: a?.agreement_reviewed_by ?? "", agreementReviewedOn: a?.agreement_reviewed_on ?? null };
    }),
  );
  r.put("/api/settings/billing", async (c) => work.saveBillingSettings(db, userOf(c), await c.body()));

  r.get("/api/work/projects", (c) => work.listWorkProjects(db, userOf(c)));

  /* Scope and tasks */
  r.get("/api/projects/:id/scope", (c) => inv.listScope(db, userOf(c), idParam(c)));
  r.get("/api/projects/:id/tasks", (c) => work.listTasks(db, userOf(c), idParam(c)));
  r.post("/api/projects/:id/tasks", async (c) => work.saveTask(db, userOf(c), idParam(c), null, await c.body()));
  r.put("/api/projects/:pid/tasks/:id", async (c) => work.saveTask(db, userOf(c), idParam(c, "pid"), idParam(c), await c.body()));

  /* Time */
  r.get("/api/time", (c) =>
    work.listTime(db, userOf(c), {
      scope: (["mine", "approvals", "all"].includes(qp(c, "scope") ?? "") ? qp(c, "scope") : "mine") as "mine",
      projectId: uuidQ(c, "projectId"), from: qp(c, "from"), to: qp(c, "to"), status: qp(c, "status"),
    }),
  );
  r.post("/api/time/timer", async (c) => work.startTimer(db, userOf(c), await c.body()));
  r.post("/api/time/:id/pause", (c) => work.pauseTimer(db, userOf(c), idParam(c)));
  r.post("/api/time/:id/resume", (c) => work.resumeTimer(db, userOf(c), idParam(c)));
  r.post("/api/time/:id/stop", async (c) => work.stopTimer(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/time", async (c) => work.createEntry(db, userOf(c), await c.body()));
  r.post("/api/time/timesheet", async (c) => work.saveTimesheet(db, userOf(c), await c.body()));
  r.put("/api/time/:id", async (c) => work.updateEntry(db, userOf(c), idParam(c), await c.body()));
  r.delete("/api/time/:id", (c) => work.deleteEntry(db, userOf(c), idParam(c)));
  r.post("/api/time/submit", async (c) => work.submitEntries(db, userOf(c), await c.body()));
  r.post("/api/time/decide", async (c) => work.decideEntries(db, userOf(c), await c.body()));

  /* Expenses and receipts */
  r.get("/api/expenses", (c) => work.listExpenses(db, userOf(c), { scope: qp(c, "scope") === "all" ? "all" : "mine", projectId: uuidQ(c, "projectId"), status: qp(c, "status") }));
  r.post("/api/expenses", async (c) => work.createExpense(db, userOf(c), await c.body()));
  r.post("/api/expenses/:id/decide", async (c) => work.decideExpense(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/attachments", async (c) => work.uploadAttachment(db, files, userOf(c), await c.body(12 * 1024 * 1024)));
  r.get("/api/attachments/:id", async (c) => {
    const f = await work.downloadAttachment(db, files, userOf(c), idParam(c));
    return new FileResponse(f.bytes, f.mimeType, f.fileName, c.query.get("download") === "1");
  });

  /* Change orders */
  r.get("/api/change-orders", (c) => inv.listChangeOrders(db, userOf(c), uuidQ(c, "projectId")));
  r.post("/api/projects/:id/change-orders", async (c) => inv.createChangeOrder(db, userOf(c), idParam(c), await c.body()));
  r.get("/api/change-orders/:id", (c) => inv.getChangeOrder(db, userOf(c), idParam(c)));
  r.put("/api/change-orders/:id", async (c) => inv.saveChangeOrder(db, userOf(c), idParam(c), await c.body()));
  r.delete("/api/change-orders/:id", (c) => inv.deleteChangeOrder(db, userOf(c), idParam(c)));
  r.post("/api/change-orders/:id/submit", (c) => inv.submitChangeOrder(db, userOf(c), idParam(c)));
  r.post("/api/change-orders/:id/decide", async (c) => inv.decideChangeOrder(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/change-orders/:id/withdraw", (c) => inv.withdrawChangeOrder(db, userOf(c), idParam(c)));

  /* Milestones and invoices */
  r.get("/api/projects/:id/milestones", (c) => inv.listMilestones(db, userOf(c), idParam(c)));
  r.post("/api/milestones/:id/ready", async (c) => inv.markMilestoneReady(db, userOf(c), idParam(c), ((await c.body()) as { ready?: boolean }).ready !== false));
  r.get("/api/projects/:id/billables", (c) => inv.billables(db, userOf(c), idParam(c)));
  r.post("/api/projects/:id/invoices", async (c) => inv.generateInvoice(db, userOf(c), idParam(c), await c.body()));
  r.get("/api/invoices", (c) => inv.listInvoices(db, userOf(c), { projectId: uuidQ(c, "projectId"), clientId: uuidQ(c, "clientId"), status: qp(c, "status") }));
  r.get("/api/invoices/:id", (c) => inv.getInvoice(db, userOf(c), idParam(c)));
  r.put("/api/invoices/:id", async (c) => inv.updateDraftInvoice(db, userOf(c), idParam(c), await c.body()));
  r.delete("/api/invoices/:id", (c) => inv.deleteDraftInvoice(db, userOf(c), idParam(c)));
  r.post("/api/invoices/:id/issue", (c) => inv.issueInvoice(db, userOf(c), idParam(c)));
  r.post("/api/invoices/:id/void", async (c) => inv.voidInvoice(db, userOf(c), idParam(c), await c.body()));

  /* Payments, credits, refunds, receivables */
  r.get("/api/receivables", (c) => inv.receivables(db, userOf(c)));
  r.get("/api/payments", (c) => inv.listPayments(db, userOf(c)));
  r.post("/api/payments", async (c) => inv.recordPayment(db, userOf(c), await c.body()));
  r.post("/api/allocations", async (c) => inv.allocateFunds(db, userOf(c), await c.body()));
  r.post("/api/refunds", async (c) => inv.recordRefund(db, userOf(c), await c.body()));
  r.post("/api/credit-notes", async (c) => inv.issueCreditNote(db, userOf(c), await c.body()));
  r.get("/api/clients/:id/account", (c) => inv.getClientAccount(db, userOf(c), idParam(c)));
}
