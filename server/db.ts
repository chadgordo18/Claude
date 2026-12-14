import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Tx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db {
  /** Run as the database owner (migrations, seeding, system jobs). Bypasses RLS. */
  system<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Run as an authenticated end user: RLS applies to every statement. */
  asUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Run as an anonymous caller (client portal): only granted functions are reachable. */
  asAnon<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "..");

export function migrationFiles(opts: { local: boolean }): string[] {
  const files: string[] = [];
  if (opts.local) files.push(path.join(ROOT, "db/local/0000_supabase_shim.sql"));
  const dir = path.join(ROOT, "db/migrations");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) files.push(path.join(dir, f));
  return files;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function enterUser(tx: Tx, userId: string) {
  if (!UUID.test(userId)) throw new Error("invalid user id");
  await tx.query("SET LOCAL ROLE authenticated");
  await tx.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [userId]);
}

/** Embedded Postgres (PGlite). Zero-install sandbox; data persisted to a directory. */
export async function openPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  // Calendar dates stay ISO strings ("2026-12-14"): never shifted by a time zone.
  const opts = { parsers: { 1082: (v: string) => v } };
  const pg = dataDir ? new PGlite(dataDir, opts) : new PGlite(opts);
  await pg.waitReady;
  const wrap = (t: { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }): Tx => ({
    query: async <T,>(sql: string, params?: unknown[]) => (await t.query(sql, params)).rows as T[],
  });
  return {
    system: (fn) => pg.transaction((t) => fn(wrap(t))),
    asUser: (userId, fn) =>
      pg.transaction(async (t) => {
        const tx = wrap(t);
        await enterUser(tx, userId);
        return fn(tx);
      }),
    asAnon: (fn) =>
      pg.transaction(async (t) => {
        const tx = wrap(t);
        await tx.query("SET LOCAL ROLE anon");
        return fn(tx);
      }),
    close: () => pg.close(),
  };
}

/** A real Postgres server (DATABASE_URL), e.g. a Supabase preview branch or local cluster. */
export async function openPostgres(url: string): Promise<Db> {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, {
    max: 10,
    onnotice: () => {},
    // Callers pass JSON already serialized; don't let the driver encode it a second time.
    types: {
      json: { to: 114, from: [114, 3802], serialize: (x: unknown) => (typeof x === "string" ? x : JSON.stringify(x)), parse: (x: string) => JSON.parse(x) },
      // Calendar dates stay ISO strings, never shifted by a time zone.
      date: { to: 1082, from: [1082], serialize: (x: unknown) => String(x), parse: (x: string) => x },
    } as never,
  });
  const wrap = (t: { unsafe: (s: string, p?: never[]) => Promise<unknown[]> }): Tx => ({
    query: async <T,>(s: string, p?: unknown[]) => (await t.unsafe(s, (p ?? []) as never[])) as unknown as T[],
  });
  return {
    system: (fn) => sql.begin((t) => fn(wrap(t as never))) as unknown as Promise<never>,
    asUser: (userId, fn) =>
      sql.begin(async (t) => {
        const tx = wrap(t as never);
        await enterUser(tx, userId);
        return fn(tx);
      }) as unknown as Promise<never>,
    asAnon: (fn) =>
      sql.begin(async (t) => {
        const tx = wrap(t as never);
        await tx.query("SET LOCAL ROLE anon");
        return fn(tx);
      }) as unknown as Promise<never>,
    close: () => sql.end(),
  };
}

/** Applies migrations once each, recorded in ow_schema_migrations. */
export async function migrate(db: Db, opts: { local: boolean }): Promise<string[]> {
  const applied: string[] = [];
  await db.system((tx) =>
    tx.query("CREATE TABLE IF NOT EXISTS public.ow_schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"),
  );
  for (const file of migrationFiles(opts)) {
    const name = path.basename(file);
    const done = await db.system((tx) => tx.query("SELECT 1 FROM public.ow_schema_migrations WHERE name = $1", [name]));
    if (done.length) continue;
    const text = fs.readFileSync(file, "utf8");
    await db.system(async (tx) => {
      for (const stmt of splitSql(text)) await tx.query(stmt);
      await tx.query("INSERT INTO public.ow_schema_migrations (name) VALUES ($1)", [name]);
    });
    applied.push(name);
  }
  return applied;
}

/** Splits SQL into statements, respecting $$-quoted bodies, strings and comments. */
export function splitSql(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  let dollar: string | null = null;
  let quote = false;
  while (i < text.length) {
    const ch = text[i]!;
    const rest = text.slice(i);
    if (!dollar && !quote && rest.startsWith("--")) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
      cur += "\n";
      continue;
    }
    if (!dollar && !quote && rest.startsWith("/*")) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (!quote) {
      const m = /^\$[A-Za-z_]*\$/.exec(rest);
      if (m) {
        if (dollar === null) dollar = m[0];
        else if (dollar === m[0]) dollar = null;
        cur += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (!dollar && ch === "'") quote = !quote;
    if (!dollar && !quote && ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
