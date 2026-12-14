import { billingSourceOf } from "./billingRules";
import { suggestHours } from "./hours";
import {
  allocate,
  applyPpm,
  ceilMulDiv,
  formatCents,
  formatHours,
  formatPpm,
  hoursTimesRate,
  mulDiv,
  PPM_ONE,
  ratioPpm,
  sum,
  type Cents,
} from "./money";
import { loadedCostCents, overheadFor, roleOf } from "./rates";
import {
  EXCLUSIVE_DISCOUNT_REASONS,
  TIERS,
  type BucketSummary,
  type CustomLine,
  type Discount,
  type EstimateInputs,
  type EstimateLine,
  type EstimateResult,
  type EstimateTotals,
  type Issue,
  type LineCategory,
  type MarginBucket,
  type RateCard,
  type RoleCode,
  type Room,
  type ScheduledPayment,
  type ServiceSelection,
  type ServiceTemplate,
  type Tier,
} from "./types";

export interface Catalog {
  services: ServiceTemplate[];
  rateCard: RateCard;
}

const tierRank = (t: Tier) => TIERS.indexOf(t);

/* ───────────────────────── Service lines ───────────────────────── */

function buildServiceLine(
  sel: ServiceSelection,
  t: ServiceTemplate,
  inputs: EstimateInputs,
  room: Room | null,
  rateCard: RateCard,
  issues: Issue[],
): EstimateLine {
  const { settings, project, rooms } = inputs;
  const totalSqft = sum(rooms.map((r) => r.sqft));
  const complexity = room ? room.complexity : project.complexity;
  const deliverables = sel.deliverables ?? t.defaultDeliverables;
  const suggestion = suggestHours(t, {
    sqft: room ? room.sqft : totalSqft,
    rooms: room ? 1 : rooms.length,
    deliverables,
    complexity,
    complexityPpm: settings.complexityPpm[complexity],
    revisionRounds: room ? room.revisionRounds : project.defaultRevisionRounds,
    repeated: !!room?.repeatOfRoomId,
    incrementCh: settings.hourIncrementCh,
  });

  const reasons = [...suggestion.reasons];
  let hoursCh = suggestion.hoursCh;
  if (sel.hoursOverrideCh !== undefined && sel.hoursOverrideCh !== suggestion.hoursCh) {
    hoursCh = sel.hoursOverrideCh;
    if (!sel.overrideReason?.trim()) {
      issues.push({
        level: "error",
        code: "OVERRIDE_REASON_REQUIRED",
        message: `${t.name}${room ? ` (${room.name})` : ""}: an hour override needs a reason.`,
        ref: sel.id,
      });
    }
    reasons.push(`overridden from ${formatHours(suggestion.hoursCh)} h to ${formatHours(hoursCh)} h: ${sel.overrideReason ?? "(no reason)"}`);
  }

  const role = roleOf(rateCard, t.role);
  const clientRateCents = sel.rateOverrideCents ?? role.clientRateCents;
  if (sel.rateOverrideCents !== undefined && sel.rateOverrideCents !== role.clientRateCents) {
    reasons.push(`project rate ${formatCents(clientRateCents)}/h instead of rate card ${formatCents(role.clientRateCents)}/h`);
  }
  const costRateCents = loadedCostCents(role.costBasis);
  const hourlyValue = hoursTimesRate(hoursCh, clientRateCents);

  const b = sel.billing;
  let quantity = 1;
  let unitPriceCents = hourlyValue;
  let grossCents = hourlyValue;
  let capCents: Cents | null = null;
  const sqftCovered = room ? room.sqft : totalSqft;

  switch (b.method) {
    case "fixed_fee":
      grossCents = b.fixedFeeCents ?? hourlyValue;
      unitPriceCents = grossCents;
      reasons.push(b.fixedFeeCents !== undefined ? `fixed fee ${formatCents(grossCents)} (agreed)` : `fixed fee set from estimated hours × rate`);
      break;
    case "hourly_estimated":
    case "actual_hourly":
      unitPriceCents = clientRateCents;
      quantity = hoursCh;
      grossCents = hourlyValue;
      if (b.method === "actual_hourly") reasons.push("billed on approved actual hours; this is an estimate");
      break;
    case "capped_hourly": {
      const capCh = b.capCh ?? hoursCh;
      capCents = hoursTimesRate(capCh, clientRateCents);
      unitPriceCents = clientRateCents;
      quantity = Math.min(hoursCh, capCh);
      grossCents = hoursTimesRate(quantity, clientRateCents);
      reasons.push(`not to exceed ${formatHours(capCh)} h (${formatCents(capCents)}) without a change order`);
      if (hoursCh > capCh) {
        issues.push({
          level: "warning",
          code: "ESTIMATE_EXCEEDS_CAP",
          message: `${t.name}: estimated ${formatHours(hoursCh)} h exceeds the ${formatHours(capCh)} h cap; the excess is unbillable.`,
          ref: sel.id,
        });
      }
      break;
    }
    case "per_room":
      quantity = room ? 1 : rooms.length;
      unitPriceCents = b.unitPriceCents ?? (quantity ? mulDiv(hourlyValue, 1, quantity) : 0);
      grossCents = unitPriceCents * quantity;
      break;
    case "per_sqft":
      quantity = sqftCovered;
      unitPriceCents = b.unitPriceCents ?? (quantity ? mulDiv(hourlyValue, 1, quantity) : 0);
      grossCents = unitPriceCents * quantity;
      break;
    case "per_deliverable":
      quantity = deliverables;
      unitPriceCents = b.unitPriceCents ?? (quantity ? mulDiv(hourlyValue, 1, quantity) : 0);
      grossCents = unitPriceCents * quantity;
      break;
    case "retainer":
      quantity = b.months ?? 1;
      unitPriceCents = b.unitPriceCents ?? (quantity ? mulDiv(hourlyValue, 1, quantity) : 0);
      grossCents = unitPriceCents * quantity;
      reasons.push(`retainer ${formatCents(unitPriceCents)} × ${quantity} month(s)`);
      break;
    default:
      issues.push({
        level: "error",
        code: "INVALID_BILLING_METHOD",
        message: `${t.name}: ${b.method} cannot be used for a service line.`,
        ref: sel.id,
      });
  }

  const laborCostCents = hoursTimesRate(hoursCh, costRateCents);
  const overheadCents = overheadFor(role, hoursCh, settings.overheadPerHourCents);

  return {
    id: sel.id,
    source: "service",
    serviceId: t.id,
    serviceCode: t.code,
    roomId: room?.id ?? null,
    label: t.name,
    clientDescription: t.clientDescription,
    category: "professional",
    bucket: "services",
    method: b.method,
    role: t.role,
    suggestedCh: suggestion.hoursCh,
    hoursCh,
    clientRateCents,
    costRateCents,
    quantity,
    unitPriceCents,
    grossCents,
    discounts: [],
    netCents: grossCents,
    laborCostCents,
    vendorCostCents: 0,
    overheadCents,
    taxClass: t.taxClass,
    taxable: false,
    taxCents: 0,
    tier: sel.tier,
    optional: sel.optional,
    clientDirect: false,
    capCents,
    breakdown: suggestion.breakdown,
    reasons,
    qualifiedProfessional: t.requiresQualifiedProfessional,
  };
}

