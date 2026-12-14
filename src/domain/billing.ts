/**
 * Pure, deterministic billing rules (Phase 2). Integer cents, ppm and centi-hours only.
 * The server uses these for every invoice; tests exercise them directly.
 */
import { allocate, applyPpm, mulDiv, PPM_ONE, sum, type Cents, type CentiHours, type Ppm } from "./money";
import type { TaxClass } from "./types";

/* ───────── Time ───────── */

/** Elapsed seconds → centi-hours (0.01 h = 36 s), rounded half up. Never used to reduce paid hours. */
export const secondsToCh = (seconds: number): CentiHours => Math.floor((Math.max(0, seconds) + 18) / 36);

export type TimeRounding = "none" | "nearest" | "up";

/**
 * Client-billable hours for one entry under the disclosed increment. Compensation hours are never
 * rounded: `duration_ch` keeps the exact time worked; only `billable_ch` uses this.
 */
export function billableHours(durationCh: CentiHours, incrementCh: CentiHours, mode: TimeRounding): CentiHours {
  if (mode === "none" || incrementCh <= 1 || durationCh <= 0) return Math.max(0, durationCh);
  const q = Math.floor(durationCh / incrementCh);
  const r = durationCh - q * incrementCh;
  if (r === 0) return durationCh;
  if (mode === "up") return (q + 1) * incrementCh;
  return (r * 2 >= incrementCh ? q + 1 : q) * incrementCh;
}

/** Highest budget threshold reached (ppm), or null. Thresholds default to 75%, 90%, 100%. */
export function budgetThresholdReached(usedCh: CentiHours, approvedCh: CentiHours, thresholds: Ppm[] = [750_000, 900_000, 1_000_000]): Ppm | null {
  if (approvedCh <= 0) return usedCh > 0 ? Math.max(...thresholds) : null;
  const share = mulDiv(usedCh, PPM_ONE, approvedCh);
  const hit = thresholds.filter((t) => share >= t);
  return hit.length ? Math.max(...hit) : null;
}

/**
 * Capped hourly: split approved hours into billable (within the cap) and over-cap hours.
 * Entries are consumed in the given (chronological) order; an entry can be split.
 */
export function applyCap(entries: { id: string; ch: CentiHours }[], capCh: CentiHours | null, alreadyBilledCh: CentiHours) {
  let remaining = capCh === null ? Number.MAX_SAFE_INTEGER : Math.max(0, capCh - alreadyBilledCh);
  return entries.map((e) => {
    const billable = Math.min(e.ch, remaining);
    remaining -= billable;
    return { id: e.id, billableCh: billable, overCapCh: e.ch - billable };
  });
}

/* ───────── Payment schedule → invoice lines ───────── */

export interface ScheduleLine {
  contractLineId: string;
  contractCents: Cents;
}

/**
 * Splits one milestone across the approved contract lines of its basis, so each invoice line traces to
 * approved scope and carries that line's tax class. Ordinary milestones allocate their amount by
 * contract weight (largest remainder → exact). The final milestone bills each line's remaining balance,
 * so the schedule always reconciles to the contract to the cent.
 */
export function splitMilestone(lines: ScheduleLine[], amountCents: Cents, isFinal: boolean, billedByLine: Map<string, Cents>): { contractLineId: string; amountCents: Cents }[] {
  if (isFinal) {
    return lines.map((l) => ({ contractLineId: l.contractLineId, amountCents: l.contractCents - (billedByLine.get(l.contractLineId) ?? 0) }));
  }
  const weights = lines.map((l) => Math.max(0, l.contractCents));
  if (sum(weights) === 0) return lines.map((l) => ({ contractLineId: l.contractLineId, amountCents: 0 }));
  const parts = allocate(amountCents, weights);
  return lines.map((l, i) => ({ contractLineId: l.contractLineId, amountCents: parts[i]! }));
}

/** Milestone amounts over a basis total; the final milestone absorbs rounding. */
export function scheduleAmounts(total: Cents, shares: Ppm[]): Cents[] {
  let running = 0;
  return shares.map((s, i) => {
    const a = i === shares.length - 1 ? total - running : applyPpm(total, s);
    running += a;
    return a;
  });
}

/* ───────── Invoice tax ───────── */

export interface TaxableLine {
  amountCents: Cents;
  taxClass: TaxClass;
}

export interface InvoiceTaxProfile {
  ratePpm: Ppm;
  taxableClasses: TaxClass[];
  /** Exempt sales need a certificate reference and an authorizer. */
  exempt: boolean;
}

export interface InvoiceTaxResult {
  lineTaxCents: Cents[];
  taxableBaseCents: Cents;
  taxCents: Cents;
  subtotalCents: Cents;
  totalCents: Cents;
  blocking: string[];
}

/**
 * Tax is computed once on the invoice's taxable base, then allocated to taxable lines (largest remainder),
 * so line taxes always sum to the invoice tax. Negative (credit) lines reduce the base.
 * Unclassified lines block issuing.
 */
export function computeInvoiceTax(lines: TaxableLine[], profile: InvoiceTaxProfile | null): InvoiceTaxResult {
  const blocking: string[] = [];
  if (lines.some((l) => l.taxClass === "unclassified")) blocking.push("Every invoice line needs a tax classification.");
  const subtotalCents = sum(lines.map((l) => l.amountCents));
  const taxable = lines.map((l) => !!profile && !profile.exempt && l.taxClass !== "exempt" && profile.taxableClasses.includes(l.taxClass));
  const taxableBaseCents = sum(lines.filter((_, i) => taxable[i]).map((l) => l.amountCents));
  const taxCents = profile && !profile.exempt && taxableBaseCents > 0 ? applyPpm(taxableBaseCents, profile.ratePpm) : 0;
  const lineTaxCents = lines.map(() => 0);
  if (taxCents > 0) {
    const idx = lines.map((_, i) => i).filter((i) => taxable[i] && lines[i]!.amountCents > 0);
    const parts = allocate(taxCents, idx.map((i) => lines[i]!.amountCents));
    idx.forEach((i, k) => (lineTaxCents[i] = parts[k]!));
  }
  return { lineTaxCents, taxableBaseCents, taxCents, subtotalCents, totalCents: subtotalCents + taxCents, blocking };
}

/* ───────── Change orders ───────── */

export function changeOrderSummary(originalContractCents: Cents, lineAmounts: Cents[]) {
  const modificationCents = sum(lineAmounts);
  return { originalContractCents, modificationCents, revisedContractCents: originalContractCents + modificationCents };
}

/* ───────── Freight and cost allocation ───────── */

/** Allocate freight across items by extended cost (exact to the cent). */
export function allocateFreight(freightCents: Cents, extendedCosts: Cents[]): Cents[] {
  if (freightCents === 0) return extendedCosts.map(() => 0);
  if (sum(extendedCosts) === 0) return allocate(freightCents, extendedCosts.map(() => 1));
  return allocate(freightCents, extendedCosts);
}

/* ───────── Receivables ───────── */

export type AgingBucket = "current" | "1-30" | "31-60" | "61-90" | "90+";

export function agingBucket(dueDate: string, today: string): AgingBucket {
  const days = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86_400_000);
  if (days <= 0) return "current";
  if (days <= 30) return "1-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "90+";
}
