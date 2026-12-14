import type { ClientLine } from "../../src/domain/clientView";
import { formatCents as $, formatHours, formatPpm, ratioPpm } from "../../src/domain/money";
import type { BillingMethod, EstimateInputs, EstimateLine, EstimateResult, RoleCode } from "../../src/domain/types";
import type { ProposalDocument } from "../estimates";
import { BRAND, Layout, type TableRow } from "./layout";

const METHOD_LABEL: Record<BillingMethod, string> = {
  fixed_fee: "Fixed fee",
  hourly_estimated: "Hourly (estimate)",
  actual_hourly: "Hourly, actual time",
  capped_hourly: "Hourly, not to exceed",
  per_room: "Per room",
  per_sqft: "Per sq ft",
  per_deliverable: "Per deliverable",
  merchandise: "Merchandise",
  cost_plus: "Merchandise",
  procurement_fee: "Procurement fee",
  reimbursable: "At cost",
  retainer: "Monthly retainer",
};

const TIER_LABEL: Record<string, string> = { essential: "Essential", enhanced: "Enhanced", comprehensive: "Comprehensive" };

const fmtDate = (iso: string | null) => {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
};

function basis(l: ClientLine): string {
  switch (l.method) {
    case "hourly_estimated":
    case "actual_hourly":
      return `${formatHours(l.hoursCh ?? 0)} h × ${$(l.rateCents ?? 0)}`;
    case "capped_hourly":
      return `${formatHours(l.hoursCh ?? 0)} h × ${$(l.rateCents ?? 0)}; cap ${$(l.capCents ?? 0)}`;
    case "per_room":
      return `${l.quantity} room${l.quantity === 1 ? "" : "s"} × ${$(l.unitPriceCents)}`;
    case "per_sqft":
      return `${l.quantity.toLocaleString("en-US")} sq ft × ${$(l.unitPriceCents)}`;
    case "per_deliverable":
      return `${l.quantity} × ${$(l.unitPriceCents)}`;
    case "retainer":
      return `${l.quantity} mo × ${$(l.unitPriceCents)}`;
    default:
      return METHOD_LABEL[l.method];
  }
}

