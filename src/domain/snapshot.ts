import type { Catalog } from "./estimate";
import type { EstimateInputs, EstimateResult } from "./types";

/** JSON with object keys sorted, so the same content always produces the same bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]));
    }
    return v;
  });
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Everything needed to reproduce an accepted estimate exactly, including the rate card
 * version and every service template used. Documents are rendered only from this.
 */
export interface EstimateSnapshot {
  schema: 1;
  inputs: EstimateInputs;
  rateCard: Catalog["rateCard"];
  services: Catalog["services"];
  result: EstimateResult;
}

export async function makeSnapshot(inputs: EstimateInputs, catalog: Catalog, result: EstimateResult) {
  const used = new Set(inputs.selections.map((s) => s.serviceId));
  const snapshot: EstimateSnapshot = {
    schema: 1,
    inputs,
    rateCard: catalog.rateCard,
    services: catalog.services.filter((s) => used.has(s.id)),
    result,
  };
  const json = canonicalJson(snapshot);
  return { snapshot, json, hash: await sha256Hex(json) };
}
