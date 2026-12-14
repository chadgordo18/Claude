/**
 * Loads, authorizes and renders operational PDFs. Each client-facing document is built from an explicit
 * projection (or from the immutable client snapshot stored when the document was issued), never by
 * spreading database rows, so internal costs cannot leak into a client PDF.
 */
import { z } from "zod";
import { agingBucket } from "../src/domain/billing";
import { sum } from "../src/domain/money";
import { audit, loadOrg, num, requireFinance, requireOwner, requireStaffM, today, addDays, type Row } from "./common";
import type { Db, Tx } from "./db";
import { conflict, notFound, unprocessable } from "./errors";
import { draftDocument } from "./estimates";
import { projectActuals } from "./insights";
import { loadInvoiceDoc } from "./invoicing";
import * as P from "./pdf/business";
import { clientFabricationView, clientProductView, loadPoDoc } from "./procurement";

export interface RenderedPdf { bytes: Uint8Array; filename: string }

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").slice(0, 80);
async function studioName(tx: Tx, orgId: string) {
  const [o] = await tx.query("SELECT name FROM organizations WHERE id = $1", [orgId]);
  return (o?.name as string) ?? "Otherwell Studio";
}
async function snapshotClient(tx: Tx, id: string | null): Promise<Row | null> {
  if (!id) return null;
  const [s] = await tx.query("SELECT client_json, sha256 FROM document_snapshots WHERE id = $1", [id]);
  return s ? { ...(s.client_json as Row), __sha: s.sha256 } : null;
}

/* ───────── Invoice ───────── */

export async function invoicePdf(db: Db, userId: string, invoiceId: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const doc = await loadInvoiceDoc(tx, m.orgId, invoiceId);
    // Issued invoices print exactly what was issued; payments and balance are current.
    const snap = doc.status === "draft" ? null : await snapshotClient(tx, doc.snapshot_id);
    const src = snap ?? {
      number: doc.number, kind: doc.kind, issueDate: doc.issue_date, dueDate: doc.due_date, project: doc.context?.project_name,
      lines: (doc.lines as Row[]).map((l) => ({ description: l.description, milestone: l.milestone_label, room: l.room_name, quantityCh: l.quantity_ch, rateCents: l.rate_cents, amountCents: l.amount_cents, taxCents: l.tax_cents, period: l.period_label, detail: l.detail })),
      subtotalCents: doc.subtotal_cents, taxCents: doc.tax_cents, totalCents: doc.total_cents, taxJurisdiction: doc.tax_jurisdiction, taxRatePpm: doc.tax_rate_ppm,
      taxExemptCertificate: doc.tax_exempt_certificate, notes: doc.notes,
    };
    const c = doc.context ?? {};
    const data: P.InvoicePdf = {
      studio: c.org_name ?? (await studioName(tx, m.orgId)), status: doc.status, number: src.number ?? null, kind: src.kind ?? "standard",
      issueDate: src.issueDate ?? null, dueDate: src.dueDate ?? null, project: src.project ?? "",
      billTo: { name: c.client_name ?? "", businessName: c.business_name ?? "", address: c.billing_address ?? "", contact: c.contact_name ?? "", email: c.contact_email ?? "" },
      lines: (src.lines as Row[]).map((l) => ({ description: l.description, milestone: l.milestone ?? null, room: l.room ?? null, quantityCh: l.quantityCh ?? null, rateCents: l.rateCents === null || l.rateCents === undefined ? null : num(l.rateCents), amountCents: num(l.amountCents), taxCents: num(l.taxCents), period: l.period || null, detail: l.detail })),
      subtotalCents: num(src.subtotalCents), taxCents: num(src.taxCents), totalCents: num(src.totalCents), paidCents: doc.paid_cents, balanceCents: doc.balance_cents,
      taxJurisdiction: src.taxJurisdiction ?? null, taxRatePpm: num(src.taxRatePpm), taxExemptCertificate: src.taxExemptCertificate ?? "", notes: src.notes ?? "",
      detailMode: doc.detail_mode === "entries" ? "entries" : "summary",
      payments: (doc.payments as Row[]).map((p) => ({ date: String(p.received_on ?? p.created_at).slice(0, 10), method: p.method, reference: p.reference ?? "", amountCents: p.amount_cents })),
    };
    return { bytes: await P.renderInvoicePdf(data), filename: `${safe(data.number ?? "invoice-DRAFT")}.pdf` };
  });
}

