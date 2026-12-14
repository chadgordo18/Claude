import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { projectSelections, roomFromTemplate, selectionsForRoom } from "../src/domain/builders";
import { toClientEstimate } from "../src/domain/clientView";
import { computeEstimate } from "../src/domain/estimate";
import { formatCents } from "../src/domain/money";
import { DEFAULT_ROOM_TEMPLATES, DEFAULT_SERVICES } from "../src/seed/catalog";
import { DEFAULT_PROPOSAL_TEXT, type ProposalDocument } from "../server/estimates";
import { renderInternalReportPdf, renderProposalPdf } from "../server/pdf/documents";
import { catalog, mkInputs } from "./helpers";

let hasPdftotext = true;
try {
  execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
} catch {
  hasPdftotext = false;
}

function pdfText(bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owpdf-"));
  const f = path.join(dir, "doc.pdf");
  fs.writeFileSync(f, bytes);
  const out = execFileSync("pdftotext", ["-layout", f, "-"]).toString();
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

let seq = 0;
const id = () => `id-${++seq}`;

function bigEstimate() {
  const rooms = [];
  const selections = [];
  for (let i = 0; i < 40; i++) {
    const tpl = DEFAULT_ROOM_TEMPLATES[i % DEFAULT_ROOM_TEMPLATES.length]!;
    const r = roomFromTemplate(tpl, i + 1, id);
    r.exclusions = i % 5 === 0 ? "Medical gas, nurse call and any equipment requiring licensed installation are excluded from this room's scope and remain with the client's contractors." : "";
    rooms.push(r);
    selections.push(...selectionsForRoom(r, tpl, DEFAULT_SERVICES, id));
  }
  selections.push(...projectSelections(DEFAULT_SERVICES, "comprehensive", id));
  const inputs = mkInputs({
    rooms,
    selections,
    customLines: [
      { id: id(), kind: "merchandise", label: "Treatment recliner — “Haven” model with long product description that must wrap neatly across several lines in the furniture table", description: "", roomId: rooms[3]!.id, quantity: 12, unitCostCents: 285_000, markupPpm: 250_000, purchasingModel: "studio_resale", taxClass: "merchandise", tier: "essential", optional: false },
    ],
    discounts: [{ id: id(), reason: "multi_location", scope: "project", targetId: null, kind: "percent", valuePpm: 75_000, note: "", appliesToGoods: false }],
  });
  const result = computeEstimate(inputs, catalog);
  const doc: ProposalDocument = {
    kind: "proposal",
    studioName: "Otherwell Studio",
    number: "EST-2026-0042",
    versionNumber: 3,
    status: "submitted",
    issuedOn: "2026-12-14",
    validUntil: "2027-01-13",
    client: { name: "Stillwater", businessName: "Stillwater Wellness", contactName: "Dana Rivera", contactEmail: "dana@example.invalid" },
    project: { name: "Forty-room flagship", location: "Pasadena, CA", facilityType: "Wellness clinic" },
    proposal: { ...DEFAULT_PROPOSAL_TEXT, objectives: "A calm, private environment. ".repeat(30) },
    taxProfile: inputs.taxProfile && { name: inputs.taxProfile.name, jurisdiction: inputs.taxProfile.jurisdiction, ratePpm: inputs.taxProfile.ratePpm },
    estimate: toClientEstimate(result, rooms),
    tiers: null,
  };
  return { inputs, result, doc };
}

describe.skipIf(!hasPdftotext)("Acceptance 17 — long multi-page PDF with consistent totals", () => {
  const { inputs, result, doc } = bigEstimate();

  it("renders a genuine multi-page text PDF whose totals match the snapshot", async () => {
    const bytes = await renderProposalPdf(doc);
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const text = pdfText(bytes);
    const pages = text.split("\f").filter((p) => p.trim());
    expect(pages.length).toBeGreaterThan(8);
    expect(text).toContain(`Page 1 of ${pages.length}`);
    expect(text).toContain(`Page ${pages.length} of ${pages.length}`);
    // Repeated table headers on continuation pages
    const withServiceHeader = pages.filter((p) => /SERVICE\s+BASIS\s+AMOUNT/.test(p)).length;
    expect(withServiceHeader).toBeGreaterThan(3);
    // Every page carries the running header
    expect(pages.every((p) => p.includes("EST-2026-0042 rev 3"))).toBe(true);
    // Totals are the snapshot's totals
    const contract = formatCents(result.totals.contractCents);
    const total = formatCents(result.totals.totalWithTaxCents);
    expect(text).toMatch(new RegExp(`Contract value before tax\\s+${contract.replace(/[$.]/g, "\\$&")}`));
    expect(text).toMatch(new RegExp(`Total\\s+${total.replace(/[$.]/g, "\\$&")}`));
    // Schedule reconciles to the cent in the document itself
    const sched = result.schedule.reduce((a, s) => a + s.amountCents, 0);
    expect(text).toContain(`Scheduled total`);
    expect(text).toContain(formatCents(sched));
    // Smart quotes from user text survive in WinAnsi
    expect(text).toContain("“Haven”");
  });

  it("never prints internal costs or margins in the client document", async () => {
    const text = pdfText(await renderProposalPdf(doc));
    expect(text).not.toMatch(/margin|contribution|labor cost|overhead|break-even/i);
    expect(text).not.toContain("$2,850.00"); // recliner acquisition cost
    expect(text).not.toContain("$45.00"); // designer internal cost rate
  });

  it("renders the confidential internal report with the same totals", async () => {
    const text = pdfText(await renderInternalReportPdf({ number: "EST-2026-0042", versionNumber: 3, projectName: "Forty-room flagship", status: "submitted" }, inputs, result));
    expect(text).toContain("CONFIDENTIAL");
    expect(text).toContain(formatCents(result.totals.contractCents));
    expect(text).toContain("not net company profit");
  });

  it("marks drafts as not an offer", async () => {
    const text = pdfText(await renderProposalPdf({ ...doc, status: "draft" }));
    expect(text).toContain("DRAFT");
    expect(text).toContain("not an offer");
  });
});
