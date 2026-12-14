import { applyPpm, formatHours, formatPpm, mulDiv, PPM_ONE, roundHours, type CentiHours, type Ppm } from "./money";
import type { Complexity, HourBreakdownItem, ServiceTemplate } from "./types";

export interface HourContext {
  /** Area the task covers: the room's sq ft, or the project total for project-scope work. */
  sqft: number;
  /** Rooms the task covers: 1 for a room-scope task, the room count for project scope. */
  rooms: number;
  deliverables: number;
  complexity: Complexity;
  complexityPpm: Ppm;
  revisionRounds: number;
  /** True when this room repeats a reference room's design. */
  repeated: boolean;
  incrementCh: CentiHours;
}

export interface HourSuggestion {
  hoursCh: CentiHours;
  breakdown: HourBreakdownItem[];
  reasons: string[];
}

const h = formatHours;

/**
 * Suggested hours for one task.
 *
 *   variable     = area + per-room + per-deliverable
 *   complexity   = variable × (complexity factor − 1)   [complexity-sensitive tasks only]
 *   subtotal     = baseline + variable + complexity + revision rounds
 *   coordination = subtotal × coordination share
 *   raw          = subtotal + coordination
 *   repeated room (reuse-eligible task): raw × reuse share; the minimum is not re-applied
 *   then clamp to [min, max suggested] and round to the hour increment.
 *
 * Only one adjustment factor (complexity) ever multiplies a task, and only its variable
 * part, so multipliers can never compound.
 */
export function suggestHours(t: ServiceTemplate, ctx: HourContext): HourSuggestion {
  const breakdown: HourBreakdownItem[] = [];
  const reasons: string[] = [];
  const push = (label: string, ch: CentiHours) => {
    if (ch !== 0) breakdown.push({ label, ch });
  };

  push("Baseline setup", t.baselineCh);
  if (t.baselineCh) reasons.push(`${h(t.baselineCh)} h baseline setup`);

  const area = t.perKSqftCh ? mulDiv(ctx.sqft, t.perKSqftCh, 1000) : 0;
  push(`Area (${ctx.sqft.toLocaleString("en-US")} sq ft)`, area);
  if (area) reasons.push(`${h(t.perKSqftCh)} h per 1,000 sq ft × ${ctx.sqft.toLocaleString("en-US")} sq ft = ${h(area)} h`);

  const roomH = t.perRoomCh * ctx.rooms;
  push(ctx.rooms === 1 ? "Room effort" : `Room effort (${ctx.rooms} rooms)`, roomH);
  if (roomH) reasons.push(`${h(t.perRoomCh)} h per room × ${ctx.rooms} = ${h(roomH)} h`);

  const delivH = t.perDeliverableCh * ctx.deliverables;
  push(`Deliverables (${ctx.deliverables} ${t.deliverableLabel})`, delivH);
  if (delivH) reasons.push(`${h(t.perDeliverableCh)} h per ${t.deliverableLabel.replace(/s$/, "")} × ${ctx.deliverables} = ${h(delivH)} h`);

  const variable = area + roomH + delivH;
  let complexityAdj = 0;
  if (t.complexitySensitive && ctx.complexityPpm !== PPM_ONE) {
    complexityAdj = applyPpm(variable, ctx.complexityPpm - PPM_ONE);
    push(`Complexity (${ctx.complexity})`, complexityAdj);
    reasons.push(
      `${ctx.complexity} complexity adjusts the variable ${h(variable)} h by ${formatPpm(ctx.complexityPpm - PPM_ONE)} = ${complexityAdj >= 0 ? "+" : ""}${h(complexityAdj)} h`,
    );
  }

  const revH = t.revisionCh * ctx.revisionRounds;
  push(`Revisions (${ctx.revisionRounds} rounds)`, revH);
  if (revH) reasons.push(`${ctx.revisionRounds} revision round(s) × ${h(t.revisionCh)} h = ${h(revH)} h`);

  const subtotal = t.baselineCh + variable + complexityAdj + revH;
  const coord = applyPpm(subtotal, t.coordinationPpm);
  push("Coordination", coord);
  if (coord) reasons.push(`coordination ${formatPpm(t.coordinationPpm, 0)} of ${h(subtotal)} h = ${h(coord)} h`);

  let raw = subtotal + coord;

  if (ctx.repeated && t.reuseEligible) {
    const kept = applyPpm(raw, t.reusePpm);
    push("Repeated-room reuse", kept - raw);
    reasons.push(`repeated layout reuses design work: keeps ${formatPpm(t.reusePpm, 0)} of ${h(raw)} h = ${h(kept)} h`);
    raw = kept;
  } else if (ctx.repeated) {
    reasons.push("repeated layout, but this task is room-specific (verification/specification), so no reuse reduction");
  }

  let hours = raw;
  if (!(ctx.repeated && t.reuseEligible) && hours < t.minCh) {
    push("Raised to minimum", t.minCh - hours);
    reasons.push(`raised to the ${h(t.minCh)} h service minimum`);
    hours = t.minCh;
  }
  if (t.maxCh !== null && hours > t.maxCh) {
    push("Capped at suggested maximum", t.maxCh - hours);
    reasons.push(`capped at the ${h(t.maxCh)} h suggested maximum (override if the scope truly needs more)`);
    hours = t.maxCh;
  }
  const rounded = roundHours(hours, ctx.incrementCh);
  if (rounded !== hours) push("Rounding", rounded - hours);

  return { hoursCh: rounded, breakdown, reasons };
}