/* ───────────────────────── Custom lines ───────────────────────── */

function buildCustomLine(c: CustomLine, issues: Issue[]): EstimateLine {
  const qty = c.quantity;
  const costTotal = c.unitCostCents * qty;
  const reasons: string[] = [];
  let category: LineCategory;
  let bucket: MarginBucket;
  let method: EstimateLine["method"];
  let unitPrice: Cents;
  let vendorCost = costTotal;
  let clientDirect = false;

  const priceFromCost = (): Cents => {
    if (c.unitPriceCents !== undefined) return c.unitPriceCents;
    if (c.markupPpm !== undefined) {
      reasons.push(`cost ${formatCents(c.unitCostCents)} + ${formatPpm(c.markupPpm)} markup`);
      return c.unitCostCents + applyPpm(c.unitCostCents, c.markupPpm);
    }
    return c.unitCostCents;
  };

  switch (c.kind) {
    case "merchandise":
    case "fabrication": {
      category = c.kind;
      bucket = "goods";
      method = c.unitPriceCents === undefined && c.markupPpm !== undefined ? "cost_plus" : "merchandise";
      const model = c.purchasingModel ?? "studio_resale";
      if (model === "client_direct") {
        clientDirect = true;
        unitPrice = c.unitPriceCents ?? c.unitCostCents;
        vendorCost = 0;
        reasons.push("purchased directly by the client: budget only, not Otherwell revenue");
      } else {
        unitPrice = priceFromCost();
        if (model === "studio_disclosed") reasons.push("disclosed purchasing arrangement");
        if (c.unitPriceCents === undefined && c.markupPpm === undefined) {
          issues.push({
            level: "warning",
            code: "GOODS_AT_COST",
            message: `${c.label}: no markup or selling price set; resold at cost.`,
            ref: c.id,
          });
        }
      }
      break;
    }
    case "procurement_fee":
      category = "procurement";
      bucket = "services";
      method = "procurement_fee";
      unitPrice = c.unitPriceCents ?? 0;
      vendorCost = 0;
      break;
    case "reimbursable":
      category = "reimbursable";
      bucket = "pass_through";
      method = "reimbursable";
      unitPrice = priceFromCost();
      reasons.push("estimated reimbursable expense, billed as incurred with receipts");
      break;
    case "allowance":
      category = "allowance";
      bucket = "pass_through";
      method = "fixed_fee";
      unitPrice = c.unitPriceCents ?? c.unitCostCents;
      vendorCost = 0;
      reasons.push("allowance: tracked separately and earned only when used");
      break;
    case "custom_fee":
      category = "professional";
      bucket = "services";
      method = "fixed_fee";
      unitPrice = c.unitPriceCents ?? 0;
      vendorCost = costTotal;
      issues.push({
        level: "info",
        code: "CUSTOM_FEE_NO_LABOR",
        message: `${c.label}: custom fee has no labor estimate, so its margin may be overstated.`,
        ref: c.id,
      });
      break;
  }

  const gross = unitPrice * qty;
  return {
    id: c.id,
    source: "custom",
    serviceId: null,
    serviceCode: null,
    roomId: c.roomId,
    label: c.label,
    clientDescription: c.description,
    category,
    bucket,
    method,
    role: null,
    suggestedCh: 0,
    hoursCh: 0,
    clientRateCents: 0,
    costRateCents: 0,
    quantity: qty,
    unitPriceCents: unitPrice,
    grossCents: gross,
    discounts: [],
    netCents: gross,
    laborCostCents: 0,
    vendorCostCents: vendorCost,
    overheadCents: 0,
    taxClass: c.taxClass,
    taxable: false,
    taxCents: 0,
    tier: c.tier,
    optional: c.optional,
    clientDirect,
    capCents: null,
    breakdown: [],
    reasons,
    qualifiedProfessional: null,
  };
}

