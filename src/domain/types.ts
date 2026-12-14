import type { Cents, CentiHours, Ppm } from "./money";

/* ───────────────────────── Rate card ───────────────────────── */

export const ROLE_CODES = [
  "principal",
  "clinical",
  "designer",
  "technical",
  "pm",
  "procurement",
  "junior",
] as const;
export type RoleCode = (typeof ROLE_CODES)[number];

/**
 * How the internal (fully loaded) direct labor cost of a role is built.
 * Kept separate so base pay, payroll burden and contractor cost are never mixed.
 */
export type CostBasis =
  | { kind: "employee"; baseHourlyCents: Cents; burdenPpm: Ppm }
  | { kind: "contractor"; contractorHourlyCents: Cents }
  /** Owner labor costed at an imputed rate even if the owner is not yet paid. */
  | { kind: "owner_imputed"; imputedHourlyCents: Cents }
  /** A plain planning assumption entered directly (the provisional defaults). */
  | { kind: "assumption"; hourlyCents: Cents };

export interface RateCardRole {
  code: RoleCode;
  name: string;
  clientRateCents: Cents;
  costBasis: CostBasis;
  /** True if the cost basis already contains overhead, so it must not be allocated twice. */
  costIncludesOverhead: boolean;
}

export interface RateCard {
  id: string;
  /** Immutable version id. A rate change creates a new version. */
  versionId: string;
  versionNumber: number;
  name: string;
  roles: Record<RoleCode, RateCardRole>;
}

/* ───────────────────────── Services ───────────────────────── */

export const SERVICE_CATEGORIES = [
  "discovery",
  "experience",
  "design",
  "documentation",
  "implementation",
] as const;
export type ServiceCategory = (typeof SERVICE_CATEGORIES)[number];

export const TIERS = ["essential", "enhanced", "comprehensive"] as const;
export type Tier = (typeof TIERS)[number];

export const BILLING_METHODS = [
  "fixed_fee",
  "hourly_estimated",
  "actual_hourly",
  "capped_hourly",
  "per_room",
  "per_sqft",
  "per_deliverable",
  "merchandise",
  "cost_plus",
  "procurement_fee",
  "reimbursable",
  "retainer",
] as const;
export type BillingMethod = (typeof BILLING_METHODS)[number];

/** Billing methods a labor (service) line may use. */
export const SERVICE_BILLING_METHODS: BillingMethod[] = [
  "fixed_fee",
  "hourly_estimated",
  "actual_hourly",
  "capped_hourly",
  "per_room",
  "per_sqft",
  "per_deliverable",
  "retainer",
];

export const TAX_CLASSES = [
  "professional_service",
  "taxable_service",
  "merchandise",
  "fabrication",
  "installation",
  "shipping",
  "reimbursable",
  "exempt",
  "unclassified",
] as const;
export type TaxClass = (typeof TAX_CLASSES)[number];

export interface ServiceTemplate {
  id: string;
  code: string;
  name: string;
  category: ServiceCategory;
  /** project = charged once per project; room = evaluated per room. */
  scope: "project" | "room";
  role: RoleCode;
  baselineCh: CentiHours;
  /** Centi-hours per 1,000 sq ft. */
  perKSqftCh: CentiHours;
  perRoomCh: CentiHours;
  perDeliverableCh: CentiHours;
  defaultDeliverables: number;
  deliverableLabel: string;
  complexitySensitive: boolean;
  /** Centi-hours per included revision round. */
  revisionCh: CentiHours;
  /** Coordination time as a share of the task subtotal. */
  coordinationPpm: Ppm;
  minCh: CentiHours;
  maxCh: CentiHours | null;
  /** May repeated (reference) rooms reuse this work? */
  reuseEligible: boolean;
  /** Share of hours still required on a repeated room (e.g. 250_000 = 25%). */
  reusePpm: Ppm;
  defaultBilling: BillingMethod;
  taxClass: TaxClass;
  tier: Tier;
  clientDescription: string;
  internalNotes: string;
  /** Non-null when the work needs a separately qualified/licensed professional. */
  requiresQualifiedProfessional: string | null;
  archived: boolean;
}

export const COMPLEXITY_LEVELS = ["standard", "elevated", "complex", "specialized"] as const;
export type Complexity = (typeof COMPLEXITY_LEVELS)[number];

export const CONDITIONS = ["new_construction", "renovation", "refresh"] as const;
export type Condition = (typeof CONDITIONS)[number];

