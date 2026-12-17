/** Private Mac mode: one owner, this computer only, studio created once. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApi } from "../server/api";
import { migrate, openPglite, type Db } from "../server/db";
import { membershipOf } from "../server/estimates";
import { isLocalHost, LOCAL_OWNER, setupLocalStudio } from "../server/local";

let db: Db;
beforeAll(async () => {
  db = await openPglite();
  await migrate(db, { local: true });
});
afterAll(async () => db.close());

describe("local Mac mode", () => {
  it("creates the studio and the owner's profile exactly once, with no sample data", async () => {
    expect(await setupLocalStudio(db)).toBe(true);
    expect(await setupLocalStudio(db)).toBe(false);
    const m = await db.system((tx) => membershipOf(tx, LOCAL_OWNER.id));
    expect(m?.isOwner).toBe(true);
    const counts = await db.system((tx) =>
      tx.query(`SELECT (SELECT count(*) FROM organizations)::int AS orgs, (SELECT count(*) FROM clients)::int AS clients,
                       (SELECT count(*) FROM projects)::int AS projects, (SELECT count(*) FROM team_members)::int AS team,
                       (SELECT count(*) FROM service_templates)::int AS services`),
    );
    expect(counts[0]).toMatchObject({ orgs: 1, clients: 0, projects: 0, team: 1 });
    expect(counts[0]!.services).toBeGreaterThan(30);
  });

  it("answers only requests addressed to this computer", () => {
    expect(isLocalHost("localhost:8787", 8787)).toBe(true);
    expect(isLocalHost("127.0.0.1:8787", 8787)).toBe(true);
    expect(isLocalHost("evil.example:8787", 8787)).toBe(false);
    expect(isLocalHost("localhost:9999", 8787)).toBe(false);
    expect(isLocalHost(undefined, 8787)).toBe(false);
  });

  it("offers no demo identities outside the sandbox", async () => {
    const api = buildApi(db, { sandbox: false });
    const m = api.match("GET", "/api/session")!;
    const out = (await m.route.handler({ userId: LOCAL_OWNER.id, params: {}, query: new URLSearchParams() } as never)) as { sandbox: boolean; sandboxUsers: unknown[] };
    expect(out.sandbox).toBe(false);
    expect(out.sandboxUsers).toEqual([]);
  });
});