/* ───────────────────────── Discounts ───────────────────────── */

function discountEligible(line: EstimateLine, d: Discount): boolean {
  if (line.bucket === "pass_through") return false;
  if (line.bucket === "goods") return d.appliesToGoods;
  return true;
}

function discountTargets(lines: EstimateLine[], d: Discount): EstimateLine[] {
  return lines.filter((l) => {
    if (!discountEligible(l, d)) return false;
    if (d.scope === "project") return true;
    if (d.scope === "room") return l.roomId === d.targetId;
    return l.id === d.targetId;
  });
}

function standaloneReduction(targets: EstimateLine[], d: Discount): Cents {
  const base = sum(targets.map((l) => l.grossCents));
  if (d.kind === "percent") return applyPpm(base, d.valuePpm ?? 0);
  return Math.min(d.amountCents ?? 0, base);
}

function applyOne(targets: EstimateLine[], d: Discount, issues: Issue[]): void {
  const nets = targets.map((l) => l.netCents);
  const available = sum(nets);
  let cuts: Cents[];
  if (d.kind === "percent") {
    cuts = nets.map((n) => applyPpm(n, d.valuePpm ?? 0));
  } else {
    let amount = d.amountCents ?? 0;
    if (amount > available) {
      issues.push({
        level: "warning",
        code: "DISCOUNT_CAPPED",
        message: `${d.reason} discount of ${formatCents(amount)} exceeds the eligible ${formatCents(available)}; capped.`,
        ref: d.id,
      });
      amount = available;
    }
    cuts = allocate(amount, nets);
  }
  targets.forEach((l, i) => {
    const c = cuts[i]!;
    if (c === 0) return;
    l.discounts.push({ discountId: d.id, reason: d.reason, cents: c });
    l.netCents -= c;
  });
}

