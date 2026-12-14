import type {
  BillingMethod,
  Milestone,
  PricingSettings,
  RateCard,
  RoleCode,
  RoomTemplate,
  ServiceCategory,
  ServiceTemplate,
  TaxClass,
  Tier,
} from "../domain/types";

/**
 * PROVISIONAL planning defaults from the V2.0 spec, Section 7.
 * These are not market compensation guarantees or mandatory rates. Edit them in Settings.
 */
export const DEFAULT_RATE_CARD: RateCard = {
  id: "rc-default",
  versionId: "rcv-default-1",
  versionNumber: 1,
  name: "Otherwell provisional rates",
  roles: {
    principal: { code: "principal", name: "Principal design", clientRateCents: 17500, costBasis: { kind: "owner_imputed", imputedHourlyCents: 7500 }, costIncludesOverhead: false },
    clinical: { code: "clinical", name: "Clinical experience & operational consulting", clientRateCents: 15000, costBasis: { kind: "assumption", hourlyCents: 7000 }, costIncludesOverhead: false },
    designer: { code: "designer", name: "Interior designer", clientRateCents: 13500, costBasis: { kind: "assumption", hourlyCents: 4500 }, costIncludesOverhead: false },
    technical: { code: "technical", name: "Technical design & visualization", clientRateCents: 11000, costBasis: { kind: "assumption", hourlyCents: 4000 }, costIncludesOverhead: false },
    pm: { code: "pm", name: "Project management", clientRateCents: 10000, costBasis: { kind: "assumption", hourlyCents: 4000 }, costIncludesOverhead: false },
    procurement: { code: "procurement", name: "Procurement specialist", clientRateCents: 8500, costBasis: { kind: "assumption", hourlyCents: 3000 }, costIncludesOverhead: false },
    junior: { code: "junior", name: "Junior designer", clientRateCents: 7500, costBasis: { kind: "assumption", hourlyCents: 3000 }, costIncludesOverhead: false },
  },
};

export const DEFAULT_SETTINGS: PricingSettings = {
  targetMarginPpm: 400_000,
  restrictedMarginPpm: 250_000,
  overheadPerHourCents: 0,
  hourIncrementCh: 25,
  complexityPpm: { standard: 1_000_000, elevated: 1_150_000, complex: 1_300_000, specialized: 1_500_000 },
};

export const DEFAULT_MILESTONES: Milestone[] = [
  { id: "ms-deposit", label: "Professional services deposit", basis: "services", sharePpm: 400_000, trigger: "On signed agreement" },
  { id: "ms-concept", label: "Concept approval", basis: "services", sharePpm: 300_000, trigger: "On client approval of concept" },
  { id: "ms-final", label: "Final deliverables", basis: "services", sharePpm: 300_000, trigger: "On delivery of final documents" },
  { id: "ms-goods", label: "Furniture purchase authorization", basis: "goods", sharePpm: 1_000_000, trigger: "On written approval of each furniture selection, before ordering" },
];

interface SvcOpts {
  baseline?: number;
  perK?: number;
  perRoom?: number;
  perDeliv?: number;
  deliverables?: number;
  deliverableLabel?: string;
  complexity?: boolean;
  revision?: number;
  coord?: number;
  min?: number;
  max?: number | null;
  reuse?: number | null;
  billing?: BillingMethod;
  tax?: TaxClass;
  tier?: Tier;
  qualified?: string | null;
  notes?: string;
}

