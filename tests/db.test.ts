import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findForbiddenKeys } from "../src/domain/clientView";
import type { DraftInputs } from "../src/domain/schemas";
import { migrate, openPglite, openPostgres, type Db } from "../server/db";
import {
  applyCurrentRates,
  getVersion,
  ownerApprove,
  portalLoad,
  portalRespond,
  reviseEstimate,
  saveDraft,
  submitVersion,
} from "../server/estimates";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";

let db: Db;
let seeded: { orgId: string; projectId: string; estimateId: string; versionId: string };

beforeAll(async () => {
  // Set DB_TEST_URL to an EMPTY Postgres database to run this suite on a real server.
  db = process.env.DB_TEST_URL ? await openPostgres(process.env.DB_TEST_URL) : await openPglite();
  await migrate(db, { local: true });
  seeded = (await seedSandbox(db)) as typeof seeded;
});
afterAll(() => db.close());

const expectDbError = async (p: Promise<unknown>, pattern: RegExp) => {
  await expect(p).rejects.toThrow(pattern);
};

describe("Acceptance 16 — isolation between organizations, clients and roles", () => {
  it("staff of another organization see none of this studio's data", async () => {
    const rows = await db.asUser(U.outsider.id, (tx) => tx.query("SELECT name FROM projects"));
    expect(rows.map((r) => r.name)).toEqual(["Other studio private project"]);
    const direct = await db.asUser(U.outsider.id, (tx) => tx.query("SELECT * FROM projects WHERE id = $1", [seeded.projectId]));
    expect(direct).toHaveLength(0);
  });

  it("another organization cannot read this studio's version through the API (URL tampering)", async () => {
    await expect(getVersion(db, U.outsider.id, seeded.versionId)).rejects.toThrow(/Not found|not found/);
  });

  it("client users have no direct access to any table, including their own project", async () => {
    for (const t of ["projects", "clients", "estimate_versions", "estimate_line_items", "rate_card_roles", "service_templates"]) {
      const rows = await db.asUser(U.client.id, (tx) => tx.query(`SELECT * FROM ${t}`));
      expect(rows, t).toHaveLength(0);
    }
  });

  it("designers cannot read internal costs, compensation or margins", async () => {
    for (const t of ["rate_card_role_costs", "estimate_line_costs", "estimate_version_internals", "document_snapshots", "audit_events"]) {
      const rows = await db.asUser(U.designer.id, (tx) => tx.query(`SELECT * FROM ${t}`));
      expect(rows, t).toHaveLength(0);
    }
    // …but can read client billing rates and the service library
    expect((await db.asUser(U.designer.id, (tx) => tx.query("SELECT * FROM rate_card_roles"))).length).toBe(7);
  });

  it("the finance admin can read costs", async () => {
    expect((await db.asUser(U.finance.id, (tx) => tx.query("SELECT * FROM rate_card_role_costs"))).length).toBe(7);
  });

  it("designers get an estimate view with every cost and margin field removed", async () => {
    const v = await getVersion(db, U.designer.id, seeded.versionId);
    expect(findForbiddenKeys(v.result).filter((k) => !k.endsWith(".breakdown") && !k.endsWith(".reasons") && !k.endsWith(".approvalReasons"))).toEqual([]);
    const owner = await getVersion(db, U.owner.id, seeded.versionId);
    expect(owner.result.totals.services.marginPpm).not.toBeNull();
  });

  it("a designer saving a cost-stripped draft neither erases nor sets confidential costs", async () => {
    const before = await getVersion(db, U.owner.id, seeded.versionId);
    const seen = await getVersion(db, U.designer.id, seeded.versionId);
    const marked = before.inputs.customLines.find((l) => l.markupPpm);
    expect(marked).toBeDefined();
    expect(seen.inputs.customLines.every((l) => !("unitCostCents" in l))).toBe(true);
    // The designer tries to set a cost on one line and sends the others stripped.
    const tampered = {
      ...seen.inputs,
      customLines: seen.inputs.customLines.map((l, i) => (i === 0 ? { ...l, unitCostCents: 1, markupPpm: 9_000_000 } : l)),
    };
    await saveDraft(db, U.designer.id, seeded.versionId, tampered);
    const after = await getVersion(db, U.owner.id, seeded.versionId);
    expect(after.inputs.customLines.map((l) => [l.unitCostCents, l.markupPpm])).toEqual(before.inputs.customLines.map((l) => [l.unitCostCents, l.markupPpm]));
    expect(after.result.totals.contractCents).toBe(before.result.totals.contractCents);
  });

  it("a designer cannot write rates or approve below-threshold pricing", async () => {
    await expectDbError(
      db.asUser(U.designer.id, (tx) => tx.query("UPDATE rate_card_roles SET client_rate_cents = 1")).then(async () => {
        const [r] = await db.system((tx) => tx.query("SELECT min(client_rate_cents) AS m FROM rate_card_roles"));
        if (Number(r!.m) === 1) throw new Error("rate changed");
        throw new Error("no rows changed");
      }),
      /no rows changed/,
    );
    await expect(ownerApprove(db, U.designer.id, seeded.versionId, "ok")).rejects.toThrow(/Only the owner/);
  });
});