function applyDiscounts(lines: EstimateLine[], discounts: Discount[], inputs: EstimateInputs, issues: Issue[]): string[] {
  const approvalReasons: string[] = [];
  const roomIds = new Set(inputs.rooms.map((r) => r.id));
  const lineIds = new Set(lines.map((l) => l.id));
  const valid: Discount[] = [];

  for (const d of discounts) {
    let ok = true;
    if (d.kind === "percent" && !(d.valuePpm && d.valuePpm > 0 && d.valuePpm <= PPM_ONE)) {
      issues.push({ level: "error", code: "DISCOUNT_INVALID", message: `${d.reason} discount: percentage must be between 0 and 100.`, ref: d.id });
      ok = false;
    }
    if (d.kind === "amount" && !(d.amountCents && d.amountCents > 0)) {
      issues.push({ level: "error", code: "DISCOUNT_INVALID", message: `${d.reason} discount: amount must be positive.`, ref: d.id });
      ok = false;
    }
    if (d.scope === "room" && !roomIds.has(d.targetId ?? "")) {
      issues.push({ level: "error", code: "DISCOUNT_TARGET", message: `${d.reason} discount targets a room that is not in this estimate.`, ref: d.id });
      ok = false;
    }
    if (d.scope === "line" && !lineIds.has(d.targetId ?? "")) {
      issues.push({ level: "error", code: "DISCOUNT_TARGET", message: `${d.reason} discount targets a line that is not in this estimate.`, ref: d.id });
      ok = false;
    }
    if ((d.reason === "manual" || d.reason === "scope_reduction") && !d.note.trim()) {
      issues.push({ level: "error", code: "DISCOUNT_REASON_REQUIRED", message: `A ${d.reason.replace("_", " ")} adjustment needs a written reason.`, ref: d.id });
      ok = false;
    }
    if (ok) valid.push(d);
  }

  // Exclusive commercial discounts never stack: keep the larger, reject the overlapping smaller.
  const exclusive = valid
    .filter((d) => EXCLUSIVE_DISCOUNT_REASONS.includes(d.reason))
    .map((d) => ({ d, targets: discountTargets(lines, d) }))
    .map((x) => ({ ...x, cut: standaloneReduction(x.targets, x.d) }))
    .sort((a, b) => b.cut - a.cut || a.d.id.localeCompare(b.d.id));
  const claimed = new Map<string, Discount>();
  const accepted: Discount[] = [];
  for (const x of exclusive) {
    const clash = x.targets.map((l) => claimed.get(l.id)).find(Boolean);
    if (clash) {
      issues.push({
        level: "warning",
        code: "DISCOUNT_NOT_STACKED",
        message: `${x.d.reason.replace("_", " ")} discount not applied: it overlaps the larger ${clash.reason.replace("_", " ")} discount, and these do not stack.`,
        ref: x.d.id,
      });
      continue;
    }
    x.targets.forEach((l) => claimed.set(l.id, x.d));
    accepted.push(x.d);
  }

  const ordered = [
    ...accepted,
    ...valid.filter((d) => d.reason === "scope_reduction"),
    ...valid.filter((d) => d.reason === "manual"),
  ];
  for (const d of ordered) {
    const targets = discountTargets(lines, d);
    if (targets.length === 0) {
      issues.push({ level: "warning", code: "DISCOUNT_NO_ELIGIBLE_LINES", message: `${d.reason} discount has no eligible lines (goods, reimbursables and allowances are excluded unless configured).`, ref: d.id });
      continue;
    }
    applyOne(targets, d, issues);
    if (d.reason === "manual") approvalReasons.push(`Manual adjustment: ${d.note}`);
  }
  return approvalReasons;
}