function svc(
  code: string,
  name: string,
  category: ServiceCategory,
  scope: "project" | "room",
  role: RoleCode,
  description: string,
  o: SvcOpts = {},
): ServiceTemplate {
  return {
    id: `svc-${code.toLowerCase()}`,
    code,
    name,
    category,
    scope,
    role,
    baselineCh: o.baseline ?? 0,
    perKSqftCh: o.perK ?? 0,
    perRoomCh: o.perRoom ?? 0,
    perDeliverableCh: o.perDeliv ?? 0,
    defaultDeliverables: o.deliverables ?? 0,
    deliverableLabel: o.deliverableLabel ?? "deliverables",
    complexitySensitive: o.complexity ?? false,
    revisionCh: o.revision ?? 0,
    coordinationPpm: o.coord ?? 0,
    minCh: o.min ?? 0,
    maxCh: o.max ?? null,
    reuseEligible: o.reuse !== undefined && o.reuse !== null,
    reusePpm: o.reuse ?? 1_000_000,
    defaultBilling: o.billing ?? "fixed_fee",
    taxClass: o.tax ?? "professional_service",
    tier: o.tier ?? "essential",
    clientDescription: description,
    internalNotes: o.notes ?? "",
    requiresQualifiedProfessional: o.qualified ?? null,
    archived: false,
  };
}

