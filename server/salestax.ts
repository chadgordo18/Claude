/**
 * Sales tax by ZIP code.
 *  - Owner / finance import rate files (one per state). Each import replaces that state's rates.
 *  - Every project can carry its site ZIP code; proposals can use that ZIP's rate with one click.
 *  - Twice a year (from January 1 and July 1) any state with projects is flagged until fresh files are imported,
 *    and ZIP-based tax profiles that no longer match the table are flagged until someone applies the new rate.
 * Nothing changes on its own: issued proposals and invoices keep their rates, and drafts change only
 * when the owner or finance applies an update. Every change is audited.
 */
import { z } from "zod";
import { isDue, lastUpdateBoundary, nextUpdateBoundary, parseRateFile, RateFileError } from "../src/domain/zipRates";
import { audit, requireFinance, requireStaffM, today, type Row } from "./common";
import type { Db, Tx } from "./db";
import { notFound, unprocessable } from "./errors";

const zipSchema = z.string().trim().regex(/^\d{5}$/, "Enter a 5-digit ZIP code.");
const pct = (ppm: number) => `${(ppm / 10_000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}%`;

const importSchema = z.object({
  files: z.array(z.object({ name: z.string().max(200), text: z.string().min(1).max(5_000_000) })).min(1).max(60),
  source: z.string().trim().max(200).default(""),
});