/* ───────────────────────── Tax ───────────────────────── */

function applyTax(lines: EstimateLine[], inputs: EstimateInputs, issues: Issue[]): void {
  const unclassified = lines.filter((l) => l.taxClass === "unclassified");
  for (const l of unclassified) {
    issues.push({ level: "error", code: "TAX_UNCLASSIFIED", message: `${l.label}: choose a tax classification before this can be finalized.`, ref: l.id });
  }
  const tp = inputs.taxProfile;
  if (!tp) {
    issues.push({ level: "warning", code: "TAX_PROFILE_MISSING", message: "No tax jurisdiction selected; tax is not calculated." });
    return;
  }
  if (tp.exemption) {
    if (!tp.exemption.certificateRef.trim() || !tp.exemption.authorizedBy.trim()) {
      issues.push({ level: "error", code: "TAX_EXEMPTION_UNDOCUMENTED", message: "A tax exemption needs a certificate reference and an authorizer." });
    } else {
      issues.push({ level: "info", code: "TAX_EXEMPT", message: `Tax exempt: certificate ${tp.exemption.certificateRef}, authorized by ${tp.exemption.authorizedBy}.` });
    }
    return;
  }
  const taxable = lines.filter((l) => tp.taxableClasses.includes(l.taxClass) && l.netCents > 0);
  taxable.forEach((l) => (l.taxable = true));
  const base = sum(taxable.map((l) => l.netCents));
  const tax = applyPpm(base, tp.ratePpm);
  const parts = allocate(tax, taxable.map((l) => l.netCents));
  taxable.forEach((l, i) => (l.taxCents = parts[i]!));
}

/* ───────────────────────── Schedule ───────────────────────── */

export function buildSchedule(inputs: EstimateInputs, servicesTotal: Cents, goodsTotal: Cents, issues: Issue[]): ScheduledPayment[] {
  const out: ScheduledPayment[] = [];
  for (const basis of ["services", "goods"] as const) {
    const total = basis === "services" ? servicesTotal : goodsTotal;
    const ms = inputs.milestones.filter((m) => m.basis === basis);
    if (ms.length === 0) {
      if (total > 0) issues.push({ level: "warning", code: "SCHEDULE_MISSING", message: `No payment schedule for ${basis} (${formatCents(total)}).` });
      continue;
    }
    const share = sum(ms.map((m) => m.sharePpm));
    if (share !== PPM_ONE) {
      issues.push({ level: "error", code: "SCHEDULE_NOT_100", message: `The ${basis} payment schedule totals ${formatPpm(share, 2)}; it must total exactly 100%.` });
    }
    let running = 0;
    ms.forEach((m, i) => {
      const last = i === ms.length - 1;
      // The final installment absorbs rounding so the schedule reconciles to the cent.
      const amount = last && share === PPM_ONE ? total - running : applyPpm(total, m.sharePpm);
      running += amount;
      out.push({ milestoneId: m.id, label: m.label, basis, sharePpm: m.sharePpm, amountCents: amount, trigger: m.trigger });
    });
  }
  return out;
}

/* ───────────────────────── Validation of structure ───────────────────────── */