export const DEFAULT_SERVICES: ServiceTemplate[] = [
  // DISCOVERY
  svc("DIS-CONSULT", "Discovery consultation", "discovery", "project", "principal",
    "A focused working session to understand goals, patient and staff experience priorities, budget and timeline.",
    { baseline: 300, coord: 100_000, min: 200, max: 800 }),
  svc("DIS-SITE", "Site assessment", "discovery", "project", "designer",
    "On-site review and measurement of existing conditions, light, circulation and constraints.",
    { baseline: 200, perK: 100, perRoom: 25, min: 300, max: 2400, billing: "hourly_estimated", notes: "Travel billed separately as a reimbursable." }),
  svc("DIS-NEEDS", "Client needs analysis", "discovery", "project", "clinical",
    "Structured analysis of clinical model, services, staffing and space requirements as described by the client.",
    { baseline: 400, perRoom: 25, min: 300 }),
  svc("DIS-EXISTING", "Existing environment review", "discovery", "project", "designer",
    "Review of existing furniture, finishes and layouts to identify what to keep, adapt or replace.",
    { baseline: 200, perK: 50, perRoom: 25, tier: "enhanced" }),
  svc("DIS-BRAND", "Brand alignment", "discovery", "project", "principal",
    "Translation of the practice's brand and values into an interior design direction.",
    { baseline: 200, perDeliv: 200, deliverables: 1, deliverableLabel: "direction memos", tier: "enhanced" }),

  // OTHERWELL EXPERIENCE
  svc("EXP-AUDIT", "Otherwell Experience Audit", "experience", "project", "clinical",
    "A structured audit of the patient, family and staff experience across every touchpoint of the facility.",
    { baseline: 800, perK: 50, perRoom: 50, complexity: true, revision: 100, coord: 50_000, min: 800, tier: "enhanced" }),
  svc("EXP-WORKBOOK", "Field Workbook", "experience", "project", "clinical",
    "A practical workbook documenting observations, measurements and opportunities captured on site.",
    { baseline: 200, perDeliv: 400, deliverables: 1, deliverableLabel: "workbooks", tier: "enhanced" }),
  svc("EXP-FRICTION", "Friction Map", "experience", "project", "clinical",
    "A visual map of points where the environment creates stress, confusion or inefficiency.",
    { baseline: 300, perRoom: 50, complexity: true, tier: "enhanced" }),
  svc("EXP-MATRIX", "Opportunity Matrix", "experience", "project", "principal",
    "A prioritized matrix of design opportunities ranked by experience impact and implementation effort.",
    { baseline: 400, perRoom: 25, tier: "enhanced" }),
  svc("EXP-JOURNEY", "Patient journey mapping", "experience", "project", "clinical",
    "Mapping of the end-to-end patient journey from arrival to departure, without collecting patient-identifiable information.",
    { baseline: 600, perRoom: 25, complexity: true, revision: 100, tier: "enhanced" }),
  svc("EXP-WORKFLOW", "Staff workflow analysis", "experience", "project", "clinical",
    "Analysis of staff movement, handoffs and support spaces to reduce friction and improve care delivery.",
    { baseline: 500, perRoom: 25, complexity: true, tier: "comprehensive" }),
  svc("EXP-OPS", "Operational experience recommendations", "experience", "project", "clinical",
    "Written recommendations connecting environment, operations and experience. Not clinical or regulatory advice.",
    { baseline: 300, perDeliv: 200, deliverables: 1, deliverableLabel: "recommendation reports", tier: "comprehensive" }),

  // DESIGN (room-scoped work carries reuse rules for repeated rooms)
  svc("DES-CONCEPT", "Concept development", "design", "room", "principal",
    "Design concept for the room: spatial idea, atmosphere, materials direction and experience intent.",
    { baseline: 100, perK: 300, perRoom: 300, complexity: true, revision: 150, min: 200, reuse: 250_000 }),
  svc("DES-MOOD", "Mood boards", "design", "room", "designer",
    "Curated mood boards communicating palette, texture, furniture character and lighting mood.",
    { perDeliv: 200, deliverables: 1, deliverableLabel: "boards", revision: 50, reuse: 200_000 }),
  svc("DES-PLAN", "Space planning", "design", "room", "designer",
    "Layout of the room for function, circulation, privacy and comfort.",
    { baseline: 50, perK: 400, perRoom: 150, complexity: true, revision: 100, min: 150, reuse: 300_000 }),
  svc("DES-PALETTE", "Color and material palettes", "design", "project", "designer",
    "A coordinated palette of colors, finishes and materials for the facility.",
    { baseline: 400, perRoom: 50, revision: 100 }),
  svc("DES-FURNLAYOUT", "Furniture layouts", "design", "room", "designer",
    "Furniture placement plans showing pieces, clearances and relationships.",
    { perK: 200, perRoom: 150, complexity: true, revision: 75, reuse: 300_000 }),
  svc("DES-LIGHT", "Lighting concepts", "design", "room", "technical",
    "Lighting design intent: layers, color temperature, dimming and mood. Design intent only.",
    { perK: 150, perRoom: 100, complexity: true, reuse: 300_000, tier: "enhanced",
      qualified: "licensed electrical engineer or lighting designer for engineered lighting and code compliance" }),
  svc("DES-ACOUSTIC", "Acoustic and privacy considerations", "design", "room", "designer",
    "Design recommendations for speech privacy, sound absorption and visual privacy.",
    { perK: 100, perRoom: 100, complexity: true, reuse: 400_000, tier: "enhanced",
      qualified: "acoustical consultant where speech-privacy performance must be verified" }),
  svc("DES-SENSORY", "Sensory environment recommendations", "design", "room", "clinical",
    "Recommendations on light, sound, scent, texture and thermal comfort to support calm and regulation.",
    { perRoom: 100, perK: 50, reuse: 300_000, tier: "enhanced" }),
  svc("DES-WAYFIND", "Wayfinding concepts", "design", "project", "designer",
    "Wayfinding concept that helps patients and visitors navigate calmly.",
    { baseline: 300, perRoom: 25, tier: "comprehensive",
      qualified: "architect or code consultant for accessible signage requirements" }),
  svc("DES-FINISH", "Finish specifications", "design", "room", "technical",
    "Specification of finishes for the room. Room-specific: verified for each room even when layouts repeat.",
    { perK: 100, perRoom: 100, min: 50 }),

  // DOCUMENTATION
  svc("DOC-PRES", "Presentation drawings", "documentation", "project", "technical",
    "Client presentation drawings communicating the design.",
    { baseline: 200, perDeliv: 150, deliverables: 4, deliverableLabel: "sheets", revision: 100 }),
  svc("DOC-2D", "2D layouts", "documentation", "room", "technical",
    "Dimensioned 2D layouts for the room (design intent, not construction documents).",
    { perK: 100, perRoom: 100, reuse: 400_000 }),
  svc("DOC-3D", "3D visualization", "documentation", "room", "technical",
    "3D visualization views of the room.",
    { perDeliv: 400, deliverables: 1, deliverableLabel: "views", reuse: 100_000, tier: "enhanced", billing: "per_deliverable" }),
  svc("DOC-RENDERREV", "Rendering revisions", "documentation", "room", "technical",
    "Additional rendering revision rounds beyond those included.",
    { perDeliv: 150, deliverables: 1, deliverableLabel: "revision rounds", tier: "comprehensive", billing: "per_deliverable" }),
  svc("DOC-FURNSCHED", "Furniture schedules", "documentation", "room", "procurement",
    "Furniture schedule with quantities, specifications and sources. Quantities are verified per room.",
    { perRoom: 100, perDeliv: 25, deliverables: 10, deliverableLabel: "items" }),
  svc("DOC-FINSCHED", "Finish schedules", "documentation", "project", "technical",
    "Consolidated finish schedule for the facility.",
    { baseline: 200, perRoom: 50 }),
  svc("DOC-VENDOR", "Vendor coordination", "documentation", "project", "pm",
    "Coordination with furniture, fabrication and finish vendors.",
    { baseline: 200, perRoom: 50, tier: "enhanced", billing: "hourly_estimated" }),
  svc("DOC-SPECIALIST", "Specialist coordination", "documentation", "project", "pm",
    "Coordination with the client's architects, engineers, contractors and consultants.",
    { baseline: 300, perRoom: 25, tier: "comprehensive", billing: "hourly_estimated",
      qualified: "architect, engineer, contractor or regulatory consultant (Otherwell coordinates; it does not provide their services)" }),

  // IMPLEMENTATION
  svc("IMP-SITEVISIT", "Site visits", "implementation", "project", "pm",
    "Scheduled site visits during implementation.",
    { perDeliv: 300, deliverables: 3, deliverableLabel: "visits", tier: "enhanced", billing: "per_deliverable" }),
  svc("IMP-INSTALL", "Installation oversight", "implementation", "project", "pm",
    "Oversight of furniture and decor installation against the design intent.",
    { baseline: 400, perRoom: 100, tier: "comprehensive", billing: "hourly_estimated" }),
  svc("IMP-COORD", "Project coordination", "implementation", "project", "pm",
    "Ongoing coordination, scheduling and communication through implementation.",
    { baseline: 400, perK: 50, perRoom: 50, tier: "enhanced", billing: "hourly_estimated" }),
  svc("IMP-RECEIVE", "Furniture receiving coordination", "implementation", "project", "procurement",
    "Coordination of deliveries, receiving, inspection and damage claims.",
    { baseline: 200, perRoom: 50, tier: "enhanced", billing: "hourly_estimated" }),
  svc("IMP-PUNCH", "Deficiency and punch-list review", "implementation", "project", "designer",
    "Walkthrough and punch list of deficiencies against the design.",
    { baseline: 200, perRoom: 50, tier: "enhanced" }),
  svc("IMP-POE", "Post-occupancy assessment", "implementation", "project", "clinical",
    "Assessment after opening of how the space supports patients and staff.",
    { baseline: 600, perRoom: 25, tier: "comprehensive" }),
  svc("IMP-PROCURE", "Procurement management", "implementation", "project", "procurement",
    "Sourcing, quoting, ordering and tracking of studio-managed furniture purchases.",
    { baseline: 300, perDeliv: 25, deliverables: 20, deliverableLabel: "items", tier: "enhanced", billing: "hourly_estimated" }),
];

