/**
 * Deleting mistakes and test records, without ever destroying financial history.
 *
 * - An estimate can be deleted while it has never been issued (every revision is still a draft).
 * - A project can be deleted while nothing that must be kept exists for it: no issued proposal,
 *   change order, time, expense, invoice, payment, credit note, purchase order or supplier bill.
 *   Otherwise it can be cancelled, which keeps the records and moves the project out of the way.
 * - A client can be deleted once it has no projects and no billing history.
 * Every deletion is written to the append-only audit log, with the name of what was removed.
 */
import { audit, requireManager, requireOwner, uuidOr404 } from "./common";
import type { Db, Tx } from "./db";
import { notFound, unprocessable } from "./errors";

const PROJECT_KEEPERS: [string, string][] = [
  ["SELECT count(*)::int AS n FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id WHERE e.project_id = $1 AND v.status <> 'draft'", "an issued proposal"],
  ["SELECT count(*)::int AS n FROM change_orders WHERE project_id = $1 AND status <> 'draft'", "an issued change order"],
  ["SELECT count(*)::int AS n FROM time_entries WHERE project_id = $1", "logged time"],
  ["SELECT count(*)::int AS n FROM expenses WHERE project_id = $1", "expenses"],
  ["SELECT count(*)::int AS n FROM invoices WHERE project_id = $1", "invoices"],
  ["SELECT count(*)::int AS n FROM payments WHERE project_id = $1", "payments"],
  ["SELECT count(*)::int AS n FROM credit_notes WHERE project_id = $1", "credit notes"],
  ["SELECT count(*)::int AS n FROM purchase_orders WHERE project_id = $1", "purchase orders"],
  ["SELECT count(*)::int AS n FROM supplier_bills WHERE project_id = $1", "supplier bills"],
];

async function projectKeepers(tx: Tx, projectId: string): Promise<string[]> {
  const out: string[] = [];
  for (const [sql, label] of PROJECT_KEEPERS) {
    const [r] = await tx.query(sql, [projectId]);
    if (Number(r?.n ?? 0) > 0) out.push(label);
  }
  return out;
}

/** What the screen needs to offer the right button: delete, or cancel with the reason. */
export async function projectDeletability(db: Db, userId: string, id: string) {
  uuidOr404(id, "Project");
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const [p] = await tx.query("SELECT id FROM projects WHERE id = $1 AND org_id = $2", [id, m.orgId]);
    if (!p) throw notFound("Project not found");
    const keep = await projectKeepers(tx, id);
    return { canDelete: keep.length === 0, keep };
  });
}

export async function deleteProject(db: Db, userId: string, id: string) {
  uuidOr404(id, "Project");
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const [p] = await tx.query("SELECT id, name FROM projects WHERE id = $1 AND org_id = $2 FOR UPDATE", [id, m.orgId]);
    if (!p) throw notFound("Project not found");
    const keep = await projectKeepers(tx, id);
    if (keep.length) {
      throw unprocessable(`This project has ${listOf(keep)}, which must be kept for your records. Cancel the project instead: it moves out of the way and nothing is lost.`);
    }
    await tx.query("DELETE FROM change_orders WHERE project_id = $1", [id]); // drafts only (checked above)
    await tx.query("DELETE FROM estimates WHERE project_id = $1", [id]); // drafts only (checked above)
    await tx.query("DELETE FROM attachments WHERE org_id = $1 AND entity = 'projects' AND entity_id = $2", [m.orgId, id]);
    await tx.query("DELETE FROM projects WHERE id = $1", [id]);
    await audit(tx, m, "projects", id, "deleted", { name: p.name });
    return { ok: true };
  });
}

export async function deleteEstimate(db: Db, userId: string, id: string) {
  uuidOr404(id, "Estimate");
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const [e] = await tx.query("SELECT id, number, title, project_id FROM estimates WHERE id = $1 AND org_id = $2 FOR UPDATE", [id, m.orgId]);
    if (!e) throw notFound("Estimate not found");
    const [issued] = await tx.query("SELECT count(*)::int AS n FROM estimate_versions WHERE estimate_id = $1 AND status <> 'draft'", [id]);
    if (Number(issued?.n ?? 0) > 0) {
      throw unprocessable("This proposal was issued, so it is kept as a record of what was offered. Withdraw it if it is no longer valid, or cancel the project.");
    }
    await tx.query("DELETE FROM estimates WHERE id = $1", [id]);
    await audit(tx, m, "estimates", id, "deleted", { number: e.number, title: e.title, projectId: e.project_id });
    return { ok: true, projectId: e.project_id as string };
  });
}

export async function deleteClient(db: Db, userId: string, id: string) {
  uuidOr404(id, "Client");
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const [c] = await tx.query("SELECT id, name FROM clients WHERE id = $1 AND org_id = $2 FOR UPDATE", [id, m.orgId]);
    if (!c) throw notFound("Client not found");
    const [r] = await tx.query(
      `SELECT (SELECT count(*) FROM projects WHERE client_id = $1)::int AS projects,
              ((SELECT count(*) FROM invoices WHERE client_id = $1) + (SELECT count(*) FROM payments WHERE client_id = $1)
                + (SELECT count(*) FROM credit_notes WHERE client_id = $1))::int AS billing`,
      [id],
    );
    if (Number(r?.projects ?? 0) > 0) throw unprocessable("Delete or move this client's projects first.");
    if (Number(r?.billing ?? 0) > 0) throw unprocessable("This client has billing history, which must be kept for your records.");
    await tx.query("DELETE FROM clients WHERE id = $1", [id]);
    await audit(tx, m, "clients", id, "deleted", { name: c.name });
    return { ok: true };
  });
}

/**
 * Private Mac mode only: erase every record and start with a fresh studio.
 * The app makes a full backup each time it opens, so this can be undone with "Restore a backup".
 * TRUNCATE is used deliberately: it is the one operation the per-row immutability guards don't block.
 */
export async function eraseEverything(db: Db, userId: string, confirm: unknown) {
  if (confirm !== "ERASE") throw unprocessable('Type ERASE to confirm.');
  await db.system(async (tx) => {
    await requireOwner(tx, userId);
    const tables = await tx.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'ow_schema_migrations'",
    );
    const list = tables.map((t) => `public."${String(t.tablename).replace(/"/g, '""')}"`).join(", ");
    if (list) await tx.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
  });
  return { ok: true };
}

const listOf = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