function validateStructure(inputs: EstimateInputs, catalog: Catalog, issues: Issue[]): void {
  const roomById = new Map(inputs.rooms.map((r) => [r.id, r]));
  for (const r of inputs.rooms) {
    if (!Number.isInteger(r.sqft) || r.sqft < 0) {
      issues.push({ level: "error", code: "ROOM_SQFT", message: `${r.name}: square footage must be a whole number ≥ 0.`, ref: r.id });
    }
    if (r.repeatOfRoomId) {
      const ref = roomById.get(r.repeatOfRoomId);
      if (!ref) issues.push({ level: "error", code: "ROOM_REPEAT_MISSING", message: `${r.name} repeats a room that does not exist.`, ref: r.id });
      else if (ref.repeatOfRoomId) issues.push({ level: "error", code: "ROOM_REPEAT_CHAIN", message: `${r.name} must repeat the original room, not another repeat.`, ref: r.id });
      else if (ref.id === r.id) issues.push({ level: "error", code: "ROOM_REPEAT_SELF", message: `${r.name} cannot repeat itself.`, ref: r.id });
    }
  }
  const svc = new Map(catalog.services.map((s) => [s.id, s]));
  const seen = new Set<string>();
  for (const sel of inputs.selections) {
    const t = svc.get(sel.serviceId);
    if (!t) {
      issues.push({ level: "error", code: "SERVICE_MISSING", message: `A selected service no longer exists in the library.`, ref: sel.id });
      continue;
    }
    if (t.scope === "project" && sel.roomId) {
      issues.push({ level: "error", code: "SCOPE_MISMATCH", message: `${t.name} is a project-wide service and is charged once, not per room.`, ref: sel.id });
    }
    if (t.scope === "room" && !sel.roomId) {
      issues.push({ level: "error", code: "SCOPE_MISMATCH", message: `${t.name} is a room service; choose a room.`, ref: sel.id });
    }
    if (sel.roomId && !roomById.has(sel.roomId)) {
      issues.push({ level: "error", code: "ROOM_MISSING", message: `${t.name} is attached to a room that is not in this estimate.`, ref: sel.id });
    }
    const key = `${sel.serviceId}:${sel.roomId ?? "project"}`;
    if (seen.has(key)) {
      issues.push({
        level: "error",
        code: "DUPLICATE_SERVICE",
        message: `${t.name} is selected twice${sel.roomId ? ` for ${roomById.get(sel.roomId)?.name}` : " at project level"}; it would be charged twice.`,
        ref: sel.id,
      });
    }
    seen.add(key);
  }
}

/* ───────────────────────── Main ───────────────────────── */

function bucketSummary(lines: EstimateLine[]): BucketSummary {
  const revenueCents = sum(lines.map((l) => l.netCents));
  const laborCostCents = sum(lines.map((l) => l.laborCostCents));
  const vendorCostCents = sum(lines.map((l) => l.vendorCostCents));
  const overheadCents = sum(lines.map((l) => l.overheadCents));
  const contributionCents = revenueCents - laborCostCents - vendorCostCents - overheadCents;
  return { revenueCents, laborCostCents, vendorCostCents, overheadCents, contributionCents, marginPpm: ratioPpm(contributionCents, revenueCents) };
}

export interface ComputeOptions {
  /** Include only selections/lines at or below this tier (good/better/best). */
  tier?: Tier;
}

