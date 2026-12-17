import { z } from "zod";
import {
  BILLING_METHODS,
  COMPLEXITY_LEVELS,
  CONDITIONS,
  CUSTOM_LINE_KINDS,
  DISCOUNT_REASONS,
  PURCHASING_MODELS,
  ROLE_CODES,
  SERVICE_CATEGORIES,
  TAX_CLASSES,
  TIERS,
} from "./types";

const int = (min = 0, max = Number.MAX_SAFE_INTEGER) => z.number().int().min(min).max(max);
const cents = int(0, 10_000_000_000); // ≤ $100M per value
const ppm = int(0, 1_000_000);
const ch = int(0, 10_000_000);
const id = z.string().min(1).max(64);
const text = (max = 4000) => z.string().max(max);

export const roomSchema = z.object({
  id,
  code: text(20),
  name: text(200).min(1),
  templateKey: text(60),
  sqft: int(0, 1_000_000),
  complexity: z.enum(COMPLEXITY_LEVELS),
  condition: z.enum(CONDITIONS),
  repeatOfRoomId: id.nullable(),
  revisionRounds: int(0, 20),
  notes: text(),
  exclusions: text(),
  dependencies: text(),
});

export const selectionSchema = z.object({
  id,
  serviceId: id,
  roomId: id.nullable(),
  deliverables: int(0, 1000).optional(),
  hoursOverrideCh: ch.optional(),
  overrideReason: text(500).optional(),
  rateOverrideCents: cents.optional(),
  billing: z.object({
    method: z.enum(BILLING_METHODS),
    fixedFeeCents: cents.optional(),
    capCh: ch.optional(),
    unitPriceCents: cents.optional(),
    months: int(1, 120).optional(),
  }),
  tier: z.enum(TIERS),
  optional: z.boolean(),
});

export const customLineSchema = z.object({
  id,
  kind: z.enum(CUSTOM_LINE_KINDS),
  label: text(200).min(1),
  description: text(),
  roomId: id.nullable(),
  quantity: int(0, 100_000),
  unitCostCents: cents,
  unitPriceCents: cents.optional(),
  markupPpm: int(0, 10_000_000).optional(),
  purchasingModel: z.enum(PURCHASING_MODELS).optional(),
  taxClass: z.enum(TAX_CLASSES),
  tier: z.enum(TIERS),
  optional: z.boolean(),
});

export const discountSchema = z.object({
  id,
  reason: z.enum(DISCOUNT_REASONS),
  scope: z.enum(["project", "room", "line"]),
  targetId: id.nullable(),
  kind: z.enum(["percent", "amount"]),
  valuePpm: ppm.optional(),
  amountCents: cents.optional(),
  note: text(500),
  appliesToGoods: z.boolean(),
});

export const milestoneSchema = z.object({
  id,
  label: text(200).min(1),
  basis: z.enum(["services", "goods"]),
  sharePpm: ppm,
  trigger: text(300),
});

export const taxProfileSchema = z.object({
  id,
  name: text(120).min(1),
  jurisdiction: text(200).min(1),
  ratePpm: int(0, 500_000),
  taxableClasses: z.array(z.enum(TAX_CLASSES)),
  source: text(300),
  exemption: z.object({ certificateRef: text(120), authorizedBy: text(120) }).nullable(),
});

export const proposalTextSchema = z.object({
  objectives: text(6000),
  clientResponsibilities: text(6000),
  exclusions: text(6000),
  revisionPolicy: text(3000),
  additionalWorkPolicy: text(3000),
  billingIncrementNote: text(1000),
});

/** What a client of the API may send for a draft. Settings and rate card come from the server. */
export const draftInputsSchema = z.object({
  projectComplexity: z.enum(COMPLEXITY_LEVELS),
  defaultRevisionRounds: int(0, 20),
  rooms: z.array(roomSchema).max(300),
  selections: z.array(selectionSchema).max(5000),
  customLines: z.array(customLineSchema).max(2000),
  discounts: z.array(discountSchema).max(50),
  milestones: z.array(milestoneSchema).max(24),
  taxProfileId: id.nullable(),
  proposal: proposalTextSchema,
});
export type DraftInputs = z.infer<typeof draftInputsSchema>;