export async function importRateFiles(db: Db, userId: string, input: unknown) {
  const b = importSchema.parse(input);
  const parsed = b.files.map((f) => {
    try {
      return { name: f.name, ...parseRateFile(f.text, f.name) };
    } catch (e) {
      if (e instanceof RateFileError) throw unprocessable(e.message);
      throw e;
    }
  });
  const dupes = parsed.map((p) => p.state).filter((s, i, a) => a.indexOf(s) !== i);
  if (dupes.length) throw unprocessable(`More than one file for ${[...new Set(dupes)].join(", ")}. Import one file per state.`);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const label = (p: (typeof parsed)[number]) => p.label ?? today().slice(0, 7);
    const imported: { state: string; rows: number; skipped: number; label: string }[] = [];
    for (const p of parsed) {
      const [imp] = await tx.query(
        "INSERT INTO tax_rate_imports (org_id, state, table_label, source, file_name, row_count, imported_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
        [m.orgId, p.state, label(p), b.source, p.name, p.rows.length, userId],
      );
      await tx.query("DELETE FROM tax_zip_rates WHERE org_id = $1 AND state = $2", [m.orgId, p.state]);
      // A ZIP code that appears under another state's file keeps the newest import.
      const zips = p.rows.map((r) => r.zip);
      await tx.query("DELETE FROM tax_zip_rates WHERE org_id = $1 AND zip = ANY($2::text[])", [m.orgId, zips]);
      for (let i = 0; i < p.rows.length; i += 500) {
        const chunk = p.rows.slice(i, i + 500);
        const vals: unknown[] = [];
        const ph = chunk.map((r, j) => {
          vals.push(m.orgId, r.zip, r.state, r.regionName, r.combinedPpm, r.statePpm, r.countyPpm, r.cityPpm, r.specialPpm, r.riskLevel, imp!.id);
          const o = j * 11;
          return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}, $${o + 7}, $${o + 8}, $${o + 9}, $${o + 10}, $${o + 11})`;
        });
        await tx.query(
          `INSERT INTO tax_zip_rates (org_id, zip, state, region_name, combined_ppm, state_ppm, county_ppm, city_ppm, special_ppm, risk_level, import_id)
           VALUES ${ph.join(", ")} ON CONFLICT (org_id, zip) DO UPDATE SET state = EXCLUDED.state, region_name = EXCLUDED.region_name,
             combined_ppm = EXCLUDED.combined_ppm, state_ppm = EXCLUDED.state_ppm, county_ppm = EXCLUDED.county_ppm, city_ppm = EXCLUDED.city_ppm,
             special_ppm = EXCLUDED.special_ppm, risk_level = EXCLUDED.risk_level, import_id = EXCLUDED.import_id`,
          vals,
        );
      }
      await audit(tx, m, "tax_rate_imports", imp!.id, "imported", { state: p.state, label: label(p), rows: p.rows.length, file: p.name });
      imported.push({ state: p.state, rows: p.rows.length, skipped: p.skipped, label: label(p) });
    }
    const outdated = await outdatedProfiles(tx, m.orgId);
    return { imported, outdated };
  });
}

async function outdatedProfiles(tx: Tx, orgId: string) {
  return tx.query(
    `SELECT tp.id, tp.name, tp.zip, tp.rate_ppm, z.combined_ppm, z.region_name, z.state, i.table_label
       FROM tax_profiles tp JOIN tax_zip_rates z ON z.org_id = tp.org_id AND z.zip = tp.zip
       JOIN tax_rate_imports i ON i.id = z.import_id
      WHERE tp.org_id = $1 AND NOT tp.archived AND tp.rate_ppm <> z.combined_ppm ORDER BY tp.name`,
    [orgId],
  );
}

/** Which states need files, which are due for the twice-yearly refresh, and which profiles are out of date. */
export async function taxRateStatus(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const now = today();
    const needed = await tx.query(
      `SELECT DISTINCT z.state FROM projects p LEFT JOIN tax_zip_rates z ON z.org_id = p.org_id AND z.zip = p.site_zip
        WHERE p.org_id = $1 AND p.site_zip IS NOT NULL AND p.status NOT IN ('completed','cancelled')`,
      [m.orgId],
    );
    const missingZips = await tx.query(
      `SELECT p.id, p.name, p.site_zip FROM projects p
        WHERE p.org_id = $1 AND p.site_zip IS NOT NULL AND p.status NOT IN ('completed','cancelled')
          AND NOT EXISTS (SELECT 1 FROM tax_zip_rates z WHERE z.org_id = p.org_id AND z.zip = p.site_zip) ORDER BY p.name`,
      [m.orgId],
    );
    const latest = await tx.query(
      `SELECT DISTINCT ON (state) state, table_label, imported_at, row_count, source, file_name
         FROM tax_rate_imports WHERE org_id = $1 ORDER BY state, imported_at DESC`,
      [m.orgId],
    );
    const byState = new Map(latest.map((r: Row) => [r.state as string, r]));
    const states = [...new Set([...latest.map((r: Row) => r.state as string), ...needed.map((r: Row) => r.state as string).filter(Boolean)])].sort();
    const neededSet = new Set(needed.map((r: Row) => r.state as string).filter(Boolean));
    const rows = states.map((s) => {
      const l = byState.get(s);
      const importedOn = l ? new Date(l.imported_at).toISOString().slice(0, 10) : null;
      return { state: s, inUse: neededSet.has(s), tableLabel: l?.table_label ?? null, importedOn, rows: l?.row_count ?? 0, due: isDue(importedOn, now) };
    });
    const outdated = await outdatedProfiles(tx, m.orgId);
    const dueStates = rows.filter((r) => r.inUse && r.due).map((r) => r.state);
    return {
      today: now,
      lastBoundary: lastUpdateBoundary(now),
      nextUpdate: nextUpdateBoundary(now),
      states: rows,
      dueStates,
      projectsWithoutRate: missingZips,
      outdatedProfiles: outdated,
      needsAttention: dueStates.length > 0 || outdated.length > 0 || missingZips.length > 0,
    };
  });
}

export async function lookupZip(db: Db, userId: string, zipInput: string) {
  const zip = zipSchema.parse(zipInput);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const [r] = await tx.query(
      `SELECT z.*, i.table_label, i.imported_at FROM tax_zip_rates z JOIN tax_rate_imports i ON i.id = z.import_id WHERE z.org_id = $1 AND z.zip = $2`,
      [m.orgId, zip],
    );
    const [profile] = await tx.query("SELECT id, name, rate_ppm FROM tax_profiles WHERE org_id = $1 AND zip = $2 AND NOT archived", [m.orgId, zip]);
    if (!r) return { zip, found: false, profile: profile ?? null };
    return {
      zip, found: true, state: r.state, regionName: r.region_name, combinedPpm: r.combined_ppm,
      parts: { state: r.state_ppm, county: r.county_ppm, city: r.city_ppm, special: r.special_ppm }, riskLevel: r.risk_level,
      tableLabel: r.table_label, importedOn: new Date(r.imported_at).toISOString().slice(0, 10),
      due: isDue(new Date(r.imported_at).toISOString().slice(0, 10), today()),
      profile: profile ?? null,
    };
  });
}

/**
 * Creates the tax profile for a ZIP code from the table, or brings an existing one up to the table's rate.
 * Used by "Use this ZIP's rate" on a proposal and by "Apply new rates". Drafts that use the profile
 * pick up the rate when next saved; issued proposals and invoices are unaffected.
 */
export async function applyZipRate(db: Db, userId: string, zipInput: string) {
  const zip = zipSchema.parse(zipInput);
  return db.system(async (tx) => applyZipRateTx(tx, await requireFinance(tx, userId), zip));
}

async function applyZipRateTx(tx: Tx, m: { orgId: string; userId: string }, zip: string) {
  const [r] = await tx.query(
    "SELECT z.*, i.table_label, i.source FROM tax_zip_rates z JOIN tax_rate_imports i ON i.id = z.import_id WHERE z.org_id = $1 AND z.zip = $2",
    [m.orgId, zip],
  );
  if (!r) throw notFound(`No rate on file for ZIP ${zip}. Import the rate file for its state first.`);
  const place = r.region_name ? `${titleCase(r.region_name)}, ${r.state}` : r.state;
  const source = `ZIP rate table ${r.state} ${r.table_label}${r.source ? ` (${r.source})` : ""}. ZIP-based rate; confirm for the exact address.`;
  const [existing] = await tx.query("SELECT * FROM tax_profiles WHERE org_id = $1 AND zip = $2 AND NOT archived FOR UPDATE", [m.orgId, zip]);
  if (existing) {
    if (existing.rate_ppm !== r.combined_ppm || existing.source !== source) {
      await tx.query("UPDATE tax_profiles SET rate_ppm = $2, source = $3 WHERE id = $1", [existing.id, r.combined_ppm, source]);
      await audit(tx, m, "tax_profiles", existing.id, "zip_rate_applied", { zip, ratePpm: r.combined_ppm, table: r.table_label }, { ratePpm: existing.rate_ppm });
    }
    return { id: existing.id as string, name: existing.name as string, ratePpm: r.combined_ppm as number, changed: existing.rate_ppm !== r.combined_ppm };
  }
  const name = `ZIP ${zip} · ${place}`;
  const [row] = await tx.query(
    `INSERT INTO tax_profiles (org_id, name, jurisdiction, rate_ppm, taxable_classes, source, zip)
     VALUES ($1, $2, $3, $4, '{merchandise,fabrication}', $5, $6) RETURNING id`,
    [m.orgId, name, `${place} ${zip}`, r.combined_ppm, source, zip],
  );
  await audit(tx, m, "tax_profiles", row!.id, "zip_rate_applied", { zip, ratePpm: r.combined_ppm, table: r.table_label });
  return { id: row!.id as string, name, ratePpm: r.combined_ppm as number, changed: true };
}

/** "Apply new rates": brings every ZIP-based tax profile up to the latest table. */
export async function applyAllZipRates(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const out = await outdatedProfiles(tx, m.orgId);
    const changed: string[] = [];
    for (const p of out) {
      await applyZipRateTx(tx, m, p.zip);
      changed.push(`${p.name}: ${pct(p.rate_ppm)} → ${pct(p.combined_ppm)}`);
    }
    return { changed };
  });
}

export async function setProjectZip(db: Db, userId: string, projectId: string, input: unknown) {
  const b = z.object({ zip: z.union([zipSchema, z.literal(""), z.null()]) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const rows = await tx.query("UPDATE projects SET site_zip = $3 WHERE id = $1 AND org_id = $2 RETURNING id", [projectId, m.orgId, b.zip || null]);
    if (!rows.length) throw notFound("Project not found");
    return { ok: true };
  });
}

const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
