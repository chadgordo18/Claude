import type { Room, RoomTemplate, ServiceSelection, ServiceTemplate, Tier } from "./types";

export type IdGen = () => string;

export const randomId: IdGen = () =>
  globalThis.crypto?.randomUUID?.() ?? `id-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

/** A new room from a template, using the template's sensible defaults. */
export function roomFromTemplate(tpl: RoomTemplate, n: number, id: IdGen = randomId): Room {
  return {
    id: id(),
    code: `R${String(n).padStart(2, "0")}`,
    name: tpl.name,
    templateKey: tpl.key,
    sqft: tpl.defaultSqft,
    complexity: tpl.complexity,
    condition: "renovation",
    repeatOfRoomId: null,
    revisionRounds: 2,
    notes: tpl.notes,
    exclusions: "",
    dependencies: "",
  };
}

/** Room-scoped service selections the template suggests for a room. */
export function selectionsForRoom(
  room: Room,
  tpl: RoomTemplate,
  services: ServiceTemplate[],
  id: IdGen = randomId,
): ServiceSelection[] {
  const byCode = new Map(services.filter((s) => !s.archived && s.scope === "room").map((s) => [s.code, s]));
  return tpl.serviceCodes
    .map((code) => byCode.get(code))
    .filter((s): s is ServiceTemplate => !!s)
    .map((s) => ({
      id: id(),
      serviceId: s.id,
      roomId: room.id,
      deliverables: tpl.deliverables[s.code] ?? undefined,
      billing: { method: s.defaultBilling },
      tier: s.tier,
      optional: false,
    }));
}

/** Project-wide services up to a tier (each appears exactly once). */
export function projectSelections(services: ServiceTemplate[], upTo: Tier, id: IdGen = randomId): ServiceSelection[] {
  const rank = { essential: 0, enhanced: 1, comprehensive: 2 } as const;
  return services
    .filter((s) => !s.archived && s.scope === "project" && rank[s.tier] <= rank[upTo])
    .map((s) => ({ id: id(), serviceId: s.id, roomId: null, billing: { method: s.defaultBilling }, tier: s.tier, optional: false }));
}

/** Duplicate a room (and its selections) as a repeat of the original layout. */
export function repeatRoom(
  original: Room,
  selections: ServiceSelection[],
  n: number,
  id: IdGen = randomId,
  allRooms: Room[] = [],
): { room: Room; selections: ServiceSelection[] } {
  const sourceId = original.repeatOfRoomId ?? original.id;
  const source = allRooms.find((r) => r.id === sourceId) ?? original;
  const copyNumber = allRooms.filter((r) => r.repeatOfRoomId === sourceId).length + 2;
  const base = source.name.replace(/ \d+$/, "");
  const room: Room = {
    ...original,
    id: id(),
    code: `R${String(n).padStart(2, "0")}`,
    name: `${base} ${copyNumber}`,
    repeatOfRoomId: sourceId,
  };
  return {
    room,
    selections: selections
      .filter((s) => s.roomId === original.id)
      .map((s) => ({ ...s, id: id(), roomId: room.id, hoursOverrideCh: undefined, overrideReason: undefined })),
  };
}