/** Client-facing proposal. Accepts only the client projection, so internal fields cannot reach it. */
export async function renderProposalPdf(d: ProposalDocument): Promise<Uint8Array> {
  const draft = d.status === "draft";
  const title = d.kind === "preliminary" ? "Preliminary estimate" : "Proposal";
  const ref = `${d.number} rev ${d.versionNumber}`;
  const L = await Layout.create({ title, ref }, draft ? "DRAFT - NOT AN OFFER" : null, {
    title: `${title} ${ref} — ${d.project.name}`,
    subject: `${title} for ${d.client.businessName || d.client.name}`,
  });
  const e = d.estimate;
  const roomName = new Map(e.rooms.map((r) => [r.id, `${r.code} · ${r.name}`]));

  // Cover
  L.space(40);
  L.eyebrow(`${title} · ${d.studioName}`);
  L.text(d.project.name, { font: L.fonts.serif, size: 30, leading: 34 });
  L.space(6);
  L.text(`Prepared for ${d.client.businessName || d.client.name}`, { font: L.fonts.serifItalic, size: 13, color: BRAND.ink2 });
  L.space(26);
  L.keyValues(
    [
      ["Proposal number", d.number],
      ["Revision", String(d.versionNumber)],
      ["Date", fmtDate(d.issuedOn)],
      ["Valid until", draft ? "Set when issued" : fmtDate(d.validUntil)],
      ["Client", d.client.businessName || d.client.name],
      ["Contact", [d.client.contactName, d.client.contactEmail].filter(Boolean).join(" · ")],
      ["Location", d.project.location],
      ["Facility", d.project.facilityType],
      ["Rooms", String(e.rooms.length)],
      ["Total area", `${e.totals.totalSqft.toLocaleString("en-US")} sq ft`],
    ],
    2,
  );
  L.space(14);
  L.rule(BRAND.sage, 0.6);
  L.space(14);
  L.keyValues([
    ["Contract value (before tax)", $(e.totals.contractCents)],
    ["Total including estimated tax", $(e.totals.totalWithTaxCents)],
  ]);

  if (d.proposal.objectives.trim()) {
    L.heading("Project objectives");
    L.para(d.proposal.objectives);
  }

  if (e.rooms.length) {
    L.heading("Rooms and square footage");
    L.table(
      [
        { header: "Ref", width: 0.09 },
        { header: "Room", width: 0.43 },
        { header: "Sq ft", width: 0.12, align: "right" },
        { header: "Notes", width: 0.36 },
      ],
      [
        ...e.rooms.map((r) => ({
          cells: [r.code, r.name, r.sqft.toLocaleString("en-US"), [r.repeatsRoomName ? `Repeats the ${r.repeatsRoomName} layout` : "", r.exclusions ? `Excludes: ${r.exclusions}` : ""].filter(Boolean).join(". ")],
        })),
        { cells: ["", "Total", e.totals.totalSqft.toLocaleString("en-US"), ""], bold: true, rule: true },
      ],
    );
  }

  // Scope of work
  const servicesLines = e.lines.filter((l) => l.category === "professional" || l.category === "procurement");
  if (servicesLines.length) {
    L.heading("Scope of work and professional fees");
    L.para("Project-wide services are provided once for the whole project. Room services are priced for each room; repeated layouts reuse design work while room-specific specification and quantities are verified individually.", { size: 8.6, color: BRAND.ink2 });
    const groups: [string, ClientLine[]][] = [["Project-wide services", servicesLines.filter((l) => !l.roomId)]];
    for (const r of e.rooms) {
      const ls = servicesLines.filter((l) => l.roomId === r.id);
      if (ls.length) groups.push([`${r.code} · ${r.name} (${r.sqft.toLocaleString("en-US")} sq ft)`, ls]);
    }
    for (const [name, ls] of groups) {
      if (!ls.length) continue;
      L.sub(name);
      L.table(
        [
          { header: "Service", width: 0.56 },
          { header: "Basis", width: 0.27 },
          { header: "Amount", width: 0.17, align: "right" },
        ],
        [
          ...ls.map((l) => ({
            cells: [`${l.label}${l.description ? `\n${l.description}` : ""}${l.qualifiedProfessional ? `\nCoordination only: requires a separately qualified ${l.qualifiedProfessional}.` : ""}`, basis(l), $(l.grossCents)],
          })),
          { cells: ["Subtotal", "", $(ls.reduce((a, l) => a + l.grossCents, 0))], bold: true, rule: true },
        ],
      );
    }
  }

  const goods = e.lines.filter((l) => l.category === "merchandise" || l.category === "fabrication");
  if (goods.length) {
    L.heading("Furniture and custom fabrication");
    L.table(
      [
        { header: "Item", width: 0.4 },
        { header: "Room", width: 0.2 },
        { header: "Qty", width: 0.08, align: "right" },
        { header: "Unit price", width: 0.15, align: "right" },
        { header: "Amount", width: 0.17, align: "right" },
      ],
      [
        ...goods.map((l) => ({ cells: [`${l.label}${l.description ? `\n${l.description}` : ""}`, l.roomId ? roomName.get(l.roomId) ?? "" : "Project", String(l.quantity), $(l.unitPriceCents), $(l.grossCents)] })),
        { cells: ["Subtotal", "", "", "", $(goods.reduce((a, l) => a + l.grossCents, 0))], bold: true, rule: true },
      ],
    );
    L.para("Purchases are placed only after your written approval of each selection. Prices exclude sales tax, which is shown in the summary.", { size: 8.4, color: BRAND.ink2 });
  }

  if (e.clientDirectLines.length) {
    L.heading("Furniture purchased directly by the client");
    L.para("These items are purchased by you directly from the vendor. They are listed as a budget for planning only and are not part of the Otherwell contract.", { size: 8.6, color: BRAND.ink2 });
    L.table(
      [
        { header: "Item", width: 0.48 },
        { header: "Room", width: 0.2 },
        { header: "Qty", width: 0.1, align: "right" },
        { header: "Budget", width: 0.22, align: "right" },
      ],
      [
        ...e.clientDirectLines.map((l) => ({ cells: [l.label, l.roomId ? roomName.get(l.roomId) ?? "" : "Project", String(l.quantity), $(l.grossCents)], muted: true })),
        { cells: ["Budget total (not included)", "", "", $(e.totals.clientDirectBudgetCents)], bold: true, rule: true },
      ],
    );
  }

  const pass = e.lines.filter((l) => l.category === "reimbursable" || l.category === "allowance");
  if (pass.length) {
    L.heading("Reimbursable expenses and allowances");
    L.table(
      [
        { header: "Item", width: 0.6 },
        { header: "Basis", width: 0.2 },
        { header: "Estimate", width: 0.2, align: "right" },
      ],
      pass.map((l) => ({ cells: [`${l.label}${l.description ? `\n${l.description}` : ""}`, l.category === "allowance" ? "Allowance, billed as used" : "At cost, with receipts", $(l.grossCents)] })),
    );
  }

  if (e.optionalLines.length) {
    L.heading("Optional additions");
    L.para("Not included in the totals. Any option can be added by written approval.", { size: 8.6, color: BRAND.ink2 });
    L.table(
      [
        { header: "Option", width: 0.58 },
        { header: "Basis", width: 0.24 },
        { header: "Amount", width: 0.18, align: "right" },
      ],
      e.optionalLines.map((l) => ({ cells: [`${l.label}${l.roomId ? ` (${roomName.get(l.roomId)})` : ""}${l.description ? `\n${l.description}` : ""}`, basis(l), $(l.grossCents)] })),
    );
  }

  // Summary — every figure comes from the same snapshot totals.
  L.heading("Investment summary");
  const t = e.totals;
  const sum = (ls: ClientLine[]) => ls.reduce((a, l) => a + l.grossCents, 0);
  const rows: TableRow[] = [
    { cells: ["Professional services", $(sum(servicesLines))] },
  ];
  if (goods.length) rows.push({ cells: ["Furniture and fabrication", $(sum(goods))] });
  if (t.reimbursableCents) rows.push({ cells: ["Reimbursable expenses (estimated)", $(t.reimbursableCents)] });
  if (t.allowanceCents) rows.push({ cells: ["Allowances", $(t.allowanceCents)] });
  if (t.discountCents) rows.push({ cells: ["Less discounts", `-${$(t.discountCents)}`] });
  rows.push({ cells: ["Contract value before tax", $(t.contractCents)], bold: true, rule: true });
  rows.push({
    cells: [
      d.taxProfile ? `Estimated sales tax — ${d.taxProfile.jurisdiction} (${formatPpm(d.taxProfile.ratePpm, 3)} on taxable items)` : "Sales tax (jurisdiction to be confirmed)",
      $(t.taxCents),
    ],
  });
  rows.push({ cells: ["Total", $(t.totalWithTaxCents)], bold: true, rule: true, shade: true });
  L.table([{ header: "Summary", width: 0.75 }, { header: "Amount", width: 0.25, align: "right" }], rows, { size: 9.4 });

  if (d.tiers) {
    L.sub("Scope options");
    L.para("Each option includes progressively more deliverables. Unit rates are identical across options.", { size: 8.6, color: BRAND.ink2 });
    L.table(
      [{ header: "Option", width: 0.7 }, { header: "Contract before tax", width: 0.3, align: "right" }],
      d.tiers.map((x) => ({ cells: [TIER_LABEL[x.tier] ?? x.tier, $(x.contractCents)] })),
    );
  }

  if (e.schedule.length) {
    L.heading("Payment schedule");
    L.table(
      [
        { header: "Installment", width: 0.36 },
        { header: "Due", width: 0.34 },
        { header: "Share", width: 0.12, align: "right" },
        { header: "Amount", width: 0.18, align: "right" },
      ],
      [
        ...e.schedule.map((s) => ({ cells: [`${s.label}${s.basis === "goods" ? " (furniture)" : ""}`, s.trigger, formatPpm(s.sharePpm, 0), $(s.amountCents)] })),
        { cells: ["Scheduled total", "", "", $(e.schedule.reduce((a, s) => a + s.amountCents, 0))], bold: true, rule: true },
      ],
    );
    L.para("Installments include applicable tax. Reimbursable expenses and allowances are invoiced as incurred.", { size: 8.4, color: BRAND.ink2 });
  }

  L.heading("Terms of this proposal");
  const terms: [string, string][] = [
    ["Client responsibilities", d.proposal.clientResponsibilities],
    ["Exclusions", d.proposal.exclusions],
    ["Revisions", d.proposal.revisionPolicy],
    ["Additional work", d.proposal.additionalWorkPolicy],
    ["Billing increments", d.proposal.billingIncrementNote],
  ];
  for (const [k, v] of terms) {
    if (!v.trim()) continue;
    L.sub(k);
    L.para(v);
  }

  L.heading("Acceptance");
  L.para(
    draft
      ? "This is a draft for discussion and is not an offer."
      : `This proposal may be accepted online through the secure link provided by Otherwell Studio before ${fmtDate(d.validUntil)}, or by signing below. Acceptance applies to proposal ${d.number}, revision ${d.versionNumber}, exactly as issued.`,
  );
  L.space(18);
  L.ensure(90);
  const col = L.width / 2 - 12;
  const top = L.y;
  for (const [i, label] of ["Client name and title", "Signature and date"].entries()) {
    const x = L.left + i * (col + 24);
    L.page.drawLine({ start: { x, y: top - 34 }, end: { x: x + col, y: top - 34 }, thickness: 0.6, color: BRAND.forest });
    L.page.drawText(label, { x, y: top - 46, size: 7.5, font: L.fonts.sans, color: BRAND.ink2 });
  }
  L.y = top - 64;
  L.para("An online acceptance records the name, email, date, document version and a fingerprint of the document. It is not represented as satisfying every legal signature requirement; where a qualified electronic signature is required, one will be arranged.", { size: 7.6, color: BRAND.ink2 });

  return L.finish(`${d.studioName} · ${d.number} rev ${d.versionNumber}${draft ? " · DRAFT" : ""}`);
}

