import { describe, expect, it } from "vitest";
import { findForbiddenKeys, toClientEstimate } from "../src/domain/clientView";
import { computeEstimate, computeScenarios, hasBlockingIssues } from "../src/domain/estimate";
import { suggestHours } from "../src/domain/hours";
import { canonicalJson, makeSnapshot, type EstimateSnapshot } from "../src/domain/snapshot";
import type { CustomLine, Discount } from "../src/domain/types";
import { DEFAULT_RATE_CARD, DEFAULT_SERVICES, DEFAULT_SETTINGS } from "../src/seed/catalog";
import { catalog, mkInputs, mkRoom, nextId, sel, svcId } from "./helpers";

const lineFor = (r: ReturnType<typeof computeEstimate>, code: string, roomId: string | null) =>
  r.lines.find((l) => l.serviceCode === code && l.roomId === roomId)!;

const goods = (p: Partial<CustomLine>): CustomLine => ({
  id: nextId(),
  kind: "merchandise",
  label: "Lounge chair",
  description: "",
  roomId: null,
  quantity: 1,
  unitCostCents: 0,
  taxClass: "merchandise",
  tier: "essential",
  optional: false,
  ...p,
});

describe("hour suggestion", () => {
  it("shows its work and matches the documented formula", () => {
    const t = DEFAULT_SERVICES.find((s) => s.code === "DES-PLAN")!;
    const s = suggestHours(t, {
      sqft: 600, rooms: 1, deliverables: 0, complexity: "standard", complexityPpm: 1_000_000,
      revisionRounds: 2, repeated: false, incrementCh: 25,
    });
    // 0.5 baseline + 600×4/1000=2.4 area + 1.5 room + 2×1 revisions = 6.4 h → 6.5 h
    expect(s.hoursCh).toBe(650);
    expect(s.reasons.join(" ")).toContain("per 1,000 sq ft");
    expect(s.breakdown.reduce((a, b) => a + b.ch, 0)).toBe(650);
  });

  it("applies complexity only to the variable part of sensitive tasks", () => {
    const t = DEFAULT_SERVICES.find((s) => s.code === "DES-PLAN")!;
    const base = { sqft: 600, rooms: 1, deliverables: 0, revisionRounds: 0, repeated: false, incrementCh: 1 } as const;
    const std = suggestHours(t, { ...base, complexity: "standard", complexityPpm: 1_000_000 }).hoursCh;
    const cx = suggestHours(t, { ...base, complexity: "complex", complexityPpm: 1_300_000 }).hoursCh;
    // variable = 240 + 150 = 390; +30% = 117; baseline 50 untouched
    expect(std).toBe(440);
    expect(cx).toBe(440 + 117);
    const insensitive = DEFAULT_SERVICES.find((s) => s.code === "DES-FINISH")!;
    expect(suggestHours(insensitive, { ...base, complexity: "complex", complexityPpm: 1_300_000 }).hoursCh)
      .toBe(suggestHours(insensitive, { ...base, complexity: "standard", complexityPpm: 1_000_000 }).hoursCh);
  });
});

describe("Acceptance 1 — one 600 sq ft room vs three distinct 200 sq ft rooms", () => {
  const one = mkInputs({
    rooms: [mkRoom({ id: "big", sqft: 600 })],
    selections: [sel("DIS-CONSULT", null), sel("DES-PLAN", "big")],
  });
  const three = mkInputs({
    rooms: ["a", "b", "c"].map((id) => mkRoom({ id, sqft: 200 })),
    selections: [sel("DIS-CONSULT", null), ...["a", "b", "c"].map((id) => sel("DES-PLAN", id))],
  });
  const r1 = computeEstimate(one, catalog);
  const r3 = computeEstimate(three, catalog);

  it("charges the same area-dependent hours", () => {
    const area = (r: typeof r1) =>
      r.lines.flatMap((l) => l.breakdown).filter((b) => b.label.startsWith("Area")).reduce((a, b) => a + b.ch, 0);
    expect(area(r1)).toBe(area(r3));
  });

  it("charges more for three distinct rooms because each has its own room effort", () => {
    const plan1 = lineFor(r1, "DES-PLAN", "big").hoursCh;
    const plan3 = ["a", "b", "c"].reduce((a, id) => a + lineFor(r3, "DES-PLAN", id).hoursCh, 0);
    expect(plan1).toBe(650);
    expect(plan3).toBe(3 * 475);
    expect(r3.totals.contractCents).toBeGreaterThan(r1.totals.contractCents);
  });

  it("charges project-wide discovery exactly once in both", () => {
    expect(r1.lines.filter((l) => l.serviceCode === "DIS-CONSULT")).toHaveLength(1);
    expect(r3.lines.filter((l) => l.serviceCode === "DIS-CONSULT")).toHaveLength(1);
    expect(lineFor(r1, "DIS-CONSULT", null).grossCents).toBe(lineFor(r3, "DIS-CONSULT", null).grossCents);
  });
});

