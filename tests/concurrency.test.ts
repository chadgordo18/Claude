import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, openPostgres, type Db } from "../server/db";
import { bootstrapOrganization } from "../server/catalog";

/**
 * Acceptance 19 — concurrent invoice numbering. Needs a real multi-connection Postgres:
 *   TEST_DATABASE_URL=postgres://postgres@localhost:5432/ow_test npm test
 * The database must be empty (it is migrated here).
 */
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Acceptance 19 — concurrent numbering on real Postgres", () => {
  let db: Db;
  let orgId: string;

  beforeAll(async () => {
    db = await openPostgres(url!);
    await migrate(db, { local: true });
    orgId = await db.system((tx) =>
      bootstrapOrganization(tx, { name: "Concurrency", ownerUserId: "00000000-0000-4000-8000-0000000000c1", ownerName: "Owner" }),
    );
  });
  afterAll(() => db?.close());

  it("50 simultaneous requests produce 50 distinct, gap-free numbers", async () => {
    const nums = await Promise.all(
      Array.from({ length: 50 }, () =>
        db.system(async (tx) => (await tx.query<{ n: string }>("SELECT ow_next_document_number($1, 'invoice', 'INV') AS n", [orgId]))[0]!.n),
      ),
    );
    const seq = nums.map((n) => Number(n.split("-")[2])).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(50);
    expect(seq).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});