const ROLE_LABEL: Record<RoleCode, string> = {
  principal: "Principal design",
  clinical: "Clinical / operational",
  designer: "Interior designer",
  technical: "Technical / visualization",
  pm: "Project management",
  procurement: "Procurement",
  junior: "Junior designer",
};

/** Internal profitability report — owner / financial admin only. */
export async function renderInternalReportPdf(meta: { number: string; versionNumber: number; projectName: string; status: string }, inputs: EstimateInputs, r: EstimateResult): Promise<Uint8Array> {
  const ref = `${meta.number} rev ${meta.versionNumber}`;
  const L = await Layout.create({ title: "Internal profitability report", ref }, "CONFIDENTIAL", {
    title: `Internal profitability — ${ref}`,
    subject: "Confidential: internal costs and margins",
  });
  const t = r.totals;
  const roomName = new Map(inputs.rooms.map((x) => [x.id, x.name]));
  L.space(10);
  L.eyebrow("Confidential · internal only");
  L.text(meta.projectName, { font: L.fonts.serif, size: 24, leading: 28 });
  L.text(`Status: ${meta.status}. Projected contribution is not net company profit.`, { font: L.fonts.serifItalic, size: 11, color: BRAND.ink2 });
  L.space(16);
  L.keyValues(
    [
      ["Contract value (excl. tax)", $(t.contractCents)],
      ["Tax collected (not revenue)", $(t.taxCents)],
      ["Professional services revenue", $(t.services.revenueCents)],
      ["Services contribution", `${$(t.services.contributionCents)} (${formatPpm(t.services.marginPpm)})`],
      ["Goods revenue", $(t.goods.revenueCents)],
      ["Goods contribution", `${$(t.goods.contributionCents)} (${formatPpm(t.goods.marginPpm)})`],
      ["Direct labor cost", $(t.laborCostCents)],
      ["Allocated overhead", $(t.overheadCents)],
      ["Vendor costs", $(t.vendorCostCents)],
      ["Effective hourly rate", t.effectiveHourlyCents === null ? "—" : $(t.effectiveHourlyCents)],
      ["Fee per sq ft (benchmark)", t.feePerSqftCents === null ? "—" : $(t.feePerSqftCents)],
      ["Estimated hours", formatHours(t.totalHoursCh)],
      ["Break-even services price", $(t.breakEvenServicesCents)],
      ["Minimum sustainable price", `${$(t.minimumSustainableCents)} (${formatPpm(inputs.settings.restrictedMarginPpm, 0)})`],
      ["Target-margin price", `${$(t.targetPriceCents)} (${formatPpm(inputs.settings.targetMarginPpm, 0)})`],
      ["Discount headroom at target", $(t.discountHeadroomCents)],
    ],
    2,
  );
  if (r.approvalReasons.length) {
    L.heading("Owner approval required");
    for (const a of r.approvalReasons) L.para(`• ${a}`, { color: BRAND.alert });
  }
  const notable = r.issues.filter((i) => i.level !== "info");
  if (notable.length) {
    L.heading("Open issues");
    L.table([{ header: "Level", width: 0.14 }, { header: "Issue", width: 0.86 }], notable.map((i) => ({ cells: [i.level, i.message] })));
  }
  L.heading("Hours by role");
  L.table(
    [{ header: "Role", width: 0.6 }, { header: "Hours", width: 0.4, align: "right" }],
    Object.entries(t.hoursByRole).map(([k, v]) => ({ cells: [ROLE_LABEL[k as RoleCode] ?? k, formatHours(v ?? 0)] })),
  );
  L.heading("Line economics");
  const line = (l: EstimateLine) => {
    const contribution = l.netCents - l.laborCostCents - l.vendorCostCents - l.overheadCents;
    return {
      cells: [
        `${l.label}${l.roomId ? `\n${roomName.get(l.roomId) ?? ""}` : ""}`,
        METHOD_LABEL[l.method],
        l.hoursCh ? formatHours(l.hoursCh) : "",
        $(l.netCents),
        $(l.laborCostCents + l.overheadCents + l.vendorCostCents),
        $(contribution),
        l.bucket === "pass_through" ? "pass-through" : formatPpm(ratioPpm(contribution, l.netCents)),
      ],
    };
  };
  L.table(
    [
      { header: "Line", width: 0.31 },
      { header: "Method", width: 0.15 },
      { header: "Hours", width: 0.08, align: "right" },
      { header: "Revenue", width: 0.12, align: "right" },
      { header: "Cost", width: 0.12, align: "right" },
      { header: "Contrib.", width: 0.12, align: "right" },
      { header: "Margin", width: 0.1, align: "right" },
    ],
    [...r.lines.map(line), { cells: ["Total", "", formatHours(t.totalHoursCh), $(t.contractCents), $(t.laborCostCents + t.overheadCents + t.vendorCostCents), $(t.blended.contributionCents), formatPpm(t.blended.marginPpm)], bold: true, rule: true }],
    { size: 7.8 },
  );
  L.para("Contribution = revenue − direct labor − allocated overhead − vendor cost. Services and goods margins are reported separately; the blended total is for reference only. This is an operational estimate, not an accounting statement.", { size: 7.8, color: BRAND.ink2 });
  return L.finish(`CONFIDENTIAL · ${ref}`);
}
