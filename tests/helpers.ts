import type { Catalog } from "../src/domain/estimate";
import type { EstimateInputs, Room, ServiceSelection } from "../src/domain/types";
import { DEFAULT_MILESTONES, DEFAULT_RATE_CARD, DEFAULT_SERVICES, DEFAULT_SETTINGS } from "../src/seed/catalog";

export const catalog: Catalog = { services: DEFAULT_SERVICES, rateCard: DEFAULT_RATE_CARD };

export const svcId = (code: string) => {
  const s = DEFAULT_SERVICES.find((x) => x.code === code);
  if (!s) throw new Error(`no service ${code}`);
  return s.id;
};

let n = 0;
export const nextId = () => `t${++n}`;

export function mkRoom(p: Partial<Room> & { id: string; sqft: number }): Room {
  return {
    code: p.id,
    name: p.name ?? p.id,
    templateKey: "custom",
    complexity: "standard",
    condition: "renovation",
    repeatOfRoomId: null,
    revisionRounds: 2,
    notes: "",
    exclusions: "",
    dependencies: "",
    ...p,
  };
}

export function sel(code: string, roomId: string | null, extra: Partial<ServiceSelection> = {}): ServiceSelection {
  const s = DEFAULT_SERVICES.find((x) => x.code === code)!;
  return { id: nextId(), serviceId: s.id, roomId, billing: { method: s.defaultBilling }, tier: s.tier, optional: false, ...extra };
}

export function mkInputs(p: Partial<EstimateInputs> = {}): EstimateInputs {
  return {
    project: { id: "p1", name: "Test", complexity: "standard", defaultRevisionRounds: 2 },
    rooms: [],
    selections: [],
    customLines: [],
    discounts: [],
    milestones: DEFAULT_MILESTONES,
    taxProfile: {
      id: "tax1",
      name: "Test jurisdiction",
      jurisdiction: "Test County, CA",
      ratePpm: 92_500,
      taxableClasses: ["merchandise", "fabrication"],
      source: "test fixture",
      exemption: null,
    },
    settings: DEFAULT_SETTINGS,
    ...p,
  };
}