export const serviceTemplateSchema = z.object({
  code: text(40).min(2).regex(/^[A-Z0-9-]+$/, "Use capitals, digits and dashes"),
  name: text(200).min(1),
  category: z.enum(SERVICE_CATEGORIES),
  scope: z.enum(["project", "room"]),
  role: z.enum(ROLE_CODES),
  baselineCh: ch,
  perKSqftCh: ch,
  perRoomCh: ch,
  perDeliverableCh: ch,
  defaultDeliverables: int(0, 1000),
  deliverableLabel: text(60),
  complexitySensitive: z.boolean(),
  revisionCh: ch,
  coordinationPpm: ppm,
  minCh: ch,
  maxCh: ch.nullable(),
  reuseEligible: z.boolean(),
  reusePpm: ppm,
  defaultBilling: z.enum(BILLING_METHODS),
  taxClass: z.enum(TAX_CLASSES),
  tier: z.enum(TIERS),
  clientDescription: text(),
  internalNotes: text(),
  requiresQualifiedProfessional: text(300).nullable(),
  archived: z.boolean(),
}).refine((s) => s.maxCh === null || s.maxCh >= s.minCh, { message: "Maximum hours must be at least the minimum", path: ["maxCh"] });

const costBasisSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("employee"), baseHourlyCents: cents, burdenPpm: int(0, 2_000_000) }),
  z.object({ kind: z.literal("contractor"), contractorHourlyCents: cents }),
  z.object({ kind: z.literal("owner_imputed"), imputedHourlyCents: cents }),
  z.object({ kind: z.literal("assumption"), hourlyCents: cents }),
]);

export const rateCardVersionSchema = z.object({
  note: text(500).min(1, "Explain the rate change"),
  roles: z.array(
    z.object({
      code: z.enum(ROLE_CODES),
      name: text(120).min(1),
      clientRateCents: cents,
      costBasis: costBasisSchema,
      costIncludesOverhead: z.boolean(),
    }),
  ).length(ROLE_CODES.length),
});

export const settingsSchema = z.object({
  targetMarginPpm: int(0, 999_999),
  restrictedMarginPpm: int(0, 999_999),
  overheadPerHourCents: cents,
  hourIncrementCh: int(1, 100),
  complexityPpm: z.object({ standard: int(500_000, 3_000_000), elevated: int(500_000, 3_000_000), complex: int(500_000, 3_000_000), specialized: int(500_000, 3_000_000) }),
  proposalValidDays: int(1, 365),
}).refine((s) => s.restrictedMarginPpm <= s.targetMarginPpm, { message: "The restricted threshold cannot exceed the target margin", path: ["restrictedMarginPpm"] });

export const clientSchema = z.object({
  name: text(200).min(1),
  businessName: text(200),
  industry: text(120),
  facilityType: text(120),
  website: text(300),
  notes: text(),
  sourceLeadId: z.string().uuid().nullable().optional(),
  contact: z.object({ name: text(200), title: text(120), email: text(200), phone: text(60) }).optional(),
});

/** Section 4 intake. Patient-identifiable medical information is never requested. */
export const intakeSchema = z.object({
  existingVsNew: z.enum(CONDITIONS),
  squareFootage: int(0, 1_000_000).nullable(),
  roomCount: int(0, 500).nullable(),
  budgetCents: cents.nullable(),
  targetOpening: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  desiredCompletion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  operationalChallenges: text(),
  experienceObjectives: text(),
  designPreferences: text(),
  furnitureRequirements: text(),
  specialistDependencies: text(),
  implementationSupport: text(1000),
  discoveryNotes: text(20_000),
});

export const projectSchema = z.object({
  clientId: z.string().uuid(),
  name: text(200).min(1),
  location: text(300),
  facilityType: text(120),
  complexity: z.enum(COMPLEXITY_LEVELS),
  /** The site's ZIP code, used for the sales-tax rate. */
  siteZip: z.string().trim().regex(/^\d{5}$/, "Enter a 5-digit ZIP code.").nullable().optional(),
  intake: intakeSchema,
});
