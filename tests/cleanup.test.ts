/** Deleting mistakes and test records without ever destroying financial history. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteClient, deleteEstimate, deleteProject, eraseEverything, projectDeletability } from "../server/cleanup";
import { migrate, openPglite, type Db } from "../server/db";
import { createEstimate, getVersion, ownerApprove, submitVersion } from "../server/estimates";
import { LOCAL_OWNER, setupLocalStudio } from "../server/local";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";

let db: Db;
let s: { orgId: string; projectId: string; estimateId: string; versionId: string };
const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((tx) => tx.query<T>(sql, p));

async function newProject(name: string) {
  const [c] = await q("INSERT INTO clients (org_id, name) VALUES ($1, $2) RETURNING id", [s.orgId, `${name} client`]);
  const [p] = await q("INSERT INTO projects (org_id, client_id, name, intake) VALUES ($1, $2, $3, '{}') RETURNING id", [s.orgId, c!.id, name]);
  return { clientId: c!.id as string, projectId: p!.id as string };
}

beforeAll(async () => {
  db = await openPglite();
  await migrate(db, { local: true });
  s = (await seedSandbox(db)) as typeof s;
});
afterAll(() => db.close());

describe("deleting test records", () => {
  it("deletes a never-issued estimate and logs who removed what", async () => {
    const { projectId } = await newProject("Scratch");
    const e = await createEstimate(db, U.owner.id, { projectId, title: "Phony test" });
    await deleteEstimate(db, U.owner.id, e.estimateId);
    expect(await q("SELECT 1 FROM estimates WHERE id = $1", [e.estimateId])).toHaveLength(0);
    const [a] = await q("SELECT after FROM audit_events WHERE entity = 'estimates' AND entity_id = $1 AND action = 'deleted'", [e.estimateId]);
    expect(JSON.stringify(a!.after)).toContain("Phony test");
  });

  it("deletes a project with only drafts, then its client", async () => {
    const { projectId, clientId } = await newProject("Throwaway");
    await createEstimate(db, U.owner.id, { projectId, title: "Draft only" });
    await expect(deleteClient(db, U.owner.id, clientId)).rejects.toThrow(/projects first/);
    expect(await projectDeletability(db, U.owner.id, projectId)).toEqual({ canDelete: true, keep: [] });
    await deleteProject(db, U.owner.id, projectId);
    expect(await q("SELECT 1 FROM projects WHERE id = $1", [projectId])).toHaveLength(0);
    expect(await q("SELECT 1 FROM estimates WHERE project_id = $1", [projectId])).toHaveLength(0);
    await deleteClient(db, U.owner.id, clientId);
    expect(await q("SELECT 1 FROM clients WHERE id = $1", [clientId])).toHaveLength(0);
  });

  it("never deletes an issued proposal or its project; cancelling is offered instead", async () => {
    const v = await getVersion(db, U.owner.id, s.versionId);
    if (v.result.requiresOwnerApproval) await ownerApprove(db, U.owner.id, s.versionId, "ok");
    await submitVersion(db, U.owner.id, s.versionId);
    await expect(deleteEstimate(db, U.owner.id, s.estimateId)).rejects.toThrow(/issued/);
    expect(await projectDeletability(db, U.owner.id, s.projectId)).toEqual({ canDelete: false, keep: ["an issued proposal"] });
    await expect(deleteProject(db, U.owner.id, s.projectId)).rejects.toThrow(/Cancel the project instead/);
    expect(await q("SELECT 1 FROM projects WHERE id = $1", [s.projectId])).toHaveLength(1);
  });

  it("only the owner deletes projects and clients; designers cannot delete estimates", async () => {
    const { projectId, clientId } = await newProject("Guarded");
    const e = await createEstimate(db, U.owner.id, { projectId, title: "x" });
    await expect(deleteProject(db, U.manager.id, projectId)).rejects.toThrow();
    await expect(deleteClient(db, U.finance.id, clientId)).rejects.toThrow();
    await expect(deleteEstimate(db, U.designer.id, e.estimateId)).rejects.toThrow();
    await expect(deleteProject(db, U.outsider.id, projectId)).rejects.toThrow();
    await deleteEstimate(db, U.manager.id, e.estimateId);
  });
});

describe("start fresh (private Mac app)", () => {
  it("needs the typed confirmation, erases everything, and a new empty studio is created", async () => {
    const local = await openPglite();
    await migrate(local, { local: true });
    await setupLocalStudio(local);
    await local.system((tx) => tx.query("INSERT INTO clients (org_id, name) SELECT id, 'Test' FROM organizations"));
    await expect(eraseEverything(local, LOCAL_OWNER.id, "erase")).rejects.toThrow(/ERASE/);
    await eraseEverything(local, LOCAL_OWNER.id, "ERASE");
    expect(await setupLocalStudio(local)).toBe(true);
    const [r] = await local.system((tx) => tx.query("SELECT (SELECT count(*) FROM clients)::int AS clients, (SELECT count(*) FROM organizations)::int AS orgs, (SELECT count(*) FROM service_templates)::int AS services"));
    expect(r).toMatchObject({ clients: 0, orgs: 1 });
    expect(Number(r!.services)).toBeGreaterThan(30);
    await local.close();
  });
});