export function computeEstimate(inputs: EstimateInputs, catalog: Catalog, opts: ComputeOptions = {}): EstimateResult {
  const issues: Issue[] = [];
  validateStructure(inputs, catalog, issues);

  const svc = new Map(catalog.services.map((s) => [s.id, s]));
  const roomById = new Map(inputs.rooms.map((r) => [r.id, r]));
  const inTier = (t: Tier) => opts.tier === undefined || tierRank(t) <= tierRank(opts.tier);

  const all: EstimateLine[] = [];
  for (const sel of inputs.selections) {
    const t = svc.get(sel.serviceId);
    if (!t || !inTier(sel.tier)) continue;
    const room = sel.roomId ? roomById.get(sel.roomId) ?? null : null;
    if (t.scope === "room" && !room) continue;
    if (t.scope === "project" && sel.roomId) continue;
    all.push(buildServiceLine(sel, t, inputs, room, catalog.rateCard, issues));
  }
  for (const c of inputs.customLines) {
    if (!inTier(c.tier)) continue;
    all.push(buildCustomLine(c, issues));
  }

  const lines = all.filter((l) => !l.optional && !l.clientDirect);
  const optionalLines = all.filter((l) => l.optional && !l.clientDirect);
  const clientDirectLines = all.filter((l) => l.clientDirect);

  // Overlapping procurement charges for the same work.
  const markedUpGoods = lines.filter((l) => l.bucket === "goods" && l.netCents > l.vendorCostCents);
  const procurementCharges = lines.filter((l) => l.category === "procurement" || l.serviceCode === "IMP-PROCURE");
  if (markedUpGoods.length && procurementCharges.length) {
    issues.push({
      level: "warning",
      code: "OVERLAPPING_PROCUREMENT",
      message: `Goods carry a markup and the estimate also charges procurement (${procurementCharges.map((l) => l.label).join(", ")}). Confirm these cover different work.`,
    });
  }

  const approvalReasons = applyDiscounts(lines, inputs.discounts, inputs, issues);
  applyTax(lines, inputs, issues);

  const services = bucketSummary(lines.filter((l) => l.bucket === "services"));
  const goods = bucketSummary(lines.filter((l) => l.bucket === "goods"));
  const blended = bucketSummary(lines.filter((l) => l.bucket !== "pass_through"));
  const byCat = (c: LineCategory) => sum(lines.filter((l) => l.category === c).map((l) => l.netCents));

  const totalHoursCh = sum(lines.map((l) => l.hoursCh));
  const hoursByRole: Partial<Record<RoleCode, number>> = {};
  for (const l of lines) if (l.role) hoursByRole[l.role] = (hoursByRole[l.role] ?? 0) + l.hoursCh;
  const totalSqft = sum(inputs.rooms.map((r) => r.sqft));

  const { settings } = inputs;
  const servicesCost = services.laborCostCents + services.overheadCents + services.vendorCostCents;
  const targetPriceCents = ceilMulDiv(servicesCost, PPM_ONE, PPM_ONE - settings.targetMarginPpm);
  const minimumSustainableCents = ceilMulDiv(servicesCost, PPM_ONE, PPM_ONE - settings.restrictedMarginPpm);

  const grossCents = sum(lines.map((l) => l.grossCents));
  const contractCents = sum(lines.map((l) => l.netCents));
  const taxCents = sum(lines.map((l) => l.taxCents));

  const totals: EstimateTotals = {
    grossCents,
    discountCents: grossCents - contractCents,
    contractCents,
    taxCents,
    totalWithTaxCents: contractCents + taxCents,
    servicesRevenueCents: services.revenueCents,
    goodsRevenueCents: goods.revenueCents,
    merchandiseRevenueCents: byCat("merchandise"),
    fabricationRevenueCents: byCat("fabrication"),
    procurementRevenueCents: byCat("procurement"),
    reimbursableCents: byCat("reimbursable"),
    allowanceCents: byCat("allowance"),
    clientDirectBudgetCents: sum(clientDirectLines.map((l) => l.grossCents)),
    optionalAddOnsCents: sum(optionalLines.map((l) => l.grossCents)),
    totalHoursCh,
    hoursByRole,
    laborCostCents: sum(lines.map((l) => l.laborCostCents)),
    vendorCostCents: sum(lines.map((l) => l.vendorCostCents)),
    overheadCents: sum(lines.map((l) => l.overheadCents)),
    services,
    goods,
    blended,
    effectiveHourlyCents: totalHoursCh ? mulDiv(services.revenueCents, 100, totalHoursCh) : null,
    feePerSqftCents: totalSqft ? mulDiv(services.revenueCents, 1, totalSqft) : null,
    totalSqft,
    breakEvenServicesCents: servicesCost,
    minimumSustainableCents,
    targetPriceCents,
    discountHeadroomCents: Math.max(0, services.revenueCents - targetPriceCents),
  };

  // The schedule covers pre-tax amounts of schedule-billed lines only; tax is added per invoice.
  // Time-billed, retainer and pass-through lines are invoiced from their own sources, never twice.
  const scheduled = lines.filter((l) => billingSourceOf(l.method, l.bucket) === "schedule");
  const servicesBillable = sum(scheduled.filter((l) => l.bucket === "services").map((l) => l.netCents));
  const goodsBillable = sum(scheduled.filter((l) => l.bucket === "goods").map((l) => l.netCents));
  const schedule = buildSchedule(inputs, servicesBillable, goodsBillable, issues);
  if (totals.reimbursableCents || totals.allowanceCents) {
    issues.push({ level: "info", code: "PASS_THROUGH_BILLED_AS_USED", message: "Reimbursables and allowances are billed as incurred/used, outside the payment schedule." });
  }
  if (lines.some((l) => billingSourceOf(l.method, l.bucket) === "time" || billingSourceOf(l.method, l.bucket) === "retainer")) {
    issues.push({ level: "info", code: "TIME_BILLED_OUTSIDE_SCHEDULE", message: "Actual-hourly and capped-hourly work is invoiced from approved time, and retainers monthly — outside the payment schedule." });
  }

  if (services.revenueCents > 0 && services.marginPpm !== null) {
    if (services.marginPpm < settings.restrictedMarginPpm) {
      approvalReasons.unshift(
        `Professional-services contribution margin ${formatPpm(services.marginPpm)} is below the ${formatPpm(settings.restrictedMarginPpm, 0)} restricted threshold (minimum sustainable price ${formatCents(minimumSustainableCents)}).`,
      );
    } else if (services.marginPpm < settings.targetMarginPpm) {
      issues.push({
        level: "warning",
        code: "BELOW_TARGET_MARGIN",
        message: `Professional-services margin ${formatPpm(services.marginPpm)} is below the ${formatPpm(settings.targetMarginPpm, 0)} target (target price ${formatCents(targetPriceCents)}).`,
      });
    }
  }
  for (const l of lines) {
    if (l.qualifiedProfessional) {
      issues.push({ level: "info", code: "QUALIFIED_PROFESSIONAL", message: `${l.label}: requires coordination with a separately qualified ${l.qualifiedProfessional}; Otherwell does not certify this work.`, ref: l.id });
    }
  }
  const reviewedHoursCap = lines.filter((l) => l.hoursCh > 0 && l.method === "fixed_fee" && l.grossCents < l.laborCostCents);
  for (const l of reviewedHoursCap) {
    issues.push({ level: "warning", code: "FIXED_FEE_BELOW_COST", message: `${l.label}: the fixed fee ${formatCents(l.grossCents)} is below its estimated labor cost ${formatCents(l.laborCostCents)}.`, ref: l.id });
  }

  return {
    lines,
    optionalLines,
    clientDirectLines,
    totals,
    schedule,
    issues: dedupeIssues(issues),
    requiresOwnerApproval: approvalReasons.length > 0,
    approvalReasons,
  };
}

function dedupeIssues(issues: Issue[]): Issue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = `${i.code}|${i.ref ?? ""}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export interface ScenarioSummary {
  tier: Tier;
  contractCents: Cents;
  servicesRevenueCents: Cents;
  totalHoursCh: number;
  servicesMarginPpm: number | null;
  lineCount: number;
  requiresOwnerApproval: boolean;
}

/** Good / better / best: the same estimate filtered by deliverable tier, never inflated. */
export function computeScenarios(inputs: EstimateInputs, catalog: Catalog): ScenarioSummary[] {
  return TIERS.map((tier) => {
    const r = computeEstimate(inputs, catalog, { tier });
    return {
      tier,
      contractCents: r.totals.contractCents,
      servicesRevenueCents: r.totals.servicesRevenueCents,
      totalHoursCh: r.totals.totalHoursCh,
      servicesMarginPpm: r.totals.services.marginPpm,
      lineCount: r.lines.length,
      requiresOwnerApproval: r.requiresOwnerApproval,
    };
  });
}

export const hasBlockingIssues = (r: EstimateResult) => r.issues.some((i) => i.level === "error");
