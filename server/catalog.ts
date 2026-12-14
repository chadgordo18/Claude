import { loadedCostCents } from "../src/domain/rates";
import type {
  CostBasis,
  PricingSettings,
  RateCard,
  RateCardRole,
  RoleCode,
  RoomTemplate,
  ServiceTemplate,
  TaxProfile,
} from "../src/domain/types";
import { DEFAULT_RATE_CARD, DEFAULT_ROOM_TEMPLATES, DEFAULT_SERVICES, DEFAULT_SETTINGS } from "../src/seed/catalog";
import type { Tx } from "./db";

type Row = Record<string, any>;

export interface OrgSettings extends PricingSettings {
  proposalValidDays: number;
}

export function rowToService(r: Row): ServiceTemplate {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    category: r.category,
    scope: r.scope,
    role: r.role_code,
    baselineCh: r.baseline_ch,
    perKSqftCh: r.per_ksqft_ch,
    perRoomCh: r.per_room_ch,
    perDeliverableCh: r.per_deliverable_ch,
    defaultDeliverables: r.default_deliverables,
    deliverableLabel: r.deliverable_label,
    complexitySensitive: r.complexity_sensitive,
    revisionCh: r.revision_ch,
    coordinationPpm: r.coordination_ppm,
    minCh: r.min_ch,
    maxCh: r.max_ch,
    reuseEligible: r.reuse_eligible,
    reusePpm: r.reuse_ppm,
    defaultBilling: r.default_billing,
    taxClass: r.tax_class,
    tier: r.tier,
    clientDescription: r.client_description,
    internalNotes: r.internal_notes,
    requiresQualifiedProfessional: r.requires_qualified_professional,
    archived: r.archived,
  };
}

export const SERVICE_COLUMNS = [
  "code", "name", "category", "scope", "role_code", "baseline_ch", "per_ksqft_ch", "per_room_ch",
  "per_deliverable_ch", "default_deliverables", "deliverable_label", "complexity_sensitive", "revision_ch",
  "coordination_ppm", "min_ch", "max_ch", "reuse_eligible", "reuse_ppm", "default_billing", "tax_class", "tier",
  "client_description", "internal_notes", "requires_qualified_professional", "archived",
] as const;

export function serviceToValues(s: Omit<ServiceTemplate, "id">): unknown[] {
  return [
    s.code, s.name, s.category, s.scope, s.role, s.baselineCh, s.perKSqftCh, s.perRoomCh, s.perDeliverableCh,
    s.defaultDeliverables, s.deliverableLabel, s.complexitySensitive, s.revisionCh, s.coordinationPpm, s.minCh,
    s.maxCh, s.reuseEligible, s.reuseEligible ? s.reusePpm : 1_000_000, s.defaultBilling, s.taxClass, s.tier,
    s.clientDescription, s.internalNotes, s.requiresQualifiedProfessional, s.archived,
  ];
}

export function rowToRoomTemplate(r: Row): RoomTemplate {
  return {
    key: r.key,
    name: r.name,
    defaultSqft: r.default_sqft,
    complexity: r.complexity,
    serviceCodes: r.service_codes,
    deliverables: r.deliverables,
    notes: r.notes,
  };
}

export function rowToTaxProfile(r: Row): TaxProfile {
  return {
    id: r.id,
    name: r.name,
    jurisdiction: r.jurisdiction,
    ratePpm: r.rate_ppm,
    taxableClasses: parsePgArray(r.taxable_classes) as TaxProfile["taxableClasses"],
    source: r.source,
    exemption: null,
  };
}

/** PGlite returns enum arrays as text like "{a,b}"; postgres.js may return arrays. */
export function parsePgArray(v: unknown): string[] {
  if (Array.isArray(v)) return v as string[];
  if (typeof v === "string") return v.replace(/^\{|\}$/g, "").split(",").filter(Boolean);
  return [];
}

export async function loadSettings(tx: Tx, orgId: string): Promise<OrgSettings> {
  const [s] = await tx.query("SELECT * FROM pricing_settings WHERE org_id = $1", [orgId]);
  if (!s) return { ...DEFAULT_SETTINGS, proposalValidDays: 30 };
  return {
    targetMarginPpm: s.target_margin_ppm,
    restrictedMarginPpm: s.restricted_margin_ppm,
    overheadPerHourCents: Number(s.overhead_per_hour_cents),
    hourIncrementCh: s.hour_increment_ch,
    complexityPpm: s.complexity_ppm,
    proposalValidDays: s.proposal_valid_days,
  };
}

export async function currentRateCardVersionId(tx: Tx, orgId: string): Promise<string> {
  const [v] = await tx.query(
    `SELECT v.id FROM rate_card_versions v JOIN rate_cards c ON c.id = v.rate_card_id
     WHERE c.org_id = $1 AND c.is_default ORDER BY v.version_number DESC LIMIT 1`,
    [orgId],
  );
  if (!v) throw new Error("organization has no rate card");
  return v.id;
}

/**
 * Loads a rate card version. With includeCosts = false, internal costs are zeroed so the
 * caller can never leak them (used for non-finance staff).
 */