/* ───────── Change order ───────── */

export async function changeOrderPdf(db: Db, userId: string, id: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const co = await loadOrg(tx, "change_orders", id, m.orgId);
    const snap = await snapshotClient(tx, co.snapshot_id);
    let approval: { name: string; date: string } | null = null;
    if (co.approval_id && co.status === "accepted") {
      const [a] = await tx.query("SELECT actor_name, created_at FROM approval_records WHERE id = $1", [co.approval_id]);
      if (a) approval = { name: a.actor_name, date: new Date(a.created_at).toISOString().slice(0, 10) };
    }
    let data: P.ChangeOrderPdf;
    if (snap) {
      data = {
        studio: await studioName(tx, m.orgId), status: co.status, number: snap.number, title: snap.title, category: snap.category ?? "", reason: snap.reason ?? "", explanation: snap.explanation ?? "",
        scheduleEffectDays: snap.scheduleEffectDays ?? 0, project: snap.project, client: snap.client,
        lines: (snap.lines as Row[]).map((l) => ({ label: l.label, description: l.description ?? "", method: l.method, hoursCh: l.hoursCh ?? null, rateCents: num(l.rateCents), amountCents: num(l.amountCents) })),
        originalContractCents: num(snap.originalContractCents), modificationCents: num(snap.modificationCents), revisedContractCents: num(snap.revisedContractCents),
        estimatedTaxCents: num(snap.estimatedTaxCents), taxJurisdiction: snap.taxJurisdiction ?? null, approval, snapshotSha256: snap.__sha,
      };
    } else {
      const lines = await tx.query("SELECT * FROM change_order_lines WHERE change_order_id = $1 ORDER BY sort", [id]);
      const [p] = await tx.query("SELECT p.name, c.name AS client_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = $1", [co.project_id]);
      const [cur] = await tx.query("SELECT COALESCE(sum(contract_cents), 0)::bigint AS c FROM contract_lines WHERE project_id = $1 AND active", [co.project_id]);
      const mod = sum(lines.map((l) => num(l.amount_cents)));
      data = {
        studio: await studioName(tx, m.orgId), status: co.status, number: co.number, title: co.title, category: co.category ?? "", reason: co.reason ?? "", explanation: co.explanation ?? "",
        scheduleEffectDays: co.schedule_effect_days ?? 0, project: p!.name, client: p!.client_name,
        lines: lines.map((l) => ({ label: l.label, description: l.description ?? "", method: l.method, hoursCh: l.hours_ch ?? null, rateCents: num(l.rate_cents), amountCents: num(l.amount_cents) })),
        originalContractCents: num(cur!.c), modificationCents: mod, revisedContractCents: num(cur!.c) + mod, estimatedTaxCents: 0, taxJurisdiction: null, approval: null, snapshotSha256: null,
      };
    }
    return { bytes: await P.renderChangeOrderPdf(data), filename: `${safe(data.number ?? "change-order-DRAFT")}.pdf` };
  });
}

/* ───────── Furniture approval sheet ───────── */

