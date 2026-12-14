import { describe, expect, it } from "vitest";
import {
  allocate,
  applyPpm,
  ceilMulDiv,
  formatCents,
  hoursTimesRate,
  mulDiv,
  parseCents,
  parseHours,
  parsePercentToPpm,
  roundHours,
} from "../src/domain/money";

describe("money", () => {
  it("rounds half away from zero, exactly once", () => {
    expect(mulDiv(5, 1, 2)).toBe(3);
    expect(mulDiv(-5, 1, 2)).toBe(-3);
    expect(mulDiv(4, 1, 3)).toBe(1);
    expect(applyPpm(10_001, 500_000)).toBe(5001); // 5000.5 → 5001
  });

  it("never uses floating point for rate × hours", () => {
    // 0.1 + 0.2 style traps: 33.33 h × $135.00
    expect(hoursTimesRate(3333, 13500)).toBe(449_955);
    // 7.25% of $19.99 = 1.449275 → $1.45
    expect(applyPpm(1999, 72_500)).toBe(145);
  });

  it("allocates with largest remainder so parts always sum to the whole", () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocate(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
    expect(allocate(1, [0, 0])).toEqual([1, 0]);
    for (let total = 0; total < 500; total += 7) {
      const parts = allocate(total, [3, 5, 11, 0, 2]);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
    }
  });

  it("ceilMulDiv meets a floor", () => {
    expect(ceilMulDiv(60_00, 1_000_000, 600_000)).toBe(10_000);
    expect(ceilMulDiv(1, 1_000_000, 600_000)).toBe(2);
  });

  it("parses and formats", () => {
    expect(parseCents("$1,234.5")).toBe(123_450);
    expect(parseCents("-0.07")).toBe(-7);
    expect(() => parseCents("12.345")).toThrow();
    expect(parsePercentToPpm("9.875")).toBe(98_750);
    expect(parseHours("1.25")).toBe(125);
    expect(formatCents(123_456_789)).toBe("$1,234,567.89");
    expect(formatCents(-5)).toBe("-$0.05");
    expect(roundHours(112, 25)).toBe(100);
    expect(roundHours(113, 25)).toBe(125);
  });
});