const CLINICAL_NOTE =
  "Room classification does not establish clinical or regulatory requirements. Confirm equipment, monitoring, egress, accessibility and licensing needs with the client's clinical team and licensed professionals.";

const core = ["DES-CONCEPT", "DES-MOOD", "DES-PLAN", "DES-FURNLAYOUT", "DES-FINISH", "DOC-2D", "DOC-FURNSCHED"];
const treatment = [...core, "DES-LIGHT", "DES-ACOUSTIC", "DES-SENSORY"];

function room(key: string, name: string, sqft: number, complexity: RoomTemplate["complexity"], codes: string[], deliverables: Record<string, number> = {}, notes = ""): RoomTemplate {
  return { key, name, defaultSqft: sqft, complexity, serviceCodes: codes, deliverables, notes };
}

export const DEFAULT_ROOM_TEMPLATES: RoomTemplate[] = [
  room("reception", "Reception and waiting", 600, "elevated", [...core, "DES-LIGHT", "DES-ACOUSTIC", "DOC-3D"], { "DOC-FURNSCHED": 18, "DOC-3D": 2 }),
  room("lounge", "Wellness lounge", 400, "elevated", [...core, "DES-LIGHT", "DES-SENSORY", "DOC-3D"], { "DOC-FURNSCHED": 14 }),
  room("consult", "Consultation room", 150, "standard", [...core, "DES-ACOUSTIC"], { "DOC-FURNSCHED": 8 }),
  room("ketamine", "Ketamine treatment room", 180, "complex", treatment, { "DOC-FURNSCHED": 10 }, CLINICAL_NOTE),
  room("spravato", "Spravato treatment room", 140, "complex", treatment, { "DOC-FURNSCHED": 8 }, CLINICAL_NOTE),
  room("iv", "IV infusion suite", 500, "complex", [...treatment, "DOC-3D"], { "DOC-FURNSCHED": 20 }, CLINICAL_NOTE),
  room("tms", "TMS treatment room", 160, "complex", treatment, { "DOC-FURNSCHED": 6 }, CLINICAL_NOTE),
  room("recovery", "Recovery room", 150, "elevated", treatment, { "DOC-FURNSCHED": 6 }, CLINICAL_NOTE),
  room("massage", "Massage and bodywork room", 140, "standard", [...core, "DES-LIGHT", "DES-SENSORY", "DES-ACOUSTIC"], { "DOC-FURNSCHED": 6 }),
  room("spa", "Spa and aesthetic treatment room", 160, "elevated", [...core, "DES-LIGHT", "DES-SENSORY"], { "DOC-FURNSCHED": 8 }, CLINICAL_NOTE),
  room("thermal", "Sauna and cold therapy environment", 220, "specialized", [...core, "DES-LIGHT", "DES-SENSORY"], { "DOC-FURNSCHED": 6 },
    "Heat, moisture, electrical and ventilation requirements must be engineered and verified by qualified professionals and the equipment manufacturer."),
  room("longevity", "Longevity assessment room", 200, "elevated", [...core, "DES-LIGHT", "DES-ACOUSTIC"], { "DOC-FURNSCHED": 8 }, CLINICAL_NOTE),
  room("staff", "Staff workroom", 250, "standard", core, { "DOC-FURNSCHED": 10 }),
  room("storage", "Medication and supply storage", 80, "elevated", ["DES-PLAN", "DES-FINISH", "DOC-2D", "DOC-FURNSCHED"], { "DOC-FURNSCHED": 4 },
    "Medication storage security, temperature and access requirements are set by the client's licensing and pharmacy rules; Otherwell design addresses layout and finishes only."),
  room("restroom", "Restroom", 60, "standard", ["DES-MOOD", "DES-FINISH", "DOC-2D", "DOC-FURNSCHED"], { "DOC-FURNSCHED": 4 },
    "Accessibility clearances and plumbing are confirmed by the architect/contractor."),
  room("circulation", "Circulation and common areas", 400, "standard", ["DES-CONCEPT", "DES-PLAN", "DES-FINISH", "DES-LIGHT", "DOC-2D"], {}),
  room("custom", "Custom room type", 200, "standard", core, {}),
];