describe("Acceptance 2 — three identical treatment rooms sharing design effort", () => {
  const rooms = [
    mkRoom({ id: "k1", sqft: 180, complexity: "complex" }),
    mkRoom({ id: "k2", sqft: 180, complexity: "complex", repeatOfRoomId: "k1" }),
    mkRoom({ id: "k3", sqft: 180, complexity: "complex", repeatOfRoomId: "k1" }),
  ];
  const codes = ["DES-CONCEPT", "DES-PLAN", "DES-FINISH", "DOC-FURNSCHED"];
  const r = computeEstimate(
    mkInputs({ rooms, selections: rooms.flatMap((rm) => codes.map((c) => sel(c, rm.id))) }),
    catalog,
  );

  it("reduces concept development on repeated rooms", () => {
    const orig = lineFor(r, "DES-CONCEPT", "k1").hoursCh;
    const rep = lineFor(r, "DES-CONCEPT", "k2").hoursCh;
    expect(rep).toBeLessThan(orig * 0.35);
    expect(rep).toBeGreaterThan(0);
    expect(lineFor(r, "DES-CONCEPT", "k2").reasons.join(" ")).toContain("repeated layout reuses");
  });

  it("keeps room-specific specification and furniture quantities at full effort", () => {
    for (const code of ["DES-FINISH", "DOC-FURNSCHED"]) {
      expect(lineFor(r, code, "k2").hoursCh).toBe(lineFor(r, code, "k1").hoursCh);
      expect(lineFor(r, code, "k3").hoursCh).toBe(lineFor(r, code, "k1").hoursCh);
    }
  });

  it("rejects chained or missing repeat references", () => {
    const bad = computeEstimate(
      mkInputs({ rooms: [...rooms, mkRoom({ id: "k4", sqft: 180, repeatOfRoomId: "k2" })] }),
      catalog,
    );
    expect(bad.issues.map((i) => i.code)).toContain("ROOM_REPEAT_CHAIN");
  });
});

describe("Acceptance 3 — multiple rooms share one project-wide discovery fee", () => {
  it("does not scale discovery consultation by room count", () => {
    const mk = (count: number) =>
      computeEstimate(
        mkInputs({
          rooms: Array.from({ length: count }, (_, i) => mkRoom({ id: `r${i}`, sqft: 150 })),
          selections: [sel("DIS-CONSULT", null)],
        }),
        catalog,
      );
    expect(mk(1).totals.contractCents).toBe(mk(12).totals.contractCents);
  });

  it("refuses to charge a project-wide service twice or per room", () => {
    const r = computeEstimate(
      mkInputs({
        rooms: [mkRoom({ id: "a", sqft: 100 })],
        selections: [sel("DIS-CONSULT", null), sel("DIS-CONSULT", null), sel("DIS-BRAND", "a")],
      }),
      catalog,
    );
    const codes = r.issues.map((i) => i.code);
    expect(codes).toContain("DUPLICATE_SERVICE");
    expect(codes).toContain("SCOPE_MISMATCH");
    expect(hasBlockingIssues(r)).toBe(true);
    expect(r.lines.filter((l) => l.serviceCode === "DIS-BRAND")).toHaveLength(0);
  });
});