describe("Proposal lifecycle, immutability and audit", () => {
  let draft: DraftInputs;
  let token: string;

  it("blocks issuing while a manual adjustment lacks owner approval", async () => {
    draft = (await getVersion(db, U.owner.id, seeded.versionId)).inputs;
    draft.discounts.push({ id: "manual-1", reason: "manual", scope: "project", targetId: null, kind: "percent", valuePpm: 20_000, note: "Rounded to a clean number", appliesToGoods: false });
    const saved = await saveDraft(db, U.designer.id, seeded.versionId, draft);
    expect(saved.result.requiresOwnerApproval).toBe(true);
    await expect(submitVersion(db, U.designer.id, seeded.versionId)).rejects.toThrow(/Owner approval is required/);
  });

  it("an owner approval is bound to the exact content and is invalidated by later edits", async () => {
    await ownerApprove(db, U.owner.id, seeded.versionId, "Founding client, portfolio value");
    draft.proposal.objectives += " (edited)";
    await saveDraft(db, U.designer.id, seeded.versionId, draft);
    await expect(submitVersion(db, U.designer.id, seeded.versionId)).rejects.toThrow(/Owner approval is required/);
    await ownerApprove(db, U.owner.id, seeded.versionId, "Re-approved after copy edit");
  });

  it("issues the proposal with an immutable snapshot and a scoped client link", async () => {
    const r = await submitVersion(db, U.designer.id, seeded.versionId);
    expect(r.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    token = r.portalToken;
    await expect(saveDraft(db, U.owner.id, seeded.versionId, draft)).rejects.toThrow(/submitted and cannot be edited/);
    await expectDbError(
      db.system((tx) => tx.query("UPDATE estimate_versions SET contract_cents = 1 WHERE id = $1", [seeded.versionId])),
      /immutable/,
    );
    await expectDbError(db.system((tx) => tx.query("UPDATE estimate_line_items SET net_cents = 1, gross_cents = 1 WHERE version_id = $1", [seeded.versionId])), /immutable/);
    await expectDbError(db.system((tx) => tx.query("DELETE FROM document_snapshots")), /immutable/);
  });

  it("the portal exposes only the client projection", async () => {
    const p = await portalLoad(db, token);
    expect(p.status).toBe("submitted");
    expect(findForbiddenKeys(p)).toEqual([]);
    expect(JSON.stringify(p)).not.toMatch(/laborCost|marginPpm|costRate|unitCostCents/);
    await expect(portalLoad(db, token.slice(0, -2) + "xx")).rejects.toThrow(/not valid/);
  });

  it("Acceptance 15: acceptance locks the rate card version so a master change cannot alter the contract", async () => {
    const before = await db.system((tx) => tx.query("SELECT contract_cents FROM estimate_versions WHERE id = $1", [seeded.versionId]));
    const res = (await portalRespond(db, token, "accept", { name: "Dana Rivera", email: "dana@example.invalid", note: "", ip: "127.0.0.1", userAgent: "vitest" })) as { snapshotSha256: string };
    expect(res.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    await expectDbError(db.system((tx) => tx.query("UPDATE rate_card_roles SET client_rate_cents = client_rate_cents + 1000")), /locked by an accepted contract/);
    const lines = await db.system((tx) => tx.query("SELECT sum(contract_cents)::bigint AS s, count(*)::int AS n FROM contract_lines WHERE estimate_version_id = $1", [seeded.versionId]));
    expect(Number(lines[0]!.s)).toBe(Number(before[0]!.contract_cents));
    const rooms = await db.system((tx) => tx.query("SELECT count(*)::int AS n FROM rooms WHERE project_id = $1 AND repeat_of_room_id IS NOT NULL", [seeded.projectId]));
    expect(rooms[0]!.n).toBe(2);
    const acc = await db.system((tx) => tx.query("SELECT * FROM approval_records WHERE entity_id = $1 AND decision = 'accepted'", [seeded.versionId]));
    expect(acc[0]!.actor_name).toBe("Dana Rivera");
    expect(acc[0]!.snapshot_sha256).toBe(res.snapshotSha256);
    await expect(portalRespond(db, token, "accept", { name: "X", email: "", note: "", ip: null, userAgent: null })).rejects.toThrow(/accepted and cannot be accepted/);
  });

  it("a revision copies the accepted inputs and keeps the accepted rate card until explicitly changed", async () => {
    // Owner publishes a new master rate card version
    await db.system(async (tx) => {
      const [v] = await tx.query("SELECT rate_card_id, org_id FROM rate_card_versions WHERE org_id = $1 ORDER BY version_number DESC LIMIT 1", [seeded.orgId]);
      const [nv] = await tx.query("INSERT INTO rate_card_versions (org_id, rate_card_id, version_number, note) VALUES ($1, $2, 2, 'raise') RETURNING id", [v!.org_id, v!.rate_card_id]);
      await tx.query(
        `INSERT INTO rate_card_roles (org_id, version_id, role_code, name, client_rate_cents)
         SELECT org_id, $1, role_code, name, client_rate_cents + 2500 FROM rate_card_roles WHERE version_id = (SELECT id FROM rate_card_versions WHERE rate_card_id = $2 AND version_number = 1)`,
        [nv!.id, v!.rate_card_id],
      );
      await tx.query(
        `INSERT INTO rate_card_role_costs (org_id, version_id, role_code, cost_basis, cost_rate_cents, cost_includes_overhead)
         SELECT org_id, $1, role_code, cost_basis, cost_rate_cents, cost_includes_overhead FROM rate_card_role_costs WHERE version_id = (SELECT id FROM rate_card_versions WHERE rate_card_id = $2 AND version_number = 1)`,
        [nv!.id, v!.rate_card_id],
      );
    });
    const rev = await reviseEstimate(db, U.designer.id, seeded.estimateId);
    expect(rev.versionNumber).toBe(2);
    const v2 = await getVersion(db, U.owner.id, rev.versionId);
    const v1 = await getVersion(db, U.owner.id, seeded.versionId);
    expect(v2.result.totals.contractCents).toBe(v1.result.totals.contractCents);
    await applyCurrentRates(db, U.owner.id, rev.versionId);
    const v2b = await getVersion(db, U.owner.id, rev.versionId);
    expect(v2b.result.totals.contractCents).toBeGreaterThan(v1.result.totals.contractCents);
    const audit = await db.system((tx) => tx.query("SELECT action FROM audit_events WHERE entity_id = $1", [rev.versionId]));
    expect(audit.map((a) => a.action)).toContain("rate_card_changed");
  });

  it("records an append-only audit trail of status changes and rate edits", async () => {
    const rows = await db.asUser(U.owner.id, (tx) => tx.query("SELECT action FROM audit_events WHERE entity_id = $1 ORDER BY id", [seeded.versionId]));
    expect(rows.map((r) => r.action)).toEqual(["status:submitted", "status:accepted"]);
    await expectDbError(db.system((tx) => tx.query("DELETE FROM audit_events")), /append-only/);
  });
});

describe("Operational integrity constraints (Phase 2 foundation)", () => {
  let memberId: string;
  let invoiceLineId: string;
  let invoice2LineId: string;
  let entryId: string;

  beforeAll(async () => {
    await db.system(async (tx) => {
      const [m] = await tx.query("INSERT INTO team_members (org_id, name, kind, role_code) VALUES ($1, 'Designer', 'employee', 'designer') RETURNING id", [seeded.orgId]);
      memberId = m!.id;
      const [e] = await tx.query(
        "INSERT INTO time_entries (org_id, team_member_id, project_id, work_date, duration_ch, billable_ch, status) VALUES ($1, $2, $3, current_date, 150, 150, 'approved') RETURNING id",
        [seeded.orgId, memberId, seeded.projectId],
      );
      entryId = e!.id;
      const [cl] = await tx.query("SELECT id FROM contract_lines WHERE project_id = $1 LIMIT 1", [seeded.projectId]);
      const [p] = await tx.query("SELECT client_id FROM projects WHERE id = $1", [seeded.projectId]);
      for (const key of ["inv-a", "inv-b"]) {
        const [inv] = await tx.query("INSERT INTO invoices (org_id, project_id, client_id, idempotency_key) VALUES ($1, $2, $3, $4) RETURNING id", [seeded.orgId, seeded.projectId, p!.client_id, key]);
        const [line] = await tx.query(
          "INSERT INTO invoice_lines (org_id, invoice_id, contract_line_id, description, amount_cents, tax_class) VALUES ($1, $2, $3, 'Design time', 20250, 'professional_service') RETURNING id",
          [seeded.orgId, inv!.id, cl!.id],
        );
        if (key === "inv-a") invoiceLineId = line!.id;
        else invoice2LineId = line!.id;
      }
    });
  });

  it("Acceptance 6: the same time entry cannot be invoiced twice", async () => {
    await db.system((tx) => tx.query("INSERT INTO invoice_time_entries (org_id, invoice_line_id, time_entry_id) VALUES ($1, $2, $3)", [seeded.orgId, invoiceLineId, entryId]));
    await expectDbError(
      db.system((tx) => tx.query("INSERT INTO invoice_time_entries (org_id, invoice_line_id, time_entry_id) VALUES ($1, $2, $3)", [seeded.orgId, invoice2LineId, entryId])),
      /duplicate key/,
    );
  });

  it("an idempotency key can only ever create one invoice", async () => {
    const [p] = await db.system((tx) => tx.query("SELECT client_id FROM projects WHERE id = $1", [seeded.projectId]));
    await expectDbError(
      db.system((tx) => tx.query("INSERT INTO invoices (org_id, project_id, client_id, idempotency_key) VALUES ($1, $2, $3, 'inv-a')", [seeded.orgId, seeded.projectId, p!.client_id])),
      /duplicate key/,
    );
  });

  it("only one running timer per person", async () => {
    const start = (tx: { query: (s: string, p: unknown[]) => Promise<unknown> }) =>
      tx.query("INSERT INTO time_entries (org_id, team_member_id, project_id, work_date, started_at, status) VALUES ($1, $2, $3, current_date, now(), 'running')", [seeded.orgId, memberId, seeded.projectId]);
    await db.system(start);
    await expectDbError(db.system(start), /duplicate key/);
  });

  it("Acceptance 12 (DB): partial payment and deposit allocation never exceed balances", async () => {
    const [p] = await db.system((tx) => tx.query("SELECT client_id FROM projects WHERE id = $1", [seeded.projectId]));
    const invId = await db.system(async (tx) => {
      const [inv] = await tx.query(
        "INSERT INTO invoices (org_id, project_id, client_id, idempotency_key, number, status, subtotal_cents, total_cents) VALUES ($1, $2, $3, 'inv-pay', 'INV-T-1', 'issued', 100000, 100000) RETURNING id",
        [seeded.orgId, seeded.projectId, p!.client_id],
      );
      return inv!.id as string;
    });
    const pay = await db.system(async (tx) => (await tx.query(
      "INSERT INTO payments (org_id, client_id, received_on, method, reference, amount_cents, is_deposit) VALUES ($1, $2, current_date, 'check', '1001', 60000, true) RETURNING id",
      [seeded.orgId, p!.client_id],
    ))[0]!.id as string);
    await db.system((tx) => tx.query("INSERT INTO payment_allocations (org_id, payment_id, invoice_id, amount_cents) VALUES ($1, $2, $3, 40000)", [seeded.orgId, pay, invId]));
    let [inv] = await db.system((tx) => tx.query("SELECT status, paid_cents FROM invoices WHERE id = $1", [invId]));
    expect(inv!.status).toBe("partially_paid");
    expect(Number(inv!.paid_cents)).toBe(40000);
    await expectDbError(db.system((tx) => tx.query("INSERT INTO payment_allocations (org_id, payment_id, invoice_id, amount_cents) VALUES ($1, $2, $3, 30000)", [seeded.orgId, pay, invId])), /unapplied funds/);
    await db.system((tx) => tx.query("INSERT INTO payment_allocations (org_id, payment_id, invoice_id, amount_cents) VALUES ($1, $2, $3, 20000)", [seeded.orgId, pay, invId]));
    [inv] = await db.system((tx) => tx.query("SELECT status, paid_cents FROM invoices WHERE id = $1", [invId]));
    expect(Number(inv!.paid_cents)).toBe(60000);
    await expectDbError(db.system((tx) => tx.query("UPDATE invoices SET total_cents = 1 WHERE id = $1", [invId])), /immutable/);
  });

  it("an order cannot leave draft without an owner approval", async () => {
    await expectDbError(
      db.system(async (tx) => {
        const [v] = await tx.query("INSERT INTO vendors (org_id, name) VALUES ($1, 'Vendor') RETURNING id", [seeded.orgId]);
        await tx.query("INSERT INTO purchase_orders (org_id, project_id, vendor_id, number, status) VALUES ($1, $2, $3, 'PO-1', 'ordered')", [seeded.orgId, seeded.projectId, v!.id]);
      }),
      /check constraint/,
    );
  });

  it("document numbers are sequential per kind and year", async () => {
    const nums = [];
    for (let i = 0; i < 3; i++) {
      nums.push((await db.system((tx) => tx.query("SELECT ow_next_document_number($1, 'invoice', 'INV') AS n", [seeded.orgId])))[0]!.n);
    }
    const yr = new Date().getFullYear();
    expect(nums).toEqual([`INV-${yr}-0001`, `INV-${yr}-0002`, `INV-${yr}-0003`]);
  });
});
