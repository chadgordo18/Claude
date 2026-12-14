import { describe, expect, it } from "vitest";
import {
  agingBucket,
  allocateFreight,
  applyCap,
  billableHours,
  budgetThresholdReached,
  changeOrderSummary,
  computeInvoiceTax,
  scheduleAmounts,
  secondsToCh,
  splitMilestone,
} from "../src/domain/billing";
import { billingSourceOf } from "../src/domain/billingRules";
import { computeFabrication, type FabInputs } from "../src/domain/fabrication";

describe("time", () => {
  it("converts seconds to centi-hours without losing time", () => {
    expect(secondsToCh(0)).toBe(0);
    expect(secondsToCh(36)).toBe(1);
    expect(secondsToCh(3600)).toBe(100);
    expect(secondsToCh(4200)).toBe(117); // 70 min
  });

  it("rounds only client-billable hours, to the disclosed increment", () => {
    expect(billableHours(117, 25, "nearest")).toBe(125);
    expect(billableHours(110, 25, "nearest")).toBe(100);
    expect(billableHours(113, 25, "nearest")).toBe(125); // half rounds up
    expect(billableHours(101, 25, "up")).toBe(125);
    expect(billableHours(117, 25, "none")).toBe(117);
    expect(billableHours(100, 25, "up")).toBe(100);
  });

  it("reports the highest budget threshold reached", () => {
    expect(budgetThresholdReached(700, 1000)).toBeNull();
    expect(budgetThresholdReached(750, 1000)).toBe(750_000);
    expect(budgetThresholdReached(950, 1000)).toBe(900_000);
    expect(budgetThresholdReached(1200, 1000)).toBe(1_000_000);
    expect(budgetThresholdReached(1, 0)).toBe(1_000_000);
  });

  it("applies an hourly cap across entries in order, splitting the entry that crosses it", () => {
    const r = applyCap([{ id: "a", ch: 600 }, { id: "b", ch: 600 }, { id: "c", ch: 100 }], 1000, 0);
    expect(r).toEqual([
      { id: "a", billableCh: 600, overCapCh: 0 },
      { id: "b", billableCh: 400, overCapCh: 200 },
      { id: "c", billableCh: 0, overCapCh: 100 },
    ]);
    expect(applyCap([{ id: "a", ch: 300 }], 1000, 900)[0]).toEqual({ id: "a", billableCh: 100, overCapCh: 200 });
    expect(applyCap([{ id: "a", ch: 300 }], null, 5000)[0]!.billableCh).toBe(300);
  });
});

describe("payment schedule", () => {
  const lines = [
    { contractLineId: "a", contractCents: 333_33 },
    { contractLineId: "b", contractCents: 666_67 },
    { contractLineId: "c", contractCents: 1 },
  ];
  it("splits a milestone exactly by contract weight", () => {
    const parts = splitMilestone(lines, 300_00, false, new Map());
    expect(parts.reduce((a, p) => a + p.amountCents, 0)).toBe(300_00);
  });
  it("final milestone bills each line's remaining balance, reconciling to the cent", () => {
    const billed = new Map<string, number>();
    for (const amt of scheduleAmounts(100_001, [300_000, 400_000]).slice(0, 1)) {
      for (const p of splitMilestone(lines, amt, false, billed)) billed.set(p.contractLineId, (billed.get(p.contractLineId) ?? 0) + p.amountCents);
    }
    const final = splitMilestone(lines, 0, true, billed);
    for (const l of lines) expect((billed.get(l.contractLineId) ?? 0) + final.find((f) => f.contractLineId === l.contractLineId)!.amountCents).toBe(l.contractCents);
  });
  it("schedule amounts always sum to the total", () => {
    const a = scheduleAmounts(1_000_01, [333_333, 333_333, 333_334]);
    expect(a.reduce((x, y) => x + y, 0)).toBe(1_000_01);
  });
  it("routes each billing method to exactly one source", () => {
    expect(billingSourceOf("fixed_fee", "services")).toBe("schedule");
    expect(billingSourceOf("capped_hourly", "services")).toBe("time");
    expect(billingSourceOf("actual_hourly", "services")).toBe("time");
    expect(billingSourceOf("retainer", "services")).toBe("retainer");
    expect(billingSourceOf("reimbursable", "pass_through")).toBe("expense");
    expect(billingSourceOf("merchandise", "goods")).toBe("schedule");
  });
});