export async function furnitureApprovalPdf(db: Db, userId: string, projectId: string, productIds: string[] | null): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const project = await loadOrg(tx, "projects", projectId, m.orgId);
    const rows = await tx.query(
      `SELECT fp.*, r.name AS room_name, v.name AS vendor_name FROM furniture_products fp LEFT JOIN rooms r ON r.id = fp.room_id LEFT JOIN vendors v ON v.id = fp.vendor_id
       WHERE fp.org_id = $1 AND fp.project_id = $2 AND NOT fp.archived AND ($3::uuid[] IS NULL OR fp.id = ANY($3)) AND ($3::uuid[] IS NOT NULL OR fp.approval_status IN ('proposed','client_rejected'))
       ORDER BY r.name NULLS FIRST, fp.name`,
      [m.orgId, projectId, productIds],
    );
    if (!rows.length) throw unprocessable("There are no selections awaiting client approval on this project.");
    const [c] = await tx.query("SELECT name, business_name FROM clients WHERE id = $1", [project.client_id]);
    const data: P.FurnitureApprovalPdf = {
      studio: await studioName(tx, m.orgId), project: project.name, client: c!.business_name || c!.name, preparedOn: today(),
      items: rows.map(clientProductView).map((v) => ({
        name: v.name, room: v.room, vendor: v.vendor, sku: v.sku ?? "", quantity: v.quantity, dimensions: v.dimensions ?? "", material: v.material ?? "", finish: v.finish ?? "",
        leadTimeWeeks: v.leadTimeWeeks ?? null, warranty: v.warranty ?? "", unitPriceCents: v.unitPriceCents, extendedCents: v.extendedCents, deliveryCents: v.deliveryCents, purchasingModel: v.purchasingModel,
      })),
    };
    return { bytes: await P.renderFurnitureApprovalPdf(data), filename: `furniture-approval-${safe(project.name)}.pdf` };
  });
}

/* ───────── Purchase order (vendor-facing: no client prices or markup) ───────── */

export async function purchaseOrderPdf(db: Db, userId: string, id: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const po = await loadPoDoc(tx, m.orgId, id);
    const items = (po.items as Row[]).filter((i) => i.status !== "cancelled");
    const [sku] = await tx.query("SELECT COALESCE(json_object_agg(id, sku), '{}'::json) AS m FROM furniture_products WHERE id = ANY($1)", [items.map((i) => i.product_id).filter(Boolean)]);
    const skus = (sku?.m ?? {}) as Record<string, string>;
    const data: P.PurchaseOrderPdf = {
      studio: po.context?.org_name ?? "Otherwell Studio", status: po.status, number: po.number,
      vendor: { name: po.context?.vendor_name ?? "", contact: po.context?.contact_name ?? "", email: po.context?.vendor_email ?? "", phone: po.context?.vendor_phone ?? "" },
      shipTo: { project: po.context?.project_name ?? "", location: po.context?.location ?? "" },
      orderedOn: po.ordered_at ? new Date(po.ordered_at).toISOString().slice(0, 10) : null, expectedOn: po.expected_on ?? null, notes: po.notes ?? "",
      items: items.map((i) => ({ description: i.description, sku: (i.product_id && skus[i.product_id]) || "", room: i.room_name ?? null, quantity: i.quantity, unitCostCents: i.unit_cost_cents, extendedCents: i.extended_cost_cents })),
      freightCents: po.freight_cents, totalCents: sum(items.map((i) => i.extended_cost_cents)) + po.freight_cents, approvedBy: po.ownerApproval?.actor_name ?? null,
    };
    return { bytes: await P.renderPurchaseOrderPdf(data), filename: `${safe(po.number ?? "purchase-order-DRAFT")}.pdf` };
  });
}

/* ───────── Payment receipt ───────── */

export async function receiptPdf(db: Db, userId: string, paymentId: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const p = await loadOrg(tx, "payments", paymentId, m.orgId);
    const [c] = await tx.query("SELECT name, business_name FROM clients WHERE id = $1", [p.client_id]);
    const allocs = await tx.query("SELECT a.amount_cents, i.number FROM payment_allocations a JOIN invoices i ON i.id = a.invoice_id WHERE a.payment_id = $1 ORDER BY a.created_at", [paymentId]);
    const [u] = await tx.query("SELECT ow_source_used($1, NULL) AS used", [paymentId]);
    const data: P.ReceiptPdf = {
      studio: await studioName(tx, m.orgId), client: c!.business_name || c!.name, receivedOn: String(p.received_on), method: p.method, reference: p.reference ?? "",
      amountCents: num(p.amount_cents), isDeposit: !!p.is_deposit, allocations: allocs.map((a) => ({ invoice: a.number, amountCents: num(a.amount_cents) })),
      unappliedCents: num(p.amount_cents) - num(u!.used), receiptRef: `RCPT-${String(p.id).slice(0, 8).toUpperCase()}`,
    };
    return { bytes: await P.renderReceiptPdf(data), filename: `${data.receiptRef}.pdf` };
  });
}

