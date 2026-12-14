import type { Cents, CentiHours, Ppm } from "./money";
import type { BillingMethod, EstimateLine, EstimateResult, Room, ScheduledPayment, TaxClass } from "./types";

/**
 * The only shape that may leave the studio: built by whitelisting fields, never by deleting
 * internal ones, so a new internal field can never leak by accident.
 */
export interface ClientLine {
  id: string;
  label: string;
  description: string;
  roomId: string | null;
  category: EstimateLine["category"];
  method: BillingMethod;
  /** Hours and rate are shown only for hourly-type lines. */
  hoursCh: CentiHours | null;
  rateCents: Cents | null;
  quantity: number;
  unitPriceCents: Cents;
  grossCents: Cents;
  discountCents: Cents;
  netCents: Cents;
  taxClass: TaxClass;
  taxCents: Cents;
  capCents: Cents | null;
  optional: boolean;
  qualifiedProfessional: string | null;
}

export interface ClientRoom {
  id: string;
  code: string;
  name: string;
  sqft: number;
  repeatsRoomName: string | null;
  exclusions: string;
}

export interface ClientEstimate {
  rooms: ClientRoom[];
  lines: ClientLine[];
  optionalLines: ClientLine[];
  clientDirectLines: ClientLine[];
  totals: {
    grossCents: Cents;
    discountCents: Cents;
    contractCents: Cents;
    taxCents: Cents;
    totalWithTaxCents: Cents;
    servicesCents: Cents;
    goodsCents: Cents;
    reimbursableCents: Cents;
    allowanceCents: Cents;
    clientDirectBudgetCents: Cents;
    optionalAddOnsCents: Cents;
    totalSqft: number;
  };
  schedule: { label: string; sharePpm: Ppm; amountCents: Cents; trigger: string; basis: ScheduledPayment["basis"] }[];
}

const HOURLY: BillingMethod[] = ["hourly_estimated", "actual_hourly", "capped_hourly"];

function line(l: EstimateLine): ClientLine {
  const hourly = HOURLY.includes(l.method);
  return {
    id: l.id,
    label: l.label,
    description: l.clientDescription,
    roomId: l.roomId,
    category: l.category,
    method: l.method,
    hoursCh: hourly ? l.hoursCh : null,
    rateCents: hourly ? l.clientRateCents : null,
    quantity: l.quantity,
    unitPriceCents: l.unitPriceCents,
    grossCents: l.grossCents,
    discountCents: l.discounts.reduce((a, d) => a + d.cents, 0),
    netCents: l.netCents,
    taxClass: l.taxClass,
    taxCents: l.taxCents,
    capCents: l.capCents,
    optional: l.optional,
    qualifiedProfessional: l.qualifiedProfessional,
  };
}

export function toClientEstimate(result: EstimateResult, rooms: Room[]): ClientEstimate {
  const byId = new Map(rooms.map((r) => [r.id, r]));
  const t = result.totals;
  return {
    rooms: rooms.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      sqft: r.sqft,
      repeatsRoomName: r.repeatOfRoomId ? byId.get(r.repeatOfRoomId)?.name ?? null : null,
      exclusions: r.exclusions,
    })),
    lines: result.lines.map(line),
    optionalLines: result.optionalLines.map(line),
    clientDirectLines: result.clientDirectLines.map(line),
    totals: {
      grossCents: t.grossCents,
      discountCents: t.discountCents,
      contractCents: t.contractCents,
      taxCents: t.taxCents,
      totalWithTaxCents: t.totalWithTaxCents,
      servicesCents: t.servicesRevenueCents,
      goodsCents: t.goodsRevenueCents,
      reimbursableCents: t.reimbursableCents,
      allowanceCents: t.allowanceCents,
      clientDirectBudgetCents: t.clientDirectBudgetCents,
      optionalAddOnsCents: t.optionalAddOnsCents,
      totalSqft: t.totalSqft,
    },
    schedule: result.schedule.map((s) => ({ label: s.label, sharePpm: s.sharePpm, amountCents: s.amountCents, trigger: s.trigger, basis: s.basis })),
  };
}

/** Keys that must never appear in anything sent to a client. Used by tests and the API guard. */
export const FORBIDDEN_CLIENT_KEYS = [
  "costRateCents",
  "laborCostCents",
  "vendorCostCents",
  "overheadCents",
  "contributionCents",
  "marginPpm",
  "unitCostCents",
  "markupPpm",
  "costBasis",
  "breakEvenServicesCents",
  "minimumSustainableCents",
  "targetPriceCents",
  "discountHeadroomCents",
  "internalNotes",
  "approvalReasons",
  "breakdown",
  "reasons",
];

export function findForbiddenKeys(value: unknown, path = "$"): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) value.forEach((v, i) => hits.push(...findForbiddenKeys(v, `${path}[${i}]`)));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_CLIENT_KEYS.includes(k)) hits.push(`${path}.${k}`);
      hits.push(...findForbiddenKeys(v, `${path}.${k}`));
    }
  }
  return hits;
}
