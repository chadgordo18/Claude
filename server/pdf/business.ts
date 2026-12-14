/**
 * Operational PDF templates: invoice, change order, furniture approval sheet, purchase order, payment receipt,
 * monthly statement, internal profitability, final reconciliation, service agreement and fabrication proposal.
 *
 * Every client-facing renderer takes a narrow, explicitly typed projection. Cost, margin, compensation and
 * confidential vendor fields are not part of those types, so they cannot reach a client document.
 */
import { formatCents as $, formatHours, formatPpm } from "../../src/domain/money";
import type { ProposalDocument } from "../estimates";
import { BRAND, Layout, type TableRow } from "./layout";

export const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
};
const NO_PHI = "No patient-identifiable information is collected or required.";
const signature = (L: Layout, parties: { label: string; name?: string | null; date?: string | null }[]) => {
  L.ensure(110);
  L.space(18);
  const colW = L.width / parties.length;
  const top = L.y;
  parties.forEach((p, i) => {
    const x = L.left + i * colW;
    L.y = top - 34;
    L.page.drawLine({ start: { x, y: L.y }, end: { x: x + colW - 24, y: L.y }, thickness: 0.6, color: BRAND.forest });
    L.space(4);
    L.text(p.label.toUpperCase(), { x, width: colW - 24, font: L.fonts.sansBold, size: 6.8, color: BRAND.sage });
    L.text(p.name ? `${p.name}${p.date ? ` · ${fmtDate(p.date)}` : ""}` : "Name, title and date", { x, width: colW - 24, size: 8.5, color: BRAND.ink2 });
  });
  L.space(8);
};
const totalsBlock = (L: Layout, rows: [string, string, boolean?][]) => {
  const w = L.width * 0.55;
  const x = L.left + L.width - w;
  for (const [k, v, bold] of rows) {
    L.ensure(30);
    const top = L.y;
    L.text(k, { x, width: w * 0.7, size: 9.5, font: bold ? L.fonts.sansBold : L.fonts.sans });
    const afterLabel = L.y;
    L.y = top;
    L.text(v, { x: x + w * 0.7, width: w * 0.3, size: 9.5, align: "right", font: bold ? L.fonts.sansBold : L.fonts.sans });
    L.y = Math.min(L.y, afterLabel);
    if (bold) L.space(2);
  }
  L.space(8);
};
const titleBlock = (L: Layout, eyebrow: string, title: string, subtitle?: string, mark?: string | null) => {
  L.space(10);
  L.eyebrow(eyebrow);
  L.text(title, { font: L.fonts.serif, size: 24, leading: 28 });
  if (subtitle) L.text(subtitle, { font: L.fonts.serifItalic, size: 12, color: BRAND.ink2 });
  // The watermark is decorative; the status is also stated in plain text so it survives copying and screen readers.
  if (mark) { L.space(4); L.text(mark, { font: L.fonts.sansBold, size: 9, color: BRAND.alert }); }
  L.space(14);
};

/* ───────── Invoice ───────── */

