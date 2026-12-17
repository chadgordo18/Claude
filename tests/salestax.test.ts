/** Sales tax by ZIP code: rate-file parsing, the twice-yearly schedule, import and applying rates. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isDue, lastUpdateBoundary, nextUpdateBoundary, parseRateFile } from "../src/domain/zipRates";
import { migrate, openPglite, type Db } from "../server/db";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";
import { applyAllZipRates, applyZipRate, importRateFiles, lookupZip, setProjectZip, taxRateStatus } from "../server/salestax";

const AVALARA_HEADER = "State,ZipCode,TaxRegionName,EstimatedCombinedRate,StateRate,EstimatedCountyRate,EstimatedCityRate,EstimatedSpecialRate,RiskLevel";
const tx = (rate: string) =>
  [AVALARA_HEADER, `TX,78701,AUSTIN,${rate},0.062500,0.000000,0.010000,0.010000,1`, "TX,75201,DALLAS,0.082500,0.062500,0.000000,0.010000,0.010000,1"].join("\n");

describe("reading rate files", () => {
  it("reads Avalara-style columns, as fractions, and takes the period from the file name", () => {
    const f = parseRateFile(tx("0.082500"), "TAXRATES_ZIP5_TX202607.csv");
    expect(f.state).toBe("TX");
    expect(f.label).toBe("2026-07");
    expect(f.rows).toHaveLength(2);
    expect(f.rows[0]).toMatchObject({ zip: "78701", combinedPpm: 82_500, statePpm: 62_500, cityPpm: 10_000, regionName: "AUSTIN" });
  });

  it("reads rates written as percents and repairs ZIP codes that lost their leading zero", () => {
    const f = parseRateFile("zip,state,rate\n2108,MA,6.25\n02109,MA,6.25", "ma.csv");
    expect(f.rows.map((r) => r.zip)).toEqual(["02108", "02109"]);
    expect(f.rows[0]!.combinedPpm).toBe(62_500);
    expect(f.label).toBeNull();
  });

  it("refuses a file that mixes states, or has no rate column", () => {
    expect(() => parseRateFile("zip,state,rate\n78701,TX,0.0825\n10001,NY,0.08875", "x.csv")).toThrow(/mixes several states/);
    expect(() => parseRateFile("zip,state\n78701,TX", "x.csv")).toThrow();
  });
});

describe("twice-yearly schedule", () => {
  it("is due after each January 1 and July 1", () => {
    expect(lastUpdateBoundary("2026-12-17")).toBe("2026-07-01");
    expect(nextUpdateBoundary("2026-12-17")).toBe("2027-01-01");
    expect(lastUpdateBoundary("2027-03-02")).toBe("2027-01-01");
    expect(isDue("2026-07-03", "2026-12-17")).toBe(false);
    expect(isDue("2026-07-03", "2027-01-01")).toBe(true);
    expect(isDue("2026-06-30", "2026-07-01")).toBe(true);
    expect(isDue(null, "2026-07-01")).toBe(true);
  });
});

describe("importing and applying rates", () => {
  let db: Db;
  let s: { orgId: string; projectId: string };
  const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((t) => t.query<T>(sql, p));

  beforeAll(async () => {
    db = await openPglite();
    await migrate(db, { local: true });
    s = (await seedSandbox(db)) as typeof s;
  });
  afterAll(() => db.close());

  it("only finance can import; staff can look a ZIP up", async () => {
    await expect(importRateFiles(db, U.designer.id, { files: [{ name: "TX202607.csv", text: tx("0.0825") }], source: "test" })).rejects.toThrow();
    await importRateFiles(db, U.owner.id, { files: [{ name: "TAXRATES_ZIP5_TX202607.csv", text: tx("0.0825") }], source: "Avalara" });
    const l = await lookupZip(db, U.designer.id, "78701");
    expect(l).toMatchObject({ found: true, state: "TX", combinedPpm: 82_500, tableLabel: "2026-07" });
  });

  it("flags a project ZIP with no rate on file", async () => {
    await setProjectZip(db, U.designer.id, s.projectId, { zip: "10001" });
    const st = await taxRateStatus(db, U.owner.id);
    expect(st.projectsWithoutRate.map((p: any) => p.site_zip)).toContain("10001");
    expect(st.needsAttention).toBe(true);
  });

  it("creates a ZIP tax profile, then keeps it current when a new table arrives", async () => {
    await setProjectZip(db, U.owner.id, s.projectId, { zip: "78701" });
    const p = await applyZipRate(db, U.owner.id, "78701");
    expect(p).toMatchObject({ name: "ZIP 78701 · Austin, TX", ratePpm: 82_500, changed: true });
    expect((await applyZipRate(db, U.owner.id, "78701")).changed).toBe(false);

    // Next period: Austin's rate goes up. Re-importing replaces the state's rows.
    const r = await importRateFiles(db, U.owner.id, { files: [{ name: "TAXRATES_ZIP5_TX202701.csv", text: tx("0.0850") }], source: "Avalara" });
    expect(r.outdated.map((o: any) => o.zip)).toEqual(["78701"]);
    expect((await taxRateStatus(db, U.owner.id)).outdatedProfiles).toHaveLength(1);
    expect(await q("SELECT count(*)::int AS n FROM tax_zip_rates WHERE state = 'TX'")).toEqual([{ n: 2 }]);

    const out = await applyAllZipRates(db, U.owner.id);
    expect(out.changed).toHaveLength(1);
    const [tp] = await q("SELECT rate_ppm FROM tax_profiles WHERE id = $1", [p.id]);
    expect(tp!.rate_ppm).toBe(85_000);
    expect((await taxRateStatus(db, U.owner.id)).outdatedProfiles).toHaveLength(0);
    const audits = await q("SELECT action FROM audit_events WHERE entity = 'tax_profiles' AND entity_id = $1 AND action = 'zip_rate_applied'", [p.id]);
    expect(audits).toHaveLength(2);
  });

  it("designers cannot change tax profiles", async () => {
    await expect(applyZipRate(db, U.designer.id, "75201")).rejects.toThrow();
  });
});
