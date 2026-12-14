/**
 * Custom furniture cost builder (Phase 3). Deterministic, integer cents.
 *
 *   design fee   = Σ design/detailing/shop-drawing hours × client rate     (professional services, not marked up)
 *   direct cost  = Σ included cost components (+ material waste % of materials)
 *   warranty     = direct cost × warranty allowance %
 *   contingency  = (direct cost + warranty) × contingency %                 (tracked separately until used)
 *   markup       = (direct cost + warranty + contingency) × markup %
 *   client price = direct cost + warranty + contingency + markup           (goods)
 *
 * When the subcontractor quote already includes labor and materials, separately entered materials,
 * waste and fabrication labor are excluded and flagged, so the same work is never costed twice.
 */
import { z } from "zod";
import { applyPpm, hoursTimesRate, sum, type Cents, type Ppm } from "./money";

export const FAB_HOUR_KINDS = ["design_hours", "technical_detailing", "shop_drawings"] as const;
export const FAB_COST_KINDS = [
  "materials", "fabrication_labor", "subcontractor_quote", "hardware", "upholstery", "finishes", "prototype",
  "packaging", "freight", "receiving", "installation", "other",
] as const;
export const FAB_KINDS = [...FAB_HOUR_KINDS, ...FAB_COST_KINDS] as const;
export type FabKind = (typeof FAB_KINDS)[number];

export const FAB_LABEL: Record<FabKind, string> = {
  design_hours: "Design hours", technical_detailing: "Technical detailing", shop_drawings: "Shop drawing review",
  materials: "Materials", fabrication_labor: "Fabrication labor", subcontractor_quote: "Subcontractor quote",
  hardware: "Hardware", upholstery: "Upholstery", finishes: "Finishes", prototype: "Prototype / mock-up",
  packaging: "Packaging", freight: "Freight", receiving: "Receiving", installation: "Installation", other: "Other",
};

const int = (min = 0, max = 10_000_000_000) => z.number().int().min(min).max(max);
export const fabComponentSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(FAB_KINDS),
  label: z.string().max(200),
  quantity: int(0, 100_000),
  unitCostCents: int(),
  /** Hour components only: centi-hours and the client billing rate. */
  hoursCh: int(0, 1_000_000).optional(),
  rateCents: int().optional(),
  costRateCents: int().optional(),
});
export type FabComponent = z.infer<typeof fabComponentSchema>;

export const fabInputsSchema = z.object({
  components: z.array(fabComponentSchema).max(200),
  wastePpm: int(0, 1_000_000),
  warrantyPpm: int(0, 1_000_000),
  contingencyPpm: int(0, 1_000_000),
  markupPpm: int(0, 5_000_000),
  quoteIncludesLaborAndMaterials: z.boolean(),
  contractType: z.enum(["fixed_price", "time_and_materials"]),
});
export type FabInputs = z.infer<typeof fabInputsSchema>;

export interface FabLine {
  id: string;
  kind: FabKind;
  label: string;
  amountCents: Cents;
  included: boolean;
  note: string;
}

export interface FabResult {
  lines: FabLine[];
  designFeeCents: Cents;
  designCostCents: Cents;
  materialsCents: Cents;
  wasteCents: Cents;
  directCostCents: Cents;
  warrantyCents: Cents;
  contingencyCents: Cents;
  markupCents: Cents;
  clientPriceCents: Cents;
  warnings: string[];
}

const EXCLUDED_WHEN_QUOTED: FabKind[] = ["materials", "fabrication_labor"];

export function computeFabrication(i: FabInputs): FabResult {
  const warnings: string[] = [];
  const hasQuote = i.components.some((c) => c.kind === "subcontractor_quote" && c.quantity * c.unitCostCents > 0);
  if (i.quoteIncludesLaborAndMaterials && !hasQuote) warnings.push("Marked as quote-inclusive, but no subcontractor quote is entered.");
  const lines: FabLine[] = i.components.map((c) => {
    const isHours = (FAB_HOUR_KINDS as readonly string[]).includes(c.kind);
    const amount = isHours ? hoursTimesRate(c.hoursCh ?? 0, c.rateCents ?? 0) : c.quantity * c.unitCostCents;
    const excluded = i.quoteIncludesLaborAndMaterials && EXCLUDED_WHEN_QUOTED.includes(c.kind);
    if (excluded && amount > 0) warnings.push(`${c.label || c.kind}: excluded — the subcontractor quote already includes labor and materials.`);
    return { id: c.id, kind: c.kind, label: c.label, amountCents: amount, included: !excluded, note: excluded ? "included in subcontractor quote" : isHours ? "design fee (services)" : "" };
  });
  const isHourKind = (k: FabKind) => (FAB_HOUR_KINDS as readonly string[]).includes(k);
  const designFeeCents = sum(lines.filter((l) => isHourKind(l.kind)).map((l) => l.amountCents));
  const designCostCents = sum(i.components.filter((c) => isHourKind(c.kind)).map((c) => hoursTimesRate(c.hoursCh ?? 0, c.costRateCents ?? 0)));
  const costLines = lines.filter((l) => !isHourKind(l.kind) && l.included);
  const materialsCents = sum(costLines.filter((l) => l.kind === "materials").map((l) => l.amountCents));
  const wasteCents = applyPpm(materialsCents, i.wastePpm);
  const directCostCents = sum(costLines.map((l) => l.amountCents)) + wasteCents;
  const warrantyCents = applyPpm(directCostCents, i.warrantyPpm);
  const contingencyCents = applyPpm(directCostCents + warrantyCents, i.contingencyPpm);
  const markupCents = applyPpm(directCostCents + warrantyCents + contingencyCents, i.markupPpm);
  if (i.markupPpm === 0 && directCostCents > 0) warnings.push("No markup: fabrication is resold at cost.");
  if (i.contractType === "time_and_materials") warnings.push("Time-and-materials: the price is an estimate; actual supplier bills are tracked against it.");
  return {
    lines, designFeeCents, designCostCents, materialsCents, wasteCents, directCostCents, warrantyCents, contingencyCents, markupCents,
    clientPriceCents: directCostCents + warrantyCents + contingencyCents + markupCents, warnings,
  };
}