export interface RoomTemplate {
  key: string;
  name: string;
  defaultSqft: number;
  complexity: Complexity;
  /** Room-scoped service codes suggested for this room type. */
  serviceCodes: string[];
  /** Deliverable count overrides by service code. */
  deliverables: Record<string, number>;
  notes: string;
}

/* ───────────────────────── Estimate inputs ───────────────────────── */

export interface Room {
  id: string;
  code: string;
  name: string;
  templateKey: string;
  sqft: number;
  complexity: Complexity;
  condition: Condition;
  /** Repeats the design of this room (identical layout). */
  repeatOfRoomId: string | null;
  revisionRounds: number;
  notes: string;
  exclusions: string;
  dependencies: string;
}

export interface BillingConfig {
  method: BillingMethod;
  /** fixed_fee: the agreed fee. Omitted → suggested hours × rate. */
  fixedFeeCents?: Cents;
  /** capped_hourly: the cap. Omitted → the estimated hours. */
  capCh?: CentiHours;
  /** per_room / per_sqft / per_deliverable: unit price. Omitted → derived from hours × rate. */
  unitPriceCents?: Cents;
  /** retainer: months. */
  months?: number;
}

export interface ServiceSelection {
  id: string;
  serviceId: string;
  /** null for project-scoped services. */
  roomId: string | null;
  deliverables?: number;
  /** Owner override of the suggested hours. Requires a reason. */
  hoursOverrideCh?: CentiHours;
  overrideReason?: string;
  /** Override of the client rate for this line (project-specific). */
  rateOverrideCents?: Cents;
  billing: BillingConfig;
  tier: Tier;
  /** Optional add-on offered in the proposal, excluded from totals. */
  optional: boolean;
}

export const PURCHASING_MODELS = ["client_direct", "studio_resale", "studio_disclosed"] as const;
export type PurchasingModel = (typeof PURCHASING_MODELS)[number];

export const CUSTOM_LINE_KINDS = [
  "merchandise",
  "fabrication",
  "procurement_fee",
  "reimbursable",
  "allowance",
  "custom_fee",
] as const;
export type CustomLineKind = (typeof CUSTOM_LINE_KINDS)[number];

export interface CustomLine {
  id: string;
  kind: CustomLineKind;
  label: string;
  description: string;
  roomId: string | null;
  quantity: number;
  /** Studio acquisition cost per unit (merchandise, fabrication, reimbursable). */
  unitCostCents: Cents;
  /** Client price per unit. If omitted and markupPpm set → cost × (1 + markup). */
  unitPriceCents?: Cents;
  markupPpm?: Ppm;
  purchasingModel?: PurchasingModel;
  taxClass: TaxClass;
  tier: Tier;
  optional: boolean;
}

export const DISCOUNT_REASONS = [
  "founding",
  "returning",
  "portfolio",
  "multi_location",
  "promotional",
  "scope_reduction",
  "manual",
] as const;
export type DiscountReason = (typeof DISCOUNT_REASONS)[number];

/** Reasons that are mutually exclusive: at most one may apply to any line. */
export const EXCLUSIVE_DISCOUNT_REASONS: DiscountReason[] = [
  "founding",
  "returning",
  "portfolio",
  "multi_location",
  "promotional",
];

export interface Discount {
  id: string;
  reason: DiscountReason;
  scope: "project" | "room" | "line";
  /** room id or line (selection/custom line) id; null for project scope. */
  targetId: string | null;
  kind: "percent" | "amount";
  valuePpm?: Ppm;
  amountCents?: Cents;
  note: string;
  /** Merchandise/fabrication are excluded unless this is explicitly true. */
  appliesToGoods: boolean;
}

export interface Milestone {
  id: string;
  label: string;
  basis: "services" | "goods";
  sharePpm: Ppm;
  trigger: string;
}

export interface TaxProfile {
  id: string;
  name: string;
  jurisdiction: string;
  ratePpm: Ppm;
  taxableClasses: TaxClass[];
  /** Where the rate/classification came from (e.g. "CDTFA lookup 2026-12-01"). */
  source: string;
  /** Exempt transactions need a certificate reference and an authorizer. */
  exemption: { certificateRef: string; authorizedBy: string } | null;
}

export interface PricingSettings {
  targetMarginPpm: Ppm;
  restrictedMarginPpm: Ppm;
  /** Overhead allocated per labor hour (only for roles whose cost excludes overhead). */
  overheadPerHourCents: Cents;
  /** Rounding increment for suggested hours. */
  hourIncrementCh: CentiHours;
  complexityPpm: Record<Complexity, Ppm>;
}