describe("Billing methods at line level", () => {
  const rooms = [mkRoom({ id: "a", sqft: 400 })];

  it("fixed fee uses the agreed amount; labor cost still tracked from hours", () => {
    const r = computeEstimate(
      mkInputs({ rooms, selections: [sel("DES-PLAN", "a", { billing: { method: "fixed_fee", fixedFeeCents: 50_000 } })] }),
      catalog,
    );
    const l = r.lines[0]!;
    expect(l.grossCents).toBe(50_000);
    expect(l.laborCostCents).toBe(Math.round((l.hoursCh * 4500) / 100));
  });

  it("capped hourly bills no more than the cap and warns", () => {
    const r = computeEstimate(
      mkInputs({ rooms, selections: [sel("DES-PLAN", "a", { billing: { method: "capped_hourly", capCh: 200 } })] }),
      catalog,
    );
    expect(r.lines[0]!.grossCents).toBe(2 * 13_500);
    expect(r.lines[0]!.capCents).toBe(27_000);
    expect(r.issues.map((i) => i.code)).toContain("ESTIMATE_EXCEEDS_CAP");
  });

  it("per sq ft, per room and per deliverable multiply unit × quantity", () => {
    const r = computeEstimate(
      mkInputs({
        rooms,
        selections: [
          sel("DES-PLAN", "a", { billing: { method: "per_sqft", unitPriceCents: 450 } }),
          sel("DOC-3D", "a", { deliverables: 3, billing: { method: "per_deliverable", unitPriceCents: 60_000 } }),
          sel("DES-PALETTE", null, { billing: { method: "per_room", unitPriceCents: 25_000 } }),
        ],
      }),
      catalog,
    );
    expect(r.lines.map((l) => l.grossCents)).toEqual([400 * 450, 180_000, 25_000]);
  });

  it("an hour override requires a reason", () => {
    const r = computeEstimate(mkInputs({ rooms, selections: [sel("DES-PLAN", "a", { hoursOverrideCh: 1000 })] }), catalog);
    expect(r.issues.map((i) => i.code)).toContain("OVERRIDE_REASON_REQUIRED");
    expect(r.lines[0]!.hoursCh).toBe(1000);
  });
});

describe("Acceptance 8/9/10 — furniture purchasing models (estimate level)", () => {
  it("8: client-direct furniture is a budget, not Otherwell revenue", () => {
    const r = computeEstimate(
      mkInputs({ customLines: [goods({ quantity: 4, unitCostCents: 80_000, unitPriceCents: 80_000, purchasingModel: "client_direct" })] }),
      catalog,
    );
    expect(r.totals.contractCents).toBe(0);
    expect(r.totals.goodsRevenueCents).toBe(0);
    expect(r.totals.taxCents).toBe(0);
    expect(r.totals.clientDirectBudgetCents).toBe(320_000);
  });

  it("9: studio resale applies markup and tracks merchandise margin separately", () => {
    const r = computeEstimate(
      mkInputs({
        rooms: [mkRoom({ id: "a", sqft: 200 })],
        selections: [sel("DES-PLAN", "a")],
        customLines: [goods({ quantity: 2, unitCostCents: 100_000, markupPpm: 350_000 })],
      }),
      catalog,
    );
    expect(r.totals.goodsRevenueCents).toBe(270_000);
    expect(r.totals.goods.vendorCostCents).toBe(200_000);
    expect(r.totals.goods.contributionCents).toBe(70_000);
    expect(r.totals.goods.marginPpm).toBe(259_259);
    expect(r.totals.services.vendorCostCents).toBe(0);
    expect(r.totals.taxCents).toBe(24_975); // 9.25% of $2,700 merchandise only
  });

  it("flags overlapping markup + procurement fee charges", () => {
    const r = computeEstimate(
      mkInputs({
        customLines: [
          goods({ unitCostCents: 100_000, markupPpm: 200_000 }),
          goods({ kind: "procurement_fee", label: "Procurement fee", unitPriceCents: 50_000, taxClass: "professional_service" }),
        ],
      }),
      catalog,
    );
    expect(r.issues.map((i) => i.code)).toContain("OVERLAPPING_PROCUREMENT");
  });

  it("10: custom furniture keeps design labor and fabrication cost in separate buckets", () => {
    const r = computeEstimate(
      mkInputs({
        rooms: [mkRoom({ id: "a", sqft: 200 })],
        selections: [sel("DOC-2D", "a")],
        customLines: [goods({ kind: "fabrication", label: "Custom reception desk", unitCostCents: 900_000, markupPpm: 250_000, taxClass: "fabrication" })],
      }),
      catalog,
    );
    expect(r.totals.fabricationRevenueCents).toBe(1_125_000);
    expect(r.totals.goods.laborCostCents).toBe(0);
    expect(r.totals.services.vendorCostCents).toBe(0);
    expect(r.totals.services.laborCostCents).toBeGreaterThan(0);
  });
});