export interface InvoicePdf {
  studio: string;
  status: string;
  number: string | null;
  kind: string;
  issueDate: string | null;
  dueDate: string | null;
  project: string;
  billTo: { name: string; businessName: string; address: string; contact: string; email: string };
  lines: { description: string; milestone: string | null; room: string | null; quantityCh: number | null; rateCents: number | null; amountCents: number; taxCents: number; period: string | null; detail: unknown }[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  taxJurisdiction: string | null;
  taxRatePpm: number;
  taxExemptCertificate: string;
  notes: string;
  detailMode: "summary" | "entries";
  payments: { date: string; method: string; reference: string; amountCents: number }[];
}

export async function renderInvoicePdf(d: InvoicePdf): Promise<Uint8Array> {
  const mark = d.status === "draft" ? "DRAFT - NOT AN INVOICE" : d.status === "void" ? "VOID" : null;
  const ref = d.number ?? "Draft";
  const L = await Layout.create({ title: "Invoice", ref }, mark, { title: `Invoice ${ref} — ${d.project}`, subject: `Invoice for ${d.billTo.businessName || d.billTo.name}` });
  titleBlock(L, `Invoice · ${d.studio}`, ref, d.project, mark);
  L.keyValues([
    ["Bill to", [d.billTo.businessName || d.billTo.name, d.billTo.address].filter(Boolean).join("\n")],
    ["Attention", [d.billTo.contact, d.billTo.email].filter(Boolean).join(" · ")],
    ["Issue date", fmtDate(d.issueDate)],
    ["Due date", fmtDate(d.dueDate)],
    ["Invoice type", d.kind.replace(/_/g, " ")],
    ["Status", d.status.replace(/_/g, " ")],
  ]);
  L.space(6);
  const rows: TableRow[] = [];
  // In summary mode a milestone billed across many contract lines prints as one line per milestone.
  const lines: InvoicePdf["lines"] = [];
  for (const l of d.lines) {
    const prev = d.detailMode === "summary" && l.milestone ? lines.find((x) => x.milestone === l.milestone && x.period === l.period && x.quantityCh === null) : undefined;
    if (prev && l.quantityCh === null) {
      prev.amountCents += l.amountCents;
      prev.taxCents += l.taxCents;
      prev.description = "";
      prev.room = null;
    } else lines.push({ ...l });
  }
  for (const l of lines) {
    const basis = l.quantityCh !== null && l.rateCents !== null ? `${formatHours(l.quantityCh)} h × ${$(l.rateCents)}` : "";
    rows.push({ cells: [[l.milestone, l.description].filter(Boolean).join(" — ") + (l.period ? ` (${l.period})` : ""), l.room ?? "", basis, $(l.amountCents)] });
    if (d.detailMode === "entries" && Array.isArray(l.detail)) {
      for (const e of l.detail as { date?: string; member?: string; ch?: number; description?: string }[]) {
        if (e.ch === undefined) continue;
        rows.push({ cells: [`   ${fmtDate(e.date)} · ${e.member ?? ""} — ${e.description ?? ""}`, "", `${formatHours(e.ch)} h`, ""], muted: true });
      }
    }
  }
  L.table([{ header: "Description", width: 0.5 }, { header: "Room", width: 0.17 }, { header: "Basis", width: 0.18 }, { header: "Amount", width: 0.15, align: "right" }], rows);
  const taxLabel = d.taxExemptCertificate ? `Sales tax (exempt, certificate ${d.taxExemptCertificate})` : d.taxJurisdiction ? `Sales tax — ${d.taxJurisdiction} ${formatPpm(d.taxRatePpm, 3)}` : "Sales tax";
  totalsBlock(L, [["Subtotal", $(d.subtotalCents)], [taxLabel, $(d.taxCents)], ["Total", $(d.totalCents), true], ["Payments and credits", `-${$(d.paidCents)}`], ["Balance due", $(d.balanceCents), true]]);
  if (d.payments.length) {
    L.sub("Payments applied");
    L.table([{ header: "Date", width: 0.25 }, { header: "Method", width: 0.25 }, { header: "Reference", width: 0.3 }, { header: "Amount", width: 0.2, align: "right" }],
      d.payments.map((p) => ({ cells: [fmtDate(p.date), p.method.replace(/_/g, " "), p.reference, $(p.amountCents)] })));
  }
  if (d.notes) L.para(d.notes);
  L.para("Please reference the invoice number with your payment. Card payments are processed by our payment provider; Otherwell never stores card details.", { size: 8.5, color: BRAND.ink2 });
  return L.finish(`Invoice ${ref} · ${NO_PHI}`);
}

/* ───────── Change order ───────── */

export interface ChangeOrderPdf {
  studio: string;
  status: string;
  number: string | null;
  title: string;
  category: string;
  reason: string;
  explanation: string;
  scheduleEffectDays: number;
  project: string;
  client: string;
  lines: { label: string; description: string; method: string; hoursCh: number | null; rateCents: number; amountCents: number }[];
  originalContractCents: number;
  modificationCents: number;
  revisedContractCents: number;
  estimatedTaxCents: number;
  taxJurisdiction: string | null;
  approval: { name: string; date: string } | null;
  snapshotSha256: string | null;
}

export async function renderChangeOrderPdf(d: ChangeOrderPdf): Promise<Uint8Array> {
  const ref = d.number ?? "Draft";
  const mark = d.status === "draft" ? "DRAFT" : d.status === "withdrawn" ? "WITHDRAWN" : null;
  const L = await Layout.create({ title: "Change order", ref }, mark, { title: `Change order ${ref} — ${d.project}`, subject: d.title });
  titleBlock(L, `Change order · ${d.studio}`, d.title, `${d.project} · ${d.client}`, mark);
  L.keyValues([["Change order", ref], ["Category", d.category.replace(/_/g, " ")], ["Status", d.status], ["Schedule effect", d.scheduleEffectDays ? `${d.scheduleEffectDays > 0 ? "+" : ""}${d.scheduleEffectDays} days` : "None"]]);
  if (d.reason) { L.sub("Reason for the change"); L.para(d.reason); }
  if (d.explanation) L.para(d.explanation);
  L.table([{ header: "Change", width: 0.55 }, { header: "Basis", width: 0.27 }, { header: "Amount", width: 0.18, align: "right" }],
    d.lines.map((l) => ({ cells: [[l.label, l.description].filter(Boolean).join(" — "), l.hoursCh ? `${formatHours(l.hoursCh)} h × ${$(l.rateCents)}` : l.method.replace(/_/g, " "), $(l.amountCents)] })));
  totalsBlock(L, [
    ["Current contract", $(d.originalContractCents)],
    ["This change", `${d.modificationCents < 0 ? "-" : "+"}${$(Math.abs(d.modificationCents))}`],
    ["Revised contract (before tax)", $(d.revisedContractCents), true],
    [`Estimated sales tax${d.taxJurisdiction ? ` (${d.taxJurisdiction})` : ""}`, $(d.estimatedTaxCents)],
  ]);
  L.para("Work described here begins only after this change order is signed. All other terms of the agreement are unchanged. Sales tax is estimated and is calculated on the invoice.", { size: 8.5, color: BRAND.ink2 });
  signature(L, [{ label: "Client approval", name: d.approval?.name, date: d.approval?.date }, { label: "Otherwell Studio" }]);
  return L.finish(`Change order ${ref}${d.snapshotSha256 ? ` · ref ${d.snapshotSha256.slice(0, 12)}` : ""}`);
}

/* ───────── Furniture approval sheet ───────── */

export interface FurnitureApprovalPdf {
  studio: string;
  project: string;
  client: string;
  preparedOn: string;
  items: { name: string; room: string | null; vendor: string | null; sku: string; quantity: number; dimensions: string; material: string; finish: string; leadTimeWeeks: number | null; warranty: string; unitPriceCents: number | null; extendedCents: number | null; deliveryCents: number; purchasingModel: string }[];
}

export async function renderFurnitureApprovalPdf(d: FurnitureApprovalPdf): Promise<Uint8Array> {
  const L = await Layout.create({ title: "Furniture approval", ref: d.project }, null, { title: `Furniture approval — ${d.project}`, subject: `Selections for ${d.client}` });
  titleBlock(L, `Selections for approval · ${d.studio}`, "Furniture & fixtures", `${d.project} · ${d.client} · ${fmtDate(d.preparedOn)}`);
  const rows: TableRow[] = d.items.map((i) => ({
    cells: [
      `${i.name}${i.sku ? ` (${i.sku})` : ""}\n${[i.dimensions, i.material, i.finish].filter(Boolean).join(" · ")}${i.leadTimeWeeks ? `\nLead time about ${i.leadTimeWeeks} weeks` : ""}${i.warranty ? ` · Warranty: ${i.warranty}` : ""}`,
      i.room ?? "—",
      String(i.quantity),
      i.purchasingModel === "client_direct" ? "Client purchases" : i.unitPriceCents === null ? "—" : $(i.unitPriceCents),
      i.extendedCents === null ? "—" : $(i.extendedCents + i.deliveryCents),
      "[  ] Approve  [  ] Revise",
    ],
  }));
  L.table([{ header: "Item", width: 0.36 }, { header: "Room", width: 0.13 }, { header: "Qty", width: 0.06, align: "right" }, { header: "Unit", width: 0.12, align: "right" }, { header: "Total incl. delivery", width: 0.15, align: "right" }, { header: "Decision", width: 0.18 }], rows);
  const total = d.items.reduce((a, i) => a + (i.extendedCents ?? 0) + (i.extendedCents === null ? 0 : i.deliveryCents), 0);
  totalsBlock(L, [["Selections total (before tax)", $(total), true]]);
  L.para("Approving a selection authorizes Otherwell to order it at the price shown. Sales tax is added on the invoice. Changes after ordering may incur restocking fees.", { size: 8.5, color: BRAND.ink2 });
  signature(L, [{ label: "Client approval" }, { label: "Date" }]);
  return L.finish(`Furniture approval · ${d.project}`);
}

/* ───────── Purchase order (vendor-facing) ───────── */

export interface PurchaseOrderPdf {
  studio: string;
  status: string;
  number: string | null;
  vendor: { name: string; contact: string; email: string; phone: string };
  shipTo: { project: string; location: string };
  orderedOn: string | null;
  expectedOn: string | null;
  notes: string;
  items: { description: string; sku: string; room: string | null; quantity: number; unitCostCents: number; extendedCents: number }[];
  freightCents: number;
  totalCents: number;
  approvedBy: string | null;
}

export async function renderPurchaseOrderPdf(d: PurchaseOrderPdf): Promise<Uint8Array> {
  const ref = d.number ?? "Draft";
  const mark = d.status === "draft" ? "DRAFT - NOT AN ORDER" : d.status === "cancelled" ? "CANCELLED" : null;
  const L = await Layout.create({ title: "Purchase order", ref }, mark, { title: `Purchase order ${ref}`, subject: `Order to ${d.vendor.name}` });
  titleBlock(L, `Purchase order · ${d.studio}`, ref, d.vendor.name, mark);
  L.keyValues([
    ["Vendor", [d.vendor.name, d.vendor.contact, d.vendor.email, d.vendor.phone].filter(Boolean).join("\n")],
    ["Ship to", [d.shipTo.project, d.shipTo.location].filter(Boolean).join("\n")],
    ["Order date", fmtDate(d.orderedOn)],
    ["Requested delivery", fmtDate(d.expectedOn)],
  ]);
  L.table([{ header: "Item", width: 0.42 }, { header: "SKU", width: 0.14 }, { header: "Room / tag", width: 0.14 }, { header: "Qty", width: 0.07, align: "right" }, { header: "Unit", width: 0.11, align: "right" }, { header: "Extended", width: 0.12, align: "right" }],
    d.items.map((i) => ({ cells: [i.description, i.sku, i.room ?? "", String(i.quantity), $(i.unitCostCents), $(i.extendedCents)] })));
  totalsBlock(L, [["Freight", $(d.freightCents)], ["Order total", $(d.totalCents), true]]);
  if (d.notes) L.para(d.notes);
  L.para("Please confirm pricing, lead time and ship date in writing and reference this PO number on all correspondence, packing slips and invoices.", { size: 8.5, color: BRAND.ink2 });
  signature(L, [{ label: "Authorized by Otherwell Studio", name: d.approvedBy }, { label: "Vendor confirmation" }]);
  return L.finish(`Purchase order ${ref}`);
}

/* ───────── Payment receipt ───────── */

export interface ReceiptPdf {
  studio: string;
  client: string;
  receivedOn: string;
  method: string;
  reference: string;
  amountCents: number;
  isDeposit: boolean;
  allocations: { invoice: string; amountCents: number }[];
  unappliedCents: number;
  receiptRef: string;
}

export async function renderReceiptPdf(d: ReceiptPdf): Promise<Uint8Array> {
  const L = await Layout.create({ title: "Payment receipt", ref: d.receiptRef }, null, { title: `Receipt ${d.receiptRef}`, subject: `Payment from ${d.client}` });
  titleBlock(L, `Payment receipt · ${d.studio}`, $(d.amountCents), `Received from ${d.client}`);
  L.keyValues([["Date received", fmtDate(d.receivedOn)], ["Method", d.method.replace(/_/g, " ")], ["Reference", d.reference || "—"], ["Type", d.isDeposit ? "Deposit / retainer held on account" : "Payment"]]);
  if (d.allocations.length) {
    L.table([{ header: "Applied to invoice", width: 0.7 }, { header: "Amount", width: 0.3, align: "right" }], d.allocations.map((a) => ({ cells: [a.invoice, $(a.amountCents)] })));
  }
  totalsBlock(L, [["Amount received", $(d.amountCents)], ["Applied", $(d.amountCents - d.unappliedCents)], ["Held on account", $(d.unappliedCents), true]]);
  L.para("Thank you. Funds held on account are applied to future invoices or refunded on request.", { size: 8.5, color: BRAND.ink2 });
  return L.finish(`Receipt ${d.receiptRef}`);
}

/* ───────── Monthly client statement ───────── */

export interface StatementPdf {
  studio: string;
  client: string;
  address: string;
  periodStart: string;
  periodEnd: string;
  openingCents: number;
  activity: { date: string; description: string; chargeCents: number; creditCents: number; balanceCents: number }[];
  closingCents: number;
  openInvoices: { number: string; dueDate: string; balanceCents: number; aging: string }[];
}

export async function renderStatementPdf(d: StatementPdf): Promise<Uint8Array> {
  const ref = d.periodEnd.slice(0, 7);
  const L = await Layout.create({ title: "Statement", ref }, null, { title: `Statement ${ref} — ${d.client}`, subject: "Account statement" });
  titleBlock(L, `Account statement · ${d.studio}`, d.client, `${fmtDate(d.periodStart)} – ${fmtDate(d.periodEnd)}`);
  if (d.address) L.para(d.address);
  const rows: TableRow[] = [{ cells: [fmtDate(d.periodStart), "Opening balance", "", "", $(d.openingCents)], shade: true }];
  for (const a of d.activity) rows.push({ cells: [fmtDate(a.date), a.description, a.chargeCents ? $(a.chargeCents) : "", a.creditCents ? $(a.creditCents) : "", $(a.balanceCents)] });
  rows.push({ cells: [fmtDate(d.periodEnd), "Closing balance", "", "", $(d.closingCents)], bold: true, rule: true });
  L.table([{ header: "Date", width: 0.17 }, { header: "Description", width: 0.4 }, { header: "Charges", width: 0.14, align: "right" }, { header: "Credits", width: 0.14, align: "right" }, { header: "Balance", width: 0.15, align: "right" }], rows);
  if (d.openInvoices.length) {
    L.sub("Open invoices");
    L.table([{ header: "Invoice", width: 0.3 }, { header: "Due", width: 0.3 }, { header: "Days past due", width: 0.2 }, { header: "Balance", width: 0.2, align: "right" }],
      d.openInvoices.map((i) => ({ cells: [i.number, fmtDate(i.dueDate), i.aging, $(i.balanceCents)] })));
  }
  L.para(d.closingCents < 0 ? "Your account has a credit balance held on account." : "Please contact us with any questions about this statement.", { size: 8.5, color: BRAND.ink2 });
  return L.finish(`Statement ${ref} · ${d.client}`);
}

/* ───────── Internal profitability report ───────── */

export interface ProfitabilityPdf {
  project: string;
  client: string;
  status: string;
  preparedOn: string;
  lines: { label: string; room: string | null; estCh: number; actualCh: number; contractCents: number; billedCents: number; estCostCents: number; actualCostCents: number }[];
  totals: Record<string, number | null>;
}

export async function renderProfitabilityPdf(d: ProfitabilityPdf): Promise<Uint8Array> {
  const L = await Layout.create({ title: "Project profitability", ref: d.project }, "INTERNAL - CONFIDENTIAL", { title: `Profitability — ${d.project}`, subject: "Internal report" });
  titleBlock(L, "Internal · contribution, not net profit", d.project, `${d.client} · ${d.status} · ${fmtDate(d.preparedOn)}`, "INTERNAL - CONFIDENTIAL");
  const t = d.totals;
  const n = (k: string) => Number(t[k] ?? 0);
  L.keyValues([
    ["Contract (incl. change orders)", $(n("contractCents"))],
    ["Billed to date", $(n("billedCents"))],
    ["Collected", $(n("collectedCents"))],
    ["Outstanding", $(n("outstandingCents"))],
    ["Hours estimated / actual", `${formatHours(n("estHoursCh"))} / ${formatHours(n("actualHoursCh"))} h`],
    ["Untracked hours", `${formatHours(n("untrackedHoursCh"))} h`],
    ["Estimated contribution", $(n("estContributionCents"))],
    ["Contribution to date", `${$(n("contributionToDateCents"))} (${formatPpm(t.contributionToDatePpm ?? null)})`],
    ["Effective hourly (services)", t.effectiveHourlyCents === null || t.effectiveHourlyCents === undefined ? "—" : $(n("effectiveHourlyCents"))],
    ["Labor cost est. / actual", `${$(n("estLaborCostCents"))} / ${$(n("actualLaborCostCents"))}`],
    ["Goods cost (POs + fabrication)", $(n("actualGoodsCostCents"))],
    ["Expenses / other bills", `${$(n("expensesCents"))} / ${$(n("otherBillsCents"))}`],
  ]);
  L.table(
    [{ header: "Line", width: 0.27 }, { header: "Room", width: 0.13 }, { header: "Est h", width: 0.08, align: "right" }, { header: "Act h", width: 0.08, align: "right" }, { header: "Contract", width: 0.12, align: "right" }, { header: "Billed", width: 0.11, align: "right" }, { header: "Est cost", width: 0.105, align: "right" }, { header: "Act cost", width: 0.105, align: "right" }],
    d.lines.map((l) => ({ cells: [l.label, l.room ?? "", formatHours(l.estCh), formatHours(l.actualCh), $(l.contractCents), $(l.billedCents), $(l.estCostCents), $(l.actualCostCents)], shade: l.actualCh > l.estCh && l.estCh > 0 })),
    { size: 7.8 },
  );
  L.para("Contribution = revenue billed less direct labor (at loaded cost), goods, expenses and supplier bills. It excludes general overhead and is not net profit. Shaded lines used more hours than estimated.", { size: 8.5, color: BRAND.ink2 });
  return L.finish("Internal and confidential — not for clients");
}

/* ───────── Final reconciliation ───────── */

export interface ReconciliationClientPdf {
  studio: string;
  project: string;
  client: string;
  completedOn: string;
  originalContractCents: number;
  changeOrderCents: number;
  contractCents: number;
  billedCents: number;
  taxBilledCents: number;
  creditsCents: number;
  collectedCents: number;
  outstandingCents: number;
  snapshotSha256: string;
}

export async function renderReconciliationPdf(d: ReconciliationClientPdf): Promise<Uint8Array> {
  const L = await Layout.create({ title: "Final reconciliation", ref: d.project }, null, { title: `Final reconciliation — ${d.project}`, subject: d.client });
  titleBlock(L, `Project close-out · ${d.studio}`, "Final reconciliation", `${d.project} · ${d.client} · completed ${fmtDate(d.completedOn)}`);
  totalsBlock(L, [
    ["Original contract", $(d.originalContractCents)],
    ["Approved change orders", $(d.changeOrderCents)],
    ["Final contract value", $(d.contractCents), true],
    ["Billed (before tax)", $(d.billedCents)],
    ["Sales tax billed", $(d.taxBilledCents)],
    ["Credits issued", `-${$(d.creditsCents)}`],
    ["Payments received", $(d.collectedCents)],
    ["Balance outstanding", $(d.outstandingCents), true],
  ]);
  L.para("This statement reconciles the signed contract, approved change orders, invoices, credits and payments for the project.", { size: 8.5, color: BRAND.ink2 });
  signature(L, [{ label: "Client acknowledgement" }, { label: "Otherwell Studio" }]);
  return L.finish(`Final reconciliation · ref ${d.snapshotSha256.slice(0, 12)}`);
}

/* ───────── Service agreement ───────── */

/** Built from the client projection of the accepted (or issued) proposal. The terms text needs legal review. */
export async function renderServiceAgreementPdf(d: ProposalDocument & { acceptance: { name: string; date: string } | null; reviewed: boolean }): Promise<Uint8Array> {
  const ref = `${d.number} rev ${d.versionNumber}`;
  const mark = d.reviewed ? null : "TEMPLATE - LEGAL REVIEW REQUIRED";
  const L = await Layout.create({ title: "Design services agreement", ref }, mark, { title: `Design services agreement — ${d.project.name}`, subject: d.client.businessName || d.client.name });
  titleBlock(L, `Agreement · ${d.studioName}`, "Design services agreement", d.project.name, mark);
  L.keyValues([
    ["Client", d.client.businessName || d.client.name],
    ["Studio", d.studioName],
    ["Project", [d.project.name, d.project.location].filter(Boolean).join(", ")],
    ["Proposal", ref],
    ["Contract value (before tax)", $(d.estimate.totals.contractCents)],
    ["Estimated sales tax", $(d.estimate.totals.taxCents)],
  ]);
  const sec = (n: number, t: string, body: string) => { if (!body.trim()) return; L.sub(`${n}. ${t}`); L.para(body); };
  let i = 1;
  sec(i++, "Scope of services", `Otherwell will provide the interior design services described in proposal ${ref}, which is incorporated into this agreement. Rooms: ${d.estimate.rooms.map((r) => r.name).join(", ") || "as listed in the proposal"}.`);
  sec(i++, "Objectives", d.proposal.objectives);
  sec(i++, "Fees and payment", `Fees are as stated in the proposal. Payments are due as follows: ${d.estimate.schedule.map((s) => `${s.label} — ${$(s.amountCents)} (${s.trigger})`).join("; ")}. Invoices are due on the terms stated on each invoice.`);
  sec(i++, "Hourly work", d.proposal.billingIncrementNote);
  sec(i++, "Client responsibilities", d.proposal.clientResponsibilities);
  sec(i++, "Exclusions", d.proposal.exclusions);
  sec(i++, "Revisions", d.proposal.revisionPolicy);
  sec(i++, "Additional work and change orders", d.proposal.additionalWorkPolicy);
  sec(i++, "Purchasing", "Furniture and fixtures are ordered only after the client approves each selection in writing. Sales tax applies as required by the project's jurisdiction.");
  sec(i++, "Confidentiality and patient privacy", `${NO_PHI} The client will not provide protected health information to Otherwell.`);
  sec(i++, "Professional limits", "Otherwell does not provide architectural, engineering, code-compliance or regulatory certification services. Those are provided by licensed professionals engaged by the client.");
  signature(L, [{ label: "Client", name: d.acceptance?.name, date: d.acceptance?.date }, { label: "Otherwell Studio" }]);
  return L.finish(`Agreement for proposal ${ref}${d.reviewed ? "" : " · Template: have counsel review before use"}`);
}

/* ───────── Fabrication proposal ───────── */

export interface FabricationPdf {
  studio: string;
  status: string;
  name: string;
  project: string;
  client: string;
  room: string | null;
  contractType: string;
  notes: string;
  designFeeCents: number;
  fabricationPriceCents: number;
  totalCents: number;
  designIntentOnly: boolean;
}

export async function renderFabricationPdf(d: FabricationPdf): Promise<Uint8Array> {
  const mark = d.status === "draft" ? "DRAFT - NOT AN OFFER" : null;
  const L = await Layout.create({ title: "Custom fabrication proposal", ref: d.name }, mark, { title: `Fabrication — ${d.name}`, subject: d.project });
  titleBlock(L, `Custom fabrication · ${d.studio}`, d.name, `${d.project}${d.room ? ` · ${d.room}` : ""} · ${d.client}`, mark);
  if (d.notes) L.para(d.notes);
  const rows: [string, string, boolean?][] = [["Design and detailing fee", $(d.designFeeCents)]];
  if (!d.designIntentOnly) rows.push(["Fabrication, finishing and delivery", $(d.fabricationPriceCents)]);
  rows.push(["Total (before tax)", $(d.designIntentOnly ? d.designFeeCents : d.totalCents), true]);
  totalsBlock(L, rows);
  L.para(d.designIntentOnly
    ? "Otherwell provides design intent drawings only. The client contracts directly with the fabricator, who is responsible for engineering, fabrication and installation."
    : `Contract type: ${d.contractType.replace(/_/g, " ")}. Fabrication begins after written approval and the deposit. Shop drawings require client sign-off before production.`, { size: 8.5, color: BRAND.ink2 });
  signature(L, [{ label: "Client approval" }, { label: "Otherwell Studio" }]);
  return L.finish(`Fabrication proposal · ${d.name}`);
}