/* ───────── Monthly statement ───────── */

/**
 * Ledger for one client and month: invoices (+total), payments (−), credit notes (−amount−tax) and refunds (+).
 * Void invoices are excluded. The closing balance equals open invoices less funds held on account.
 */
export async function statementData(tx: Tx, orgId: string, clientId: string, month: string): Promise<P.StatementPdf> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw unprocessable("Use a YYYY-MM month.");
  const start = `${month}-01`;
  const end = addDays(`${new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 10)}`, -1);
  const client = await loadOrg(tx, "clients", clientId, orgId);
  const ledger = await tx.query(
    `SELECT * FROM (
       SELECT issue_date AS d, 'Invoice ' || number AS description, total_cents AS charge, 0::bigint AS credit, created_at FROM invoices WHERE client_id = $1 AND status NOT IN ('draft','void')
       UNION ALL SELECT received_on, 'Payment' || CASE WHEN reference <> '' THEN ' — ' || reference ELSE '' END, 0, amount_cents, created_at FROM payments WHERE client_id = $1
       UNION ALL SELECT created_at::date, 'Credit note ' || number, 0, amount_cents + tax_cents, created_at FROM credit_notes WHERE client_id = $1
       UNION ALL SELECT refunded_on, 'Refund', amount_cents, 0, created_at FROM refunds WHERE client_id = $1
     ) x WHERE d <= $2 ORDER BY d, created_at`,
    [clientId, end],
  );
  let bal = 0;
  let opening = 0;
  const activity: P.StatementPdf["activity"] = [];
  for (const r of ledger) {
    const d = String(r.d).slice(0, 10);
    bal += num(r.charge) - num(r.credit);
    if (d < start) opening = bal;
    else activity.push({ date: d, description: r.description, chargeCents: num(r.charge), creditCents: num(r.credit), balanceCents: bal });
  }
  const open = await tx.query(
    "SELECT number, due_date, total_cents - paid_cents AS bal FROM invoices WHERE client_id = $1 AND status IN ('issued','partially_paid','overdue') AND issue_date <= $2 ORDER BY due_date",
    [clientId, end],
  );
  return {
    studio: await studioName(tx, orgId), client: client.business_name || client.name, address: client.billing_address ?? "", periodStart: start, periodEnd: end,
    openingCents: opening, activity, closingCents: bal,
    openInvoices: open.map((i) => ({ number: i.number, dueDate: String(i.due_date), balanceCents: num(i.bal), aging: agingBucket(String(i.due_date), end < today() ? end : today()) })),
  };
}

export async function statementPdf(db: Db, userId: string, clientId: string, month: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const data = await statementData(tx, m.orgId, clientId, month);
    return { bytes: await P.renderStatementPdf(data), filename: `statement-${safe(data.client)}-${month}.pdf` };
  });
}

/* ───────── Internal profitability ───────── */

export async function profitabilityPdf(db: Db, userId: string, projectId: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const p = await loadOrg(tx, "projects", projectId, m.orgId);
    const [c] = await tx.query("SELECT name FROM clients WHERE id = $1", [p.client_id]);
    const a = await projectActuals(tx, projectId);
    await audit(tx, m, "projects", projectId, "profitability_report_exported");
    const data: P.ProfitabilityPdf = {
      project: p.name, client: c!.name, status: p.status, preparedOn: today(),
      lines: a.lines.map((l) => ({ label: l.label, room: l.room_name ?? null, estCh: num(l.approved_hours_ch), actualCh: num(l.actual_ch), contractCents: l.contract_cents, billedCents: l.billed_cents, estCostCents: l.est_labor_cost_cents + l.est_vendor_cost_cents, actualCostCents: l.actual_labor_cost_cents })),
      totals: a.totals as unknown as Record<string, number | null>,
    };
    return { bytes: await P.renderProfitabilityPdf(data), filename: `profitability-${safe(p.name)}-INTERNAL.pdf` };
  });
}

/* ───────── Final reconciliation (client) ───────── */