describe("Discounts", () => {
  const base = () =>
    mkInputs({
      rooms: [mkRoom({ id: "a", sqft: 300 }), mkRoom({ id: "b", sqft: 300 })],
      selections: [sel("DIS-CONSULT", null), sel("DES-PLAN", "a"), sel("DES-PLAN", "b")],
      customLines: [goods({ unitCostCents: 100_000, markupPpm: 300_000 })],
    });
  const d = (p: Partial<Discount>): Discount => ({
    id: nextId(), reason: "founding", scope: "project", targetId: null, kind: "percent", note: "", appliesToGoods: false, ...p,
  });

  it("does not stack exclusive discounts and never touches goods or tax by default", () => {
    const inputs = base();
    inputs.discounts = [d({ reason: "founding", valuePpm: 100_000 }), d({ reason: "promotional", scope: "room", targetId: "a", valuePpm: 150_000 })];
    const r = computeEstimate(inputs, catalog);
    expect(r.issues.map((i) => i.code)).toContain("DISCOUNT_NOT_STACKED");
    const services = r.lines.filter((l) => l.bucket === "services");
    for (const l of services) expect(l.discounts.map((x) => x.reason)).toEqual(["founding"]);
    const g = r.lines.find((l) => l.bucket === "goods")!;
    expect(g.discounts).toHaveLength(0);
    expect(r.totals.discountCents).toBe(services.reduce((a, l) => a + (l.grossCents - l.netCents), 0));
  });

  it("allocates a dollar discount exactly across eligible lines", () => {
    const inputs = base();
    inputs.discounts = [d({ reason: "portfolio", kind: "amount", amountCents: 100_001 })];
    const r = computeEstimate(inputs, catalog);
    const cut = r.lines.flatMap((l) => l.discounts).reduce((a, x) => a + x.cents, 0);
    expect(cut).toBe(100_001);
  });

  it("requires a reason for manual adjustments", () => {
    const inputs = base();
    inputs.discounts = [d({ reason: "manual", valuePpm: 50_000 })];
    expect(computeEstimate(inputs, catalog).issues.map((i) => i.code)).toContain("DISCOUNT_REASON_REQUIRED");
  });

  it("Acceptance 11: a discount below the restricted threshold requires owner approval", () => {
    const inputs = base();
    const before = computeEstimate(inputs, catalog);
    expect(before.requiresOwnerApproval).toBe(false);
    inputs.discounts = [d({ reason: "founding", valuePpm: 600_000 })];
    const r = computeEstimate(inputs, catalog);
    expect(r.totals.services.marginPpm!).toBeLessThan(DEFAULT_SETTINGS.restrictedMarginPpm);
    expect(r.requiresOwnerApproval).toBe(true);
    expect(r.approvalReasons[0]).toMatch(/below the 25% restricted threshold/);
    // the minimum sustainable price really does yield the threshold margin
    const cost = r.totals.breakEvenServicesCents;
    const m = (r.totals.minimumSustainableCents - cost) / r.totals.minimumSustainableCents;
    expect(m).toBeGreaterThanOrEqual(0.25);
    expect(m).toBeLessThan(0.2501);
  });
});

describe("Tax and schedule", () => {
  it("Acceptance 14 (estimate level): taxable and nontaxable lines together", () => {
    const r = computeEstimate(
      mkInputs({
        rooms: [mkRoom({ id: "a", sqft: 200 })],
        selections: [sel("DES-PLAN", "a")],
        customLines: [goods({ unitCostCents: 10_000, unitPriceCents: 19_999, quantity: 3 })],
      }),
      catalog,
    );
    const svcLine = r.lines.find((l) => l.bucket === "services")!;
    expect(svcLine.taxCents).toBe(0);
    expect(r.totals.taxCents).toBe(5550); // 9.25% × 59,997 = 5,549.72 → 5,550
  });

  it("flags unclassified tax lines as blocking", () => {
    const r = computeEstimate(mkInputs({ customLines: [goods({ unitCostCents: 100, taxClass: "unclassified" })] }), catalog);
    expect(r.issues.find((i) => i.code === "TAX_UNCLASSIFIED")?.level).toBe("error");
  });

  it("reconciles the 40/30/30 schedule to the cent with rounding in the final installment", () => {
    const r = computeEstimate(
      mkInputs({ customLines: [goods({ kind: "custom_fee", label: "Fee", unitPriceCents: 100_001, taxClass: "professional_service" })] }),
      catalog,
    );
    const s = r.schedule.filter((x) => x.basis === "services");
    expect(s.map((x) => x.amountCents)).toEqual([40_000, 30_000, 30_001]);
    expect(s.reduce((a, x) => a + x.amountCents, 0)).toBe(100_001);
  });

  it("rejects schedules that do not total 100%", () => {
    const inputs = mkInputs({ customLines: [goods({ kind: "custom_fee", label: "Fee", unitPriceCents: 1000, taxClass: "professional_service" })] });
    inputs.milestones = [{ id: "m", label: "Deposit", basis: "services", sharePpm: 500_000, trigger: "" }];
    expect(computeEstimate(inputs, catalog).issues.map((i) => i.code)).toContain("SCHEDULE_NOT_100");
  });
});

