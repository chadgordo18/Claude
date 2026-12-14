/**
 * Operational PDFs: each renders, carries the right content, and client/vendor documents never contain
 * internal costs, markup or client prices that do not belong to that reader.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, openPglite, openPostgres, type Db } from "../server/db";
import * as docs from "../server/documents";
import { getVersion, ownerApprove, staffRecordAcceptance, submitVersion } from "../server/estimates";
import { completeProject } from "../server/insights";
import { createChangeOrder, generateInvoice, getClientAccount, issueInvoice, markMilestoneReady, recordPayment, saveChangeOrder, submitChangeOrder } from "../server/invoicing";
import { createPurchaseOrder, ownerApproveProducts, recordClientDecision, saveFabrication, saveProduct, saveVendor, setFabricationStatus } from "../server/procurement";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";

let hasPdftotext = true;
try { execFileSync("pdftotext", ["-v"], { stdio: "ignore" }); } catch { hasPdftotext = false; }
const text = (bytes: Uint8Array) => {
  expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
  if (!hasPdftotext) return "";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owdoc-"));
  const f = path.join(dir, "d.pdf");
  fs.writeFileSync(f, bytes);
  const out = execFileSync("pdftotext", ["-layout", f, "-"]).toString();
  fs.rmSync(dir, { recursive: true, force: true });
  return out.replace(/\s+/g, " ");
};

let db: Db;
let s: { orgId: string; projectId: string; versionId: string };
let clientId: string;
let invoiceId: string;
let paymentId: string;
let productId: string;
let poId: string;
let fabId: string;
let coId: string;
const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((tx) => tx.query<T>(sql, p));
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  db = process.env.DB_TEST_URL ? await openPostgres(process.env.DB_TEST_URL) : await openPglite();
  await migrate(db, { local: true });
  s = (await seedSandbox(db)) as typeof s;
  const v = await getVersion(db, U.owner.id, s.versionId);
  if (v.result.requiresOwnerApproval) await ownerApprove(db, U.owner.id, s.versionId, "Founding client");
  await submitVersion(db, U.owner.id, s.versionId);
  await staffRecordAcceptance(db, U.owner.id, s.versionId, { name: "Dana Rivera", email: "dana@example.invalid", note: "Signed PDF", ip: null, userAgent: null });
  clientId = (await q("SELECT client_id FROM projects WHERE id = $1", [s.projectId]))[0]!.client_id;

  const [ms] = await q("SELECT id FROM billing_milestones WHERE project_id = $1 AND active ORDER BY sort LIMIT 1", [s.projectId]);
  await markMilestoneReady(db, U.manager.id, ms!.id, true);
  invoiceId = (await generateInvoice(db, U.finance.id, s.projectId, { idempotencyKey: "doc-test-inv-1", milestoneIds: [ms!.id] })).invoiceId;
  await issueInvoice(db, U.finance.id, invoiceId);
  const [inv] = await q("SELECT total_cents FROM invoices WHERE id = $1", [invoiceId]);
  paymentId = (await recordPayment(db, U.finance.id, { clientId, projectId: s.projectId, receivedOn: yesterday, method: "bank_transfer", reference: "WIRE-77", amountCents: Number(inv!.total_cents) + 500_00, allocations: [{ invoiceId, amountCents: Number(inv!.total_cents) }] })).paymentId;

  const vendorId = (await saveVendor(db, U.finance.id, null, { name: "Calm Seating Co.", tradeTerms: "Trade 40% off list" })).id;
  const [room] = await q("SELECT id FROM rooms WHERE project_id = $1 LIMIT 1", [s.projectId]);
  productId = (await saveProduct(db, U.designer.id, null, { projectId: s.projectId, roomId: room!.id, vendorId, name: "Zero-gravity recliner", sku: "ZG-200", quantity: 3, clientPriceCents: 3_200_00, leadTimeWeeks: 10 })).id;
  await saveProduct(db, U.finance.id, productId, { projectId: s.projectId, roomId: room!.id, vendorId, name: "Zero-gravity recliner", sku: "ZG-200", quantity: 3, clientPriceCents: 3_200_00, leadTimeWeeks: 10, costs: { tradePriceCents: 2_377_00, acquisitionCostCents: 2_411_00, markupPpm: 300_000 } });

  fabId = (await saveFabrication(db, U.finance.id, null, {
    projectId: s.projectId, roomId: room!.id, name: "Custom reception desk",
    components: [
      { id: "d", kind: "design_hours", label: "Design", quantity: 1, unitCostCents: 0, hoursCh: 600, rateCents: 175_00, costRateCents: 60_00 },
      { id: "q", kind: "subcontractor_quote", label: "Millwork shop quote", quantity: 1, unitCostCents: 8_123_00 },
    ],
    wastePpm: 0, warrantyPpm: 0, contingencyPpm: 0, markupPpm: 250_000, quoteIncludesLaborAndMaterials: true, contractType: "fixed_price",
  })).id;

  coId = (await createChangeOrder(db, U.designer.id, s.projectId, { title: "Second consult room", category: "new_requirements", reason: "Client added a consult room." }) as any).id;
  await saveChangeOrder(db, U.designer.id, coId, {
    title: "Second consult room", category: "new_requirements", reason: "Client added a consult room.",
    lines: [{ label: "Design development", bucket: "services", method: "fixed_fee", amountCents: 2_400_00, taxClass: "professional_service" }],
  });
});
afterAll(() => db.close());

describe("Client and vendor documents", () => {
  it("invoice prints the issued snapshot, payments and the balance", async () => {
    const out = await docs.invoicePdf(db, U.finance.id, invoiceId);
    const t = text(out.bytes);
    expect(out.filename).toMatch(/^INV-\d{4}-\d{4}\.pdf$/);
    if (t) {
      expect(t).toMatch(/INV-\d{4}-\d{4}/);
      expect(t).toContain("WIRE-77");
      expect(t).toMatch(/Balance due \$0\.00/);
    }
    await expect(docs.invoicePdf(db, U.designer.id, invoiceId)).rejects.toThrow();
  });

  it("summary invoices print one line per milestone, not every internal contract-line split", async () => {
    const [row] = await q<{ n: number; label: string }>(
      "SELECT count(*)::int AS n, min(milestone_label) AS label FROM invoice_lines WHERE invoice_id = $1", [invoiceId]);
    const { n, label } = row!;
    expect(n).toBeGreaterThan(1);
    const t = text((await docs.invoicePdf(db, U.finance.id, invoiceId)).bytes);
    if (t) {
      const occurrences = t.split(label).length - 1;
      expect(occurrences).toBe(1);
    }
  });

  it("change order: draft is watermarked; submitted prints the snapshot", async () => {
    const draft = text((await docs.changeOrderPdf(db, U.designer.id, coId)).bytes);
    if (draft) expect(draft).toContain("DRAFT");
    await submitChangeOrder(db, U.manager.id, coId);
    const sub = text((await docs.changeOrderPdf(db, U.designer.id, coId)).bytes);
    if (sub) {
      expect(sub).not.toContain("DRAFT");
      expect(sub).toContain("$2,400.00");
      expect(sub).toMatch(/Revised contract/);
    }
  });

  it("furniture approval sheet shows client prices but never costs or trade terms", async () => {
    const t = text((await docs.furnitureApprovalPdf(db, U.designer.id, s.projectId, null)).bytes);
    if (t) {
      expect(t).toContain("Zero-gravity recliner");
      expect(t).toContain("$3,200.00");
      expect(t).not.toMatch(/2,377|2,411|Trade 40%/);
    }
  });

  it("purchase order shows vendor cost but never the client price or markup", async () => {
    await recordClientDecision(db, U.manager.id, { productIds: [productId], decision: "approved", name: "Dana Rivera" });
    await ownerApproveProducts(db, U.owner.id, { productIds: [productId] });
    poId = (await createPurchaseOrder(db, U.finance.id, { projectId: s.projectId, vendorId: (await q("SELECT vendor_id FROM furniture_products WHERE id = $1", [productId]))[0]!.vendor_id, productIds: [productId] })).id;
    const t = text((await docs.purchaseOrderPdf(db, U.finance.id, poId)).bytes);
    if (t) {
      expect(t).toContain("DRAFT");
      expect(t).toContain("$2,411.00");
      expect(t).toContain("ZG-200");
      expect(t).not.toMatch(/3,200|9,600/);
    }
    await expect(docs.purchaseOrderPdf(db, U.manager.id, poId)).rejects.toThrow();
  });

  it("payment receipt shows the allocation and the amount held on account", async () => {
    const t = text((await docs.receiptPdf(db, U.finance.id, paymentId)).bytes);
    if (t) expect(t).toMatch(/Held on account \$500\.00/);
  });

  it("monthly statement closes at open invoices less funds on account", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const data = await db.system((tx) => docs.statementData(tx, s.orgId, clientId, month));
    const acct = await getClientAccount(db, U.finance.id, clientId);
    expect(data.closingCents).toBe(acct.netDueCents);
    expect(data.closingCents).toBe(-500_00);
    const t = text((await docs.statementPdf(db, U.finance.id, clientId, month)).bytes);
    if (t) expect(t).toContain("credit balance");
    await expect(docs.statementPdf(db, U.finance.id, clientId, "2026-13")).rejects.toThrow();
  });

  it("fabrication proposal shows the design fee and price, never the shop quote", async () => {
    await setFabricationStatus(db, U.finance.id, fabId, { status: "proposed" });
    const t = text((await docs.fabricationPdf(db, U.finance.id, fabId)).bytes);
    if (t) {
      expect(t).toContain("Custom reception desk");
      expect(t).toContain("$1,050.00");
      expect(t).not.toMatch(/8,123|Millwork shop quote|60\.00/);
    }
  });

  it("service agreement is watermarked until the owner records legal review", async () => {
    const before = text((await docs.agreementPdf(db, U.manager.id, s.versionId)).bytes);
    if (before) {
      expect(before).toContain("LEGAL REVIEW REQUIRED");
      expect(before).toContain("Dana Rivera");
      expect(before).toMatch(/patient-identifiable/);
    }
    await expect(docs.setAgreementReview(db, U.finance.id, { reviewedBy: "Counsel" })).rejects.toThrow(/Only the owner/);
    await docs.setAgreementReview(db, U.owner.id, { reviewedBy: "Studio counsel" });
    const after = text((await docs.agreementPdf(db, U.manager.id, s.versionId)).bytes);
    if (after) expect(after).not.toContain("LEGAL REVIEW REQUIRED");
  });
});

describe("Internal and close-out documents", () => {
  it("profitability report is internal, labelled contribution, and finance-only", async () => {
    const t = text((await docs.profitabilityPdf(db, U.finance.id, s.projectId)).bytes);
    if (t) {
      expect(t).toContain("INTERNAL");
      expect(t).toMatch(/not net profit/);
    }
    await expect(docs.profitabilityPdf(db, U.manager.id, s.projectId)).rejects.toThrow();
    const audits = await q("SELECT 1 FROM audit_events WHERE action = 'profitability_report_exported' AND entity_id = $1", [s.projectId]);
    expect(audits.length).toBe(1);
  });

  it("final reconciliation exists only after completion and contains no costs", async () => {
    await expect(docs.reconciliationPdf(db, U.finance.id, s.projectId)).rejects.toThrow(/once the project is completed/);
    // Close everything out: withdraw nothing, just void open items so completion is allowed.
    await db.system(async (tx) => {
      await tx.query("UPDATE purchase_orders SET status = 'cancelled' WHERE id = $1", [poId]);
      await tx.query("UPDATE change_orders SET status = 'withdrawn' WHERE id = $1", [coId]);
      await tx.query("UPDATE billing_milestones SET active = false WHERE project_id = $1 AND status IN ('pending','ready')", [s.projectId]);
    });
    await completeProject(db, U.owner.id, s.projectId, { acknowledgeWarnings: true });
    const t = text((await docs.reconciliationPdf(db, U.finance.id, s.projectId)).bytes);
    if (t) {
      expect(t).toContain("Final reconciliation");
      expect(t).not.toMatch(/contribution|cost/i);
    }
  });
});
