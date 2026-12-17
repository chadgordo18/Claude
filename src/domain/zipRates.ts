/**
 * Sales-tax rate files by ZIP code, and the twice-a-year update schedule. Pure and deterministic.
 *
 * Accepted files: CSV with a header row. Column names are matched loosely, so the free state rate
 * tables published by tax-software companies (columns such as State, ZipCode, TaxRegionName,
 * EstimatedCombinedRate, StateRate, EstimatedCountyRate, EstimatedCityRate, EstimatedSpecialRate,
 * RiskLevel) work, as does any simple "zip,rate" file. Rates may be fractions (0.0825) or
 * percentages (8.25). ZIP codes that lost their leading zero in a spreadsheet ("1001") are repaired.
 */

export interface ZipRateRow {
  zip: string;
  state: string;
  regionName: string;
  combinedPpm: number;
  statePpm: number | null;
  countyPpm: number | null;
  cityPpm: number | null;
  specialPpm: number | null;
  riskLevel: number | null;
}

export interface ParsedRateFile {
  state: string;
  /** The period the file covers, e.g. "2026-07", from the file name when it says so. */
  label: string | null;
  rows: ZipRateRow[];
  skipped: number;
}

export class RateFileError extends Error {}

/** Splits one CSV line, honouring double quotes. */
export function csvSplit(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === '"' && line[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") (out.push(cur), (cur = ""));
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
function findCol(headers: string[], ...tests: ((h: string) => boolean)[]): number {
  for (const t of tests) {
    const i = headers.findIndex(t);
    if (i >= 0) return i;
  }
  return -1;
}

/** "0.0825" or "8.25" (or "8.25%") → parts per million. Fractions are detected from the whole file. */
function toPpm(raw: string, isPercent: boolean): number | null {
  const s = raw.replace(/[%\s]/g, "");
  if (s === "") return null;
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  // Exact decimal → ppm without floating-point drift.
  const [whole, frac = ""] = s.replace("-", "").split(".");
  const scale = isPercent ? 4 : 6; // percent: 1% = 10,000 ppm; fraction: 1.0 = 1,000,000 ppm
  const digits = (frac + "000000000").slice(0, scale);
  const next = Number((frac + "0000000000")[scale] ?? "0");
  let ppm = Number(whole || "0") * 10 ** scale + Number(digits || "0");
  if (next >= 5) ppm += 1;
  return s.startsWith("-") ? -ppm : ppm;
}

const STATE_FROM_NAME = /(?:^|[^A-Z])([A-Z]{2})(20\d{2})(\d{2})(?:[^0-9]|$)/;

export function parseRateFile(text: string, fileName = ""): ParsedRateFile {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) throw new RateFileError(`${fileName || "The file"} has no rows.`);
  const headers = csvSplit(lines[0]!).map(norm);
  const cZip = findCol(headers, (h) => h === "zipcode" || h === "zip" || h === "zip5" || h === "postalcode", (h) => h.includes("zip"));
  const cRate = findCol(
    headers,
    (h) => h === "estimatedcombinedrate" || h === "combinedrate" || h === "totalrate" || h === "taxrate" || h === "rate",
    (h) => h.includes("combined") && h.includes("rate"),
    (h) => h.includes("total") && h.includes("rate"),
  );
  if (cZip < 0 || cRate < 0) throw new RateFileError(`${fileName || "The file"} needs a ZIP code column and a combined rate column.`);
  const cState = findCol(headers, (h) => h === "state" || h === "statecode" || h === "stateabbreviation");
  const cRegion = findCol(headers, (h) => h === "taxregionname" || h === "regionname" || h === "city" || h === "name", (h) => h.includes("region"));
  const cS = findCol(headers, (h) => h === "staterate");
  const cCo = findCol(headers, (h) => h === "estimatedcountyrate" || h === "countyrate");
  const cCi = findCol(headers, (h) => h === "estimatedcityrate" || h === "cityrate");
  const cSp = findCol(headers, (h) => h === "estimatedspecialrate" || h === "specialrate" || h === "districtrate");
  const cRisk = findCol(headers, (h) => h === "risklevel");

  const cells = lines.slice(1).map(csvSplit);
  // Fractions (0.0825) or percentages (8.25)? Decide once for the whole file.
  const sample = cells.map((r) => Number((r[cRate] ?? "").replace(/[%\s]/g, ""))).filter((n) => Number.isFinite(n) && n > 0);
  const isPercent = sample.length > 0 && Math.max(...sample) > 1;

  const nameMatch = STATE_FROM_NAME.exec(fileName.toUpperCase());
  const rows: ZipRateRow[] = [];
  let skipped = 0;
  const states = new Set<string>();
  for (const r of cells) {
    const zipRaw = (r[cZip] ?? "").replace(/\D/g, "");
    const zip = zipRaw.length >= 3 && zipRaw.length <= 5 ? zipRaw.padStart(5, "0") : zipRaw.length === 9 ? zipRaw.slice(0, 5) : "";
    const combined = toPpm(r[cRate] ?? "", isPercent);
    const state = (cState >= 0 ? (r[cState] ?? "") : (nameMatch?.[1] ?? "")).toUpperCase().trim();
    if (!/^\d{5}$/.test(zip) || combined === null || combined < 0 || combined > 250_000 || !/^[A-Z]{2}$/.test(state)) {
      skipped++;
      continue;
    }
    states.add(state);
    const part = (c: number) => (c >= 0 ? toPpm(r[c] ?? "", isPercent) : null);
    const risk = cRisk >= 0 ? Number(r[cRisk]) : NaN;
    rows.push({
      zip, state, regionName: cRegion >= 0 ? (r[cRegion] ?? "").slice(0, 120) : "", combinedPpm: combined,
      statePpm: part(cS), countyPpm: part(cCo), cityPpm: part(cCi), specialPpm: part(cSp), riskLevel: Number.isFinite(risk) ? risk : null,
    });
  }
  if (!rows.length) throw new RateFileError(`${fileName || "The file"} has no usable ZIP code rows. If it has no State column, name it like TAXRATES_ZIP5_TX202607.csv.`);
  if (states.size !== 1) throw new RateFileError(`${fileName || "The file"} mixes several states (${[...states].sort().join(", ")}). Import one file per state.`);
  const state = [...states][0]!;
  const label = nameMatch && nameMatch[1] === state ? `${nameMatch[2]}-${nameMatch[3]}` : null;
  return { state, label, rows, skipped };
}

/**
 * Rates change most often on January 1 and July 1, so rate files are refreshed twice a year.
 * Returns the most recent update date on or before `today` (YYYY-MM-DD).
 */
export function lastUpdateBoundary(today: string): string {
  const y = Number(today.slice(0, 4));
  return today.slice(5) >= "07-01" ? `${y}-07-01` : `${y}-01-01`;
}
export function nextUpdateBoundary(today: string): string {
  const y = Number(today.slice(0, 4));
  return today.slice(5) >= "07-01" ? `${y + 1}-01-01` : `${y}-07-01`;
}
/** A state's rates are due for refresh if they were imported before the latest Jan 1 / Jul 1. */
export function isDue(importedOn: string | null, today: string): boolean {
  return !importedOn || importedOn.slice(0, 10) < lastUpdateBoundary(today);
}