describe("Good / better / best", () => {
  it("adds deliverables by tier without inflating unit prices", () => {
    const inputs = mkInputs({
      rooms: [mkRoom({ id: "a", sqft: 300 })],
      selections: [sel("DIS-CONSULT", null), sel("EXP-AUDIT", null), sel("IMP-POE", null), sel("DES-PLAN", "a")],
    });
    const [e, n, c] = computeScenarios(inputs, catalog);
    expect(e!.lineCount).toBe(2);
    expect(n!.lineCount).toBe(3);
    expect(c!.lineCount).toBe(4);
    expect(e!.contractCents).toBeLessThan(n!.contractCents);
    expect(n!.contractCents).toBeLessThan(c!.contractCents);
    const full = computeEstimate(inputs, catalog);
    expect(c!.contractCents).toBe(full.totals.contractCents);
  });
});

describe("Acceptance 15 — proposal accepted before a master rate change", () => {
  it("reproduces the accepted totals from the snapshot after the rate card changes", async () => {
    const inputs = mkInputs({ rooms: [mkRoom({ id: "a", sqft: 300 })], selections: [sel("DES-PLAN", "a")] });
    const accepted = computeEstimate(inputs, catalog);
    const { json, hash } = await makeSnapshot(inputs, catalog, accepted);

    const raised = structuredClone(DEFAULT_RATE_CARD);
    raised.roles.designer.clientRateCents = 16_000;
    raised.versionId = "rcv-2";
    const live = computeEstimate(inputs, { services: DEFAULT_SERVICES, rateCard: raised });
    expect(live.totals.contractCents).toBeGreaterThan(accepted.totals.contractCents);

    const snap = JSON.parse(json) as EstimateSnapshot;
    const replay = computeEstimate(snap.inputs, { services: snap.services, rateCard: snap.rateCard });
    expect(replay.totals.contractCents).toBe(accepted.totals.contractCents);
    expect(snap.rateCard.versionId).toBe("rcv-default-1");
    expect((await makeSnapshot(snap.inputs, { services: DEFAULT_SERVICES, rateCard: snap.rateCard }, replay)).hash).toBe(hash);
  });
});

describe("Acceptance 16 (data layer) — client view never exposes internal fields", () => {
  it("contains no cost, margin or internal keys", () => {
    const rooms = [mkRoom({ id: "a", sqft: 300 })];
    const r = computeEstimate(
      mkInputs({
        rooms,
        selections: [sel("DES-PLAN", "a"), sel("DOC-VENDOR", null)],
        customLines: [goods({ unitCostCents: 100_000, markupPpm: 300_000 })],
      }),
      catalog,
    );
    const view = toClientEstimate(r, rooms);
    expect(findForbiddenKeys(view)).toEqual([]);
    const text = canonicalJson(view);
    expect(text).not.toMatch(/[^0-9]4500[^0-9]/); // designer internal cost rate
    expect(text).not.toMatch(/[^0-9]100000[^0-9]/); // furniture acquisition cost
    // sanity: the detector does catch leaks
    expect(findForbiddenKeys(r).length).toBeGreaterThan(0);
  });
});

it("is deterministic: the same inputs give byte-identical results", () => {
  const inputs = mkInputs({
    rooms: [mkRoom({ id: "a", sqft: 333 }), mkRoom({ id: "b", sqft: 333, repeatOfRoomId: "a" })],
    selections: [sel("DES-CONCEPT", "a"), sel("DES-CONCEPT", "b"), sel("DIS-SITE", null)],
    discounts: [{ id: "x", reason: "returning", scope: "project", targetId: null, kind: "percent", valuePpm: 73_333, note: "", appliesToGoods: false }],
  });
  expect(canonicalJson(computeEstimate(inputs, catalog))).toBe(canonicalJson(computeEstimate(structuredClone(inputs), catalog)));
  expect(svcId("DIS-SITE")).toBe("svc-dis-site");
});