export async function reconciliationPdf(db: Db, userId: string, projectId: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const p = await loadOrg(tx, "projects", projectId, m.orgId);
    if (p.status !== "completed" || !p.reconciliation_snapshot_id) throw conflict("The final reconciliation is available once the project is completed.");
    const s = (await snapshotClient(tx, p.reconciliation_snapshot_id))!;
    const data: P.ReconciliationClientPdf = {
      studio: await studioName(tx, m.orgId), project: s.project, client: s.client, completedOn: s.completedOn,
      originalContractCents: num(s.originalContractCents), changeOrderCents: num(s.changeOrderCents), contractCents: num(s.contractCents), billedCents: num(s.billedCents),
      taxBilledCents: num(s.taxBilledCents), creditsCents: num(s.creditsCents), collectedCents: num(s.collectedCents), outstandingCents: num(s.outstandingCents), snapshotSha256: s.__sha,
    };
    return { bytes: await P.renderReconciliationPdf(data), filename: `final-reconciliation-${safe(p.name)}.pdf` };
  });
}

/* ───────── Service agreement ───────── */

export async function agreementPdf(db: Db, userId: string, versionId: string): Promise<RenderedPdf> {
  const d = await draftDocument(db, userId, versionId);
  if (!["submitted", "accepted"].includes(d.doc.status)) throw conflict("Issue the proposal before preparing the agreement.");
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const [s] = await tx.query("SELECT agreement_reviewed_by FROM pricing_settings WHERE org_id = $1", [m.orgId]);
    const [a] = await tx.query(
      "SELECT actor_name, created_at FROM approval_records WHERE entity = 'estimate_versions' AND entity_id = $1 AND kind LIKE 'proposal_acceptance:%' ORDER BY created_at DESC LIMIT 1",
      [versionId],
    );
    const acceptance = a ? { name: a.actor_name as string, date: new Date(a.created_at).toISOString().slice(0, 10) } : null;
    const bytes = await P.renderServiceAgreementPdf({ ...d.doc, acceptance, reviewed: !!s?.agreement_reviewed_by });
    return { bytes, filename: `agreement-${safe(d.doc.number)}-r${d.doc.versionNumber}.pdf` };
  });
}

/** Owner records that counsel reviewed the agreement template; until then it carries a review watermark. */
export async function setAgreementReview(db: Db, userId: string, input: unknown) {
  const d = z.object({ reviewedBy: z.string().trim().max(200) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    await tx.query(
      "UPDATE pricing_settings SET agreement_reviewed_by = $2, agreement_reviewed_on = CASE WHEN $2 = '' THEN NULL ELSE current_date END WHERE org_id = $1",
      [m.orgId, d.reviewedBy],
    );
    await audit(tx, m, "pricing_settings", null, "agreement_review_recorded", { reviewedBy: d.reviewedBy });
    return { reviewedBy: d.reviewedBy };
  });
}

/* ───────── Fabrication proposal ───────── */

export async function fabricationPdf(db: Db, userId: string, id: string): Promise<RenderedPdf> {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const row = await loadOrg(tx, "fabrication_estimates", id, m.orgId);
    const [ctx] = await tx.query("SELECT p.name, c.name AS client, c.business_name, r.name AS room FROM projects p JOIN clients c ON c.id = p.client_id LEFT JOIN rooms r ON r.id = $2 WHERE p.id = $1", [row.project_id, row.room_id]);
    if (!ctx) throw notFound();
    const v = (await snapshotClient(tx, row.snapshot_id)) ?? clientFabricationView({ ...row, room_name: ctx.room }, ctx.name);
    const data: P.FabricationPdf = {
      studio: await studioName(tx, m.orgId), status: row.status, name: v.name, project: v.project ?? ctx.name, client: ctx.business_name || ctx.client, room: v.room ?? ctx.room ?? null,
      contractType: v.contractType ?? "", notes: v.notes ?? "", designFeeCents: num(v.designFeeCents), fabricationPriceCents: num(v.fabricationPriceCents), totalCents: num(v.totalCents), designIntentOnly: !!v.designIntentOnly,
    };
    return { bytes: await P.renderFabricationPdf(data), filename: `fabrication-${safe(data.name)}.pdf` };
  });
}
