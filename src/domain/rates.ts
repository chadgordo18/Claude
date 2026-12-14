import { applyPpm, hoursTimesRate, PPM_ONE, type Cents } from "./money";
import type { CostBasis, RateCard, RateCardRole, RoleCode } from "./types";

/** Fully loaded direct labor cost per hour, from its separated components. */
export function loadedCostCents(basis: CostBasis): Cents {
  switch (basis.kind) {
    case "employee":
      return basis.baseHourlyCents + applyPpm(basis.baseHourlyCents, basis.burdenPpm);
    case "contractor":
      return basis.contractorHourlyCents;
    case "owner_imputed":
      return basis.imputedHourlyCents;
    case "assumption":
      return basis.hourlyCents;
  }
}

export function describeCostBasis(basis: CostBasis): string {
  switch (basis.kind) {
    case "employee":
      return `employee: base ${basis.baseHourlyCents / 100}/h + ${(basis.burdenPpm / PPM_ONE) * 100}% payroll burden`;
    case "contractor":
      return `contractor: ${basis.contractorHourlyCents / 100}/h`;
    case "owner_imputed":
      return `owner (imputed): ${basis.imputedHourlyCents / 100}/h`;
    case "assumption":
      return `planning assumption: ${basis.hourlyCents / 100}/h`;
  }
}

export function roleOf(card: RateCard, code: RoleCode): RateCardRole {
  const r = card.roles[code];
  if (!r) throw new Error(`Rate card ${card.name} has no role ${code}`);
  return r;
}

/**
 * Overhead to allocate for a role's hours. Roles whose cost basis already contains
 * overhead get none, so overhead is never counted twice.
 */
export function overheadFor(role: RateCardRole, hoursCh: number, overheadPerHourCents: Cents): Cents {
  if (role.costIncludesOverhead || overheadPerHourCents === 0) return 0;
  return hoursTimesRate(hoursCh, overheadPerHourCents);
}