describe("invoice tax", () => {
  const profile = { ratePpm: 92_500, taxableClasses: ["merchandise", "fabrication"] as const, exempt: false };
  it("taxes only the taxable base and allocates tax exactly to lines", () => {
    const r = computeInvoiceTax(
      [
        { amountCents: 100_00, taxClass: "professional_service" },
        { amountCents: 333_33, taxClass: "merchandise" },
        { amountCents: 333_33, taxClass: "fabrication" },
      ],
      { ...profile, taxableClasses: [...profile.taxableClasses] },
    );
    expect(r.taxableBaseCents).toBe(666_66);
    expect(r.taxCents).toBe(61_67); // 666.66 × 9.25% = 61.666 → 61.67
    expect(r.lineTaxCents[0]).toBe(0);
    expect(r.lineTaxCents.reduce((a, b) => a + b, 0)).toBe(r.taxCents);
    expect(r.totalCents).toBe(100_00 + 666_66 + 61_67);
  });
  it("exempt invoices carry no tax; unclassified lines block issuing", () => {
    expect(computeInvoiceTax([{ amountCents: 1000, taxClass: "merchandise" }], { ...profile, taxableClasses: ["merchandise"], exempt: true }).taxCents).toBe(0);
    expect(computeInvoiceTax([{ amountCents: 1000, taxClass: "unclassified" }], null).blocking).toHaveLength(1);
  });
  it("credit lines reduce the taxable base", () => {
    const r = computeInvoiceTax([{ amountCents: 1000_00, taxClass: "merchandise" }, { amountCents: -200_00, taxClass: "merchandise" }], { ...profile, taxableClasses: ["merchandise"] });
    expect(r.taxableBaseCents).toBe(800_00);
    expect(r.taxCents).toBe(74_00);
  });
});

describe("change orders, freight, aging", () => {
  it("summarizes original, modification and revised contract", () => {
    expect(changeOrderSummary(10_000_00, [1_500_00, -200_00])).toEqual({ originalContractCents: 10_000_00, modificationCents: 1_300_00, revisedContractCents: 11_300_00 });
  });
  it("allocates freight exactly by extended cost", () => {
    const f = allocateFreight(100_00, [1, 1, 1]);
    expect(f.reduce((a, b) => a + b, 0)).toBe(100_00);
    expect(allocateFreight(50_00, [0, 0])).toEqual([25_00, 25_00]);
  });
  it("buckets receivables by days past due", () => {
    expect(agingBucket("2026-12-14", "2026-12-14")).toBe("current");
    expect(agingBucket("2026-12-01", "2026-12-14")).toBe("1-30");
    expect(agingBucket("2026-10-01", "2026-12-14")).toBe("61-90");
    expect(agingBucket("2026-01-01", "2026-12-14")).toBe("90+");
  });
});

describe("Acceptance — custom fabrication estimator", () => {
  const base: FabInputs = {
    components: [
      { id: "d", kind: "design_hours", label: "Design", quantity: 1, unitCostCents: 0, hoursCh: 800, rateCents: 175_00, costRateCents: 60_00 },
      { id: "m", kind: "materials", label: "Walnut", quantity: 1, unitCostCents: 1_200_00 },
      { id: "l", kind: "fabrication_labor", label: "Shop labor", quantity: 1, unitCostCents: 2_000_00 },
      { id: "h", kind: "hardware", label: "Hardware", quantity: 4, unitCostCents: 25_00 },
      { id: "f", kind: "freight", label: "Freight", quantity: 1, unitCostCents: 300_00 },
    ],
    wastePpm: 100_000,
    warrantyPpm: 20_000,
    contingencyPpm: 100_000,
    markupPpm: 300_000,
    quoteIncludesLaborAndMaterials: false,
    contractType: "fixed_price",
  };
  it("keeps the design fee separate from goods and builds the client price step by step", () => {
    const r = computeFabrication(base);
    expect(r.designFeeCents).toBe(1_400_00);
    expect(r.designCostCents).toBe(480_00);
    expect(r.wasteCents).toBe(120_00);
    expect(r.directCostCents).toBe(1_200_00 + 120_00 + 2_000_00 + 100_00 + 300_00);
    expect(r.warrantyCents).toBe(74_40);
    expect(r.contingencyCents).toBe(379_44);
    expect(r.markupCents).toBe(1_252_15);
    expect(r.clientPriceCents).toBe(r.directCostCents + r.warrantyCents + r.contingencyCents + r.markupCents);
  });
  it("does not double count labor and materials included in a subcontractor quote", () => {
    const r = computeFabrication({
      ...base,
      quoteIncludesLaborAndMaterials: true,
      components: [...base.components, { id: "q", kind: "subcontractor_quote", label: "Millwork shop", quantity: 1, unitCostCents: 3_000_00 }],
    });
    expect(r.lines.filter((l) => !l.included).map((l) => l.id).sort()).toEqual(["l", "m"]);
    expect(r.wasteCents).toBe(0);
    expect(r.directCostCents).toBe(3_000_00 + 100_00 + 300_00);
    expect(r.warnings.some((w) => /already includes labor and materials/.test(w))).toBe(true);
  });
});