export interface Project {
  id: string;
  name: string;
  complexity: Complexity;
  defaultRevisionRounds: number;
}

export interface EstimateInputs {
  project: Project;
  rooms: Room[];
  selections: ServiceSelection[];
  customLines: CustomLine[];
  discounts: Discount[];
  milestones: Milestone[];
  taxProfile: TaxProfile | null;
  settings: PricingSettings;
}

/* ───────────────────────── Estimate results ───────────────────────── */

export type LineCategory =
  | "professional"
  | "procurement"
  | "merchandise"
  | "fabrication"
  | "reimbursable"
  | "allowance";

/** Which margin bucket a line belongs to. Pass-through lines have none. */
export type MarginBucket = "services" | "goods" | "pass_through";

export interface AppliedDiscount {
  discountId: string;
  reason: DiscountReason;
  cents: Cents;
}

export interface HourBreakdownItem {
  label: string;
  ch: CentiHours;
}

export interface EstimateLine {
  id: string;
  source: "service" | "custom";
  serviceId: string | null;
  serviceCode: string | null;
  roomId: string | null;
  label: string;
  clientDescription: string;
  category: LineCategory;
  bucket: MarginBucket;
  method: BillingMethod;
  role: RoleCode | null;
  suggestedCh: CentiHours;
  hoursCh: CentiHours;
  clientRateCents: Cents;
  costRateCents: Cents;
  quantity: number;
  unitPriceCents: Cents;
  grossCents: Cents;
  discounts: AppliedDiscount[];
  netCents: Cents;
  laborCostCents: Cents;
  vendorCostCents: Cents;
  overheadCents: Cents;
  taxClass: TaxClass;
  taxable: boolean;
  taxCents: Cents;
  tier: Tier;
  optional: boolean;
  /** Client-direct merchandise: shown as a budget, never Otherwell revenue. */
  clientDirect: boolean;
  /** capped_hourly: not-to-exceed amount. */
  capCents: Cents | null;
  breakdown: HourBreakdownItem[];
  reasons: string[];
  qualifiedProfessional: string | null;
}

export interface BucketSummary {
  revenueCents: Cents;
  laborCostCents: Cents;
  vendorCostCents: Cents;
  overheadCents: Cents;
  contributionCents: Cents;
  marginPpm: Ppm | null;
}

export interface Issue {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  ref?: string;
}

export interface ScheduledPayment {
  milestoneId: string;
  label: string;
  basis: "services" | "goods";
  sharePpm: Ppm;
  amountCents: Cents;
  trigger: string;
}

export interface EstimateTotals {
  grossCents: Cents;
  discountCents: Cents;
  /** Contract value before tax: everything the client pays Otherwell (excl. client-direct). */
  contractCents: Cents;
  taxCents: Cents;
  totalWithTaxCents: Cents;
  servicesRevenueCents: Cents;
  goodsRevenueCents: Cents;
  merchandiseRevenueCents: Cents;
  fabricationRevenueCents: Cents;
  procurementRevenueCents: Cents;
  reimbursableCents: Cents;
  allowanceCents: Cents;
  clientDirectBudgetCents: Cents;
  optionalAddOnsCents: Cents;
  totalHoursCh: CentiHours;
  hoursByRole: Partial<Record<RoleCode, CentiHours>>;
  laborCostCents: Cents;
  vendorCostCents: Cents;
  overheadCents: Cents;
  services: BucketSummary;
  goods: BucketSummary;
  /** Blended across services + goods. Labelled clearly; never "net profit". */
  blended: BucketSummary;
  effectiveHourlyCents: Cents | null;
  feePerSqftCents: Cents | null;
  totalSqft: number;
  /** Services cost (labor + overhead): price at 0% contribution. */
  breakEvenServicesCents: Cents;
  /** Lowest services price meeting the restricted threshold. */
  minimumSustainableCents: Cents;
  /** Lowest services price meeting the target margin. */
  targetPriceCents: Cents;
  /** How much more services discount is possible while keeping the target. */
  discountHeadroomCents: Cents;
}

export interface EstimateResult {
  lines: EstimateLine[];
  optionalLines: EstimateLine[];
  /** Merchandise the client buys directly: a budget only, never Otherwell revenue. */
  clientDirectLines: EstimateLine[];
  totals: EstimateTotals;
  schedule: ScheduledPayment[];
  issues: Issue[];
  requiresOwnerApproval: boolean;
  approvalReasons: string[];
}