export async function loadRateCard(tx: Tx, versionId: string, includeCosts: boolean): Promise<RateCard> {
  const [v] = await tx.query(
    `SELECT v.*, c.name AS card_name FROM rate_card_versions v JOIN rate_cards c ON c.id = v.rate_card_id WHERE v.id = $1`,
    [versionId],
  );
  if (!v) throw new Error("rate card version not found");
  const roles = await tx.query("SELECT * FROM rate_card_roles WHERE version_id = $1", [versionId]);
  const costs = includeCosts ? await tx.query("SELECT * FROM rate_card_role_costs WHERE version_id = $1", [versionId]) : [];
  const byRole = new Map(costs.map((c) => [c.role_code, c]));
  const out = {} as Record<RoleCode, RateCardRole>;
  for (const r of roles) {
    const c = byRole.get(r.role_code);
    out[r.role_code as RoleCode] = {
      code: r.role_code,
      name: r.name,
      clientRateCents: Number(r.client_rate_cents),
      costBasis: c ? (c.cost_basis as CostBasis) : { kind: "assumption", hourlyCents: 0 },
      costIncludesOverhead: c ? c.cost_includes_overhead : false,
    };
  }
  return { id: v.rate_card_id, versionId: v.id, versionNumber: v.version_number, name: v.card_name, roles: out };
}

export async function loadServices(tx: Tx, orgId: string): Promise<ServiceTemplate[]> {
  return (await tx.query("SELECT * FROM service_templates WHERE org_id = $1 ORDER BY category, code", [orgId])).map(rowToService);
}

/** Creates an organization with the provisional defaults. Runs as system. */
export async function bootstrapOrganization(
  tx: Tx,
  opts: { name: string; ownerUserId: string; ownerName: string },
): Promise<string> {
  const [org] = await tx.query("INSERT INTO organizations (name) VALUES ($1) RETURNING id", [opts.name]);
  const orgId = org!.id as string;
  await tx.query(
    "INSERT INTO organization_memberships (org_id, user_id, role, display_name) VALUES ($1, $2, 'owner', $3)",
    [orgId, opts.ownerUserId, opts.ownerName],
  );
  const s = DEFAULT_SETTINGS;
  await tx.query(
    `INSERT INTO pricing_settings (org_id, target_margin_ppm, restricted_margin_ppm, overhead_per_hour_cents, hour_increment_ch, complexity_ppm)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, s.targetMarginPpm, s.restrictedMarginPpm, s.overheadPerHourCents, s.hourIncrementCh, JSON.stringify(s.complexityPpm)],
  );
  const [card] = await tx.query(
    "INSERT INTO rate_cards (org_id, name, is_default) VALUES ($1, $2, true) RETURNING id",
    [orgId, DEFAULT_RATE_CARD.name],
  );
  const [ver] = await tx.query(
    "INSERT INTO rate_card_versions (org_id, rate_card_id, version_number, note, created_by) VALUES ($1, $2, 1, $3, $4) RETURNING id",
    [orgId, card!.id, "Provisional planning defaults (spec V2.0 §7)", opts.ownerUserId],
  );
  for (const r of Object.values(DEFAULT_RATE_CARD.roles)) {
    await tx.query(
      "INSERT INTO rate_card_roles (org_id, version_id, role_code, name, client_rate_cents) VALUES ($1, $2, $3, $4, $5)",
      [orgId, ver!.id, r.code, r.name, r.clientRateCents],
    );
    await tx.query(
      `INSERT INTO rate_card_role_costs (org_id, version_id, role_code, cost_basis, cost_rate_cents, cost_includes_overhead)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, ver!.id, r.code, JSON.stringify(r.costBasis), loadedCostCents(r.costBasis), r.costIncludesOverhead],
    );
  }
  const cols = SERVICE_COLUMNS.join(", ");
  const ph = SERVICE_COLUMNS.map((_, i) => `$${i + 2}`).join(", ");
  for (const svc of DEFAULT_SERVICES) {
    await tx.query(`INSERT INTO service_templates (org_id, ${cols}) VALUES ($1, ${ph})`, [orgId, ...serviceToValues(svc)]);
  }
  for (const t of DEFAULT_ROOM_TEMPLATES) {
    await tx.query(
      `INSERT INTO room_templates (org_id, key, name, default_sqft, complexity, service_codes, deliverables, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orgId, t.key, t.name, t.defaultSqft, t.complexity, t.serviceCodes, JSON.stringify(t.deliverables), t.notes],
    );
  }
  await tx.query(
    `INSERT INTO service_packages (org_id, name, description, service_codes) VALUES
     ($1, 'Otherwell Experience package', 'Audit, workbook, friction map and opportunity matrix', $2),
     ($1, 'Discovery essentials', 'Consultation, site assessment and needs analysis', $3)`,
    [orgId, ["EXP-AUDIT", "EXP-WORKBOOK", "EXP-FRICTION", "EXP-MATRIX"], ["DIS-CONSULT", "DIS-SITE", "DIS-NEEDS"]],
  );
  return orgId;
}
