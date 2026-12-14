/**
 * Deterministic money and rate arithmetic.
 *
 * Conventions (see docs/02-financial-formulas.md):
 *  - Money        : integer cents (Cents). Never floats.
 *  - Rates/percent: integer parts-per-million (Ppm). 1% = 10_000 ppm, 9.875% = 98_750 ppm.
 *  - Hours        : integer hundredths of an hour (CentiHours). 1.25 h = 125.
 *  - Rounding     : round half away from zero, applied once per derived amount.
 *  - Allocation   : largest-remainder, so parts always sum exactly to the whole.
 */
export type Cents = number;
export type Ppm = number;
export type CentiHours = number;

export const PPM_ONE = 1_000_000;

function assertInt(n: number, label: string): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} must be a safe integer, got ${n}`);
}

/** a * b / d with an exact BigInt intermediate and half-away-from-zero rounding. */
export function mulDiv(a: number, b: number, d: number): number {
  assertInt(a, "a");
  assertInt(b, "b");
  assertInt(d, "d");
  if (d <= 0) throw new RangeError("denominator must be positive");
  const p = BigInt(a) * BigInt(b);
  const bd = BigInt(d);
  const q = p / bd;
  const r = p % bd;
  const adj = (r < 0n ? -r : r) * 2n >= bd ? (p < 0n ? -1n : 1n) : 0n;
  const out = q + adj;
  if (out > BigInt(Number.MAX_SAFE_INTEGER) || out < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError("money overflow");
  }
  return Number(out);
}

/** ceil(a × b / d) for non-negative a, b and positive d. Used where a floor must be met. */
export function ceilMulDiv(a: number, b: number, d: number): number {
  assertInt(a, "a");
  assertInt(b, "b");
  assertInt(d, "d");
  if (d <= 0 || a < 0 || b < 0) throw new RangeError("ceilMulDiv expects non-negative inputs");
  const p = BigInt(a) * BigInt(b);
  const bd = BigInt(d);
  return Number((p + bd - 1n) / bd);
}

/** Integer division rounded half away from zero. */
export const divRound = (n: number, d: number): number => mulDiv(n, 1, d);

/** cents × ppm → cents */
export const applyPpm = (amount: Cents, rate: Ppm): Cents => mulDiv(amount, rate, PPM_ONE);

/** centi-hours × hourly rate (cents) → cents */
export const hoursTimesRate = (hours: CentiHours, rate: Cents): Cents => mulDiv(hours, rate, 100);

/** Round centi-hours to a billing increment (25 = quarter hour), half up. */
export function roundHours(h: CentiHours, increment: CentiHours = 25): CentiHours {
  assertInt(h, "hours");
  if (increment <= 1) return h;
  return divRound(h, increment) * increment;
}

/** part / whole as ppm; null when whole is 0. */
export function ratioPpm(part: Cents, whole: Cents): Ppm | null {
  if (whole === 0) return null;
  return mulDiv(part, PPM_ONE, whole);
}

/**
 * Split `total` across non-negative integer `weights` (largest-remainder method).
 * The parts always sum to exactly `total`. Ties go to the earlier index.
 */
export function allocate(total: Cents, weights: number[]): Cents[] {
  assertInt(total, "total");
  if (weights.length === 0) return [];
  weights.forEach((w, i) => {
    assertInt(w, `weight[${i}]`);
    if (w < 0) throw new RangeError("weights must be non-negative");
  });
  const wsum = weights.reduce((a, b) => a + b, 0);
  if (wsum === 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const sign = total < 0 ? -1 : 1;
  const abs = BigInt(Math.abs(total));
  const bsum = BigInt(wsum);
  const base = weights.map((w) => (abs * BigInt(w)) / bsum);
  const rems = weights.map((w, i) => ({ i, r: (abs * BigInt(w)) % bsum }));
  const left = Number(abs - base.reduce((a, b) => a + b, 0n));
  rems.sort((a, b) => (b.r > a.r ? 1 : b.r < a.r ? -1 : a.i - b.i));
  const out = base.map(Number);
  for (let k = 0; k < left; k++) out[rems[k]!.i]! += 1;
  return out.map((v) => v * sign);
}

export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

export function formatCents(c: Cents, opts: { cents?: boolean } = {}): string {
  const neg = c < 0;
  const abs = Math.abs(c);
  const dollars = Math.trunc(abs / 100);
  const rem = abs % 100;
  const d = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const s = opts.cents === false && rem === 0 ? `$${d}` : `$${d}.${rem.toString().padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}

export function formatPpm(p: Ppm | null, digits = 1): string {
  if (p === null) return "—";
  return `${(p / 10_000).toFixed(digits)}%`;
}

export function formatHours(h: CentiHours): string {
  const s = (h / 100).toFixed(2);
  return s.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}

/** "$1,234.50" | "1234.5" → cents. Throws on anything else. */
export function parseCents(input: string): Cents {
  const s = input.replace(/[$,\s]/g, "");
  if (!/^-?\d+(\.\d{0,2})?$/.test(s)) throw new Error(`Not a money amount: ${input}`);
  const neg = s.startsWith("-");
  const [w = "0", f = ""] = s.replace("-", "").split(".");
  const c = Number(w) * 100 + Number((f + "00").slice(0, 2));
  return neg ? -c : c;
}

/** "12.5" (%) → ppm, up to 4 decimals. */
export function parsePercentToPpm(input: string): Ppm {
  const s = input.replace(/[%\s]/g, "");
  if (!/^-?\d+(\.\d{0,4})?$/.test(s)) throw new Error(`Not a percentage: ${input}`);
  const neg = s.startsWith("-");
  const [w = "0", f = ""] = s.replace("-", "").split(".");
  const p = Number(w) * 10_000 + Number((f + "0000").slice(0, 4));
  return neg ? -p : p;
}

/** "1.25" → 125 centi-hours. */
export function parseHours(input: string): CentiHours {
  const s = input.trim();
  if (!/^\d+(\.\d{0,2})?$/.test(s)) throw new Error(`Not an hour amount: ${input}`);
  const [w = "0", f = ""] = s.split(".");
  return Number(w) * 100 + Number((f + "00").slice(0, 2));
}
