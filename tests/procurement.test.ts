/** Phase 3: vendors, furniture approvals, fabrication, purchase orders, receiving, returns, bills. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findForbiddenKeys } from "../src/domain/clientView";
import { migrate, openPglite, openPostgres, type Db } from "../server/db";
import { getClientAccount } from "../server/invoicing";
import {
  approvePurchaseOrder,
  clientFabricationView,
  copyProductToProject,
  createBill,
  createPurchaseOrder,
  getPurchaseOrder,
  listFabrication,
  listProducts,
  listVendors,
  ownerApproveProducts,
  receiveItems,
  recordClientDecision,
  returnItem,
  saveFabrication,
  saveProduct,
  saveVendor,
  setBillStatus,
  setFabricationStatus,
  setPurchaseOrderStatus,
  substituteItem,
  updatePurchaseOrder,
} from "../server/procurement";
import { SANDBOX_USERS as U, seedSandbox } from "../server/sandbox";

let db: Db;
let s: { orgId: string; projectId: string };
let vendorId: string;
let roomId: string;
const q = <T = Record<string, any>>(sql: string, p: unknown[] = []) => db.system((tx) => tx.query<T>(sql, p));

beforeAll(async () => {
  db = process.env.DB_TEST_URL ? await openPostgres(process.env.DB_TEST_URL) : await openPglite();
  await migrate(db, { local: true });
  s = (await seedSandbox(db, { sampleProject: false })) as typeof s;
  const [r] = await q("INSERT INTO rooms (org_id, project_id, code, name, template_key, sqft) VALUES ($1, $2, 'R1', 'Treatment room 1', 'custom', 180) RETURNING id", [s.orgId, s.projectId]);
  roomId = r!.id;
});
afterAll(() => db.close());

const product = (extra: Record<string, unknown> = {}) => ({
  projectId: s.projectId, roomId, vendorId, name: "Zero-gravity treatment recliner", sku: "ZG-200", quantity: 3, dimensions: "34W × 38D × 42H",
  material: "Performance vinyl", finish: "Sage", clientPriceCents: 3_200_00, leadTimeWeeks: 10, ...extra,
});

describe("vendors and the furniture library", () => {
  it("only managers and finance edit vendors; trade terms are hidden from designers", async () => {
    await expect(saveVendor(db, U.designer.id, null, { name: "X" })).rejects.toThrow(/Only the owner/);
    vendorId = (await saveVendor(db, U.finance.id, null, { name: "Calm Seating Co.", tradeTerms: "Trade 40% off list, net 30" })).id;
    expect((await listVendors(db, U.finance.id))[0]!.trade_terms).toMatch(/40%/);
    expect((await listVendors(db, U.designer.id))[0]!.trade_terms).toBeUndefined();
  });

  it("keeps supplier costs in finance-only storage and never returns them to designers", async () => {
    await expect(saveProduct(db, U.designer.id, null, product({ costs: { tradePriceCents: 1, acquisitionCostCents: 1, markupPpm: 1 } }))).rejects.toThrow(/Only the owner or financial administrator/);
    const { id } = await saveProduct(db, U.designer.id, null, product());
    await saveProduct(db, U.finance.id, id, product({ costs: { tradePriceCents: 2_400_00, acquisitionCostCents: 2_450_00, markupPpm: 300_000, costNotes: "Quote #881" } }));
    const fin = (await listProducts(db, U.finance.id, { projectId: s.projectId }))[0]!;
    expect(fin.costs.acquisitionCostCents).toBe(2_450_00);
    expect(fin.costs.suggestedClientPriceCents).toBe(3_185_00);
    const des = (await listProducts(db, U.designer.id, { projectId: s.projectId }))[0]!;
    expect(des.costs).toBeUndefined();
    expect(findForbiddenKeys(des)).toEqual([]);
    expect(JSON.stringify(des)).not.toMatch(/2450|245000|Quote #881/);
    // Database level: designers cannot read the cost table at all.
    expect(await db.asUser(U.designer.id, (tx) => tx.query("SELECT * FROM furniture_product_costs"))).toHaveLength(0);
    // A designer re-saving the item does not erase costs.
    await saveProduct(db, U.designer.id, id, product({ notes: "updated" }));
    expect((await listProducts(db, U.finance.id, { projectId: s.projectId }))[0]!.costs.acquisitionCostCents).toBe(2_450_00);
  });

  it("copies a library item into a project without linking the two", async () => {
    const lib = await saveProduct(db, U.designer.id, null, { ...product(), projectId: null, roomId: null, name: "Library side table" });
    const copy = await copyProductToProject(db, U.designer.id, lib.id, { projectId: s.projectId, roomId, quantity: 2 });
    expect(copy.id).not.toBe(lib.id);
    expect((await listProducts(db, U.designer.id, { library: true })).map((p) => p.name)).toContain("Library side table");
  });
});

describe("Acceptance — approvals, purchase orders, receiving and returns", () => {
  let productId: string;
  let poId: string;

  it("a purchase order cannot include an item without client and owner approval", async () => {
    productId = (await listProducts(db, U.finance.id, { projectId: s.projectId })).find((p) => p.name.startsWith("Zero-gravity"))!.id;
    await expect(createPurchaseOrder(db, U.finance.id, { projectId: s.projectId, vendorId, productIds: [productId] })).rejects.toThrow(/needs client and owner approval/);
    await expect(ownerApproveProducts(db, U.owner.id, { productIds: [productId] })).rejects.toThrow(/client's approval first/);
    await expect(recordClientDecision(db, U.designer.id, { productIds: [productId], decision: "approved", name: "Dana" })).rejects.toThrow(/Only the owner/);
    const r = await recordClientDecision(db, U.manager.id, { productIds: [productId], decision: "approved", name: "Dana Rivera", note: "Signed approval sheet" });
    expect(r.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(ownerApproveProducts(db, U.finance.id, { productIds: [productId] })).rejects.toThrow(/Only the owner/);
    await ownerApproveProducts(db, U.owner.id, { productIds: [productId] });
  });

  it("changing an approved selection's specification resets its approvals", async () => {
    await saveProduct(db, U.designer.id, productId, product({ finish: "Charcoal" }));
    expect((await listProducts(db, U.designer.id, { projectId: s.projectId })).find((p) => p.id === productId)!.approval_status).toBe("proposed");
    await saveProduct(db, U.designer.id, productId, product());
    await recordClientDecision(db, U.manager.id, { productIds: [productId], decision: "approved", name: "Dana Rivera" });
    await ownerApproveProducts(db, U.owner.id, { productIds: [productId] });
  });

  it("drafts a PO, allocates freight, and requires the owner to approve before it can be marked ordered", async () => {
    const po = await createPurchaseOrder(db, U.finance.id, { projectId: s.projectId, vendorId, productIds: [productId] });
    poId = po.id;
    expect(po.number).toMatch(/^PO-\d{4}-0001$/);
    await expect(createPurchaseOrder(db, U.finance.id, { projectId: s.projectId, vendorId, productIds: [productId] })).rejects.toThrow(/already on PO-/);
    const doc = await getPurchaseOrder(db, U.finance.id, poId);
    await updatePurchaseOrder(db, U.finance.id, poId, { freightCents: 300_01, items: [{ id: doc.items[0]!.id, quantity: 3, unitCostCents: 2_450_00 }] });
    expect((await getPurchaseOrder(db, U.finance.id, poId)).items[0]!.allocated_freight_cents).toBe(300_01);
    await expect(setPurchaseOrderStatus(db, U.finance.id, poId, { status: "ordered" })).rejects.toThrow(/draft and cannot move to ordered/);
    await expect(q("UPDATE purchase_orders SET status = 'ordered' WHERE id = $1", [poId])).rejects.toThrow(/check/i);
    await expect(approvePurchaseOrder(db, U.finance.id, poId, {})).rejects.toThrow(/Only the owner/);
    await approvePurchaseOrder(db, U.owner.id, poId, { note: "Within budget" });
    await expect(updatePurchaseOrder(db, U.finance.id, poId, { freightCents: 1 })).rejects.toThrow(/cannot be edited/);
    await setPurchaseOrderStatus(db, U.finance.id, poId, { status: "ordered", confirmationRef: "SO-5521" });
  });

  it("records partial receipts and backorders, then completes", async () => {
    const item = (await getPurchaseOrder(db, U.finance.id, poId)).items[0]!;
    await expect(receiveItems(db, U.finance.id, poId, { items: [{ id: item.id, receivedQuantity: 4 }] })).rejects.toThrow(/more than ordered/);
    const r1 = await receiveItems(db, U.finance.id, poId, { items: [{ id: item.id, receivedQuantity: 2, backordered: true }] });
    expect(r1.fullyReceived).toBe(false);
    expect((await q("SELECT count(*)::int AS n FROM notifications WHERE kind = 'backorder'"))[0]!.n).toBe(1);
    const r2 = await receiveItems(db, U.finance.id, poId, { items: [{ id: item.id, receivedQuantity: 3 }] });
    expect(r2.fullyReceived).toBe(true);
    expect((await getPurchaseOrder(db, U.finance.id, poId)).status).toBe("received");
  });

  it("a return of resold goods produces a client credit note; returns cannot exceed receipts", async () => {
    const item = (await getPurchaseOrder(db, U.finance.id, poId)).items[0]!;
    await expect(returnItem(db, U.finance.id, poId, item.id, { quantity: 4, reason: "Damaged" })).rejects.toThrow(/only return items that were received/);
    const r = await returnItem(db, U.finance.id, poId, item.id, { quantity: 1, reason: "Arrived damaged", creditClient: true, taxRatePpm: 92_500 });
    expect(r.credit!.number).toMatch(/^CN-/);
    const [p] = await q("SELECT client_id FROM projects WHERE id = $1", [s.projectId]);
    const acct = await getClientAccount(db, U.finance.id, p!.client_id);
    expect(acct.credits[0]!.amount_cents).toBe(3_200_00);
    expect(acct.credits[0]!.tax_cents).toBe(296_00);
    expect(acct.unappliedCents).toBe(3_496_00);
  });

  it("substitutions need the substitute approved and flag a client price difference", async () => {
    const sub = await saveProduct(db, U.designer.id, null, product({ name: "Alternate recliner", clientPriceCents: 3_350_00 }));
    await saveProduct(db, U.finance.id, sub.id, product({ name: "Alternate recliner", clientPriceCents: 3_350_00, costs: { tradePriceCents: null, acquisitionCostCents: 2_500_00, markupPpm: 300_000 } }));
    const po2 = await (async () => {
      const p2 = await saveProduct(db, U.designer.id, null, product({ name: "Side chair", quantity: 2, clientPriceCents: 500_00 }));
      await saveProduct(db, U.finance.id, p2.id, product({ name: "Side chair", quantity: 2, clientPriceCents: 500_00, costs: { tradePriceCents: null, acquisitionCostCents: 300_00, markupPpm: 0 } }));
      await recordClientDecision(db, U.manager.id, { productIds: [p2.id], decision: "approved", name: "Dana" });
      await ownerApproveProducts(db, U.owner.id, { productIds: [p2.id] });
      return createPurchaseOrder(db, U.finance.id, { projectId: s.projectId, vendorId, productIds: [p2.id] });
    })();
    const item = (await getPurchaseOrder(db, U.finance.id, po2.id)).items[0]!;
    await expect(substituteItem(db, U.owner.id, po2.id, item.id, { productId: sub.id, reason: "Discontinued" })).rejects.toThrow(/needs the client's approval/);
    await recordClientDecision(db, U.manager.id, { productIds: [sub.id], decision: "approved", name: "Dana" });
    await ownerApproveProducts(db, U.owner.id, { productIds: [sub.id] });
    const r = await substituteItem(db, U.owner.id, po2.id, item.id, { productId: sub.id, reason: "Discontinued" });
    expect(r.changeOrderSuggested).toBe(true);
    expect(r.clientPriceDeltaCents).toBe((3_350_00 - 500_00) * 2);
  });
});

describe("Acceptance — custom fabrication", () => {
  it("prices fabrication, proposes a client view without costs, and only the owner commits", async () => {
    const r = await saveFabrication(db, U.finance.id, null, {
      projectId: s.projectId, roomId, name: "Custom reception desk",
      components: [
        { id: "d", kind: "design_hours", label: "Design", quantity: 1, unitCostCents: 0, hoursCh: 600, rateCents: 175_00, costRateCents: 60_00 },
        { id: "q", kind: "subcontractor_quote", label: "Millwork shop quote", quantity: 1, unitCostCents: 8_000_00 },
        { id: "m", kind: "materials", label: "Walnut (also in quote)", quantity: 1, unitCostCents: 1_500_00 },
      ],
      wastePpm: 100_000, warrantyPpm: 20_000, contingencyPpm: 100_000, markupPpm: 250_000, quoteIncludesLaborAndMaterials: true, contractType: "fixed_price",
    });
    expect(r.result.directCostCents).toBe(8_000_00);
    expect(r.result.designFeeCents).toBe(1_050_00);
    await expect(saveFabrication(db, U.designer.id, null, {})).rejects.toThrow();
    await expect(listFabrication(db, U.designer.id, null)).rejects.toThrow(/Only the owner or financial administrator/);
    const p = await setFabricationStatus(db, U.finance.id, r.id, { status: "proposed" });
    const [snap] = await q("SELECT client_json FROM document_snapshots WHERE sha256 = $1", [p.snapshotSha256]);
    expect(findForbiddenKeys(snap!.client_json)).toEqual([]);
    expect(JSON.stringify(snap!.client_json)).not.toMatch(/800000|subcontractor|Millwork/);
    const row = (await listFabrication(db, U.finance.id, s.projectId))[0]!;
    expect(clientFabricationView(row).totalCents).toBe(1_050_00 + r.result.clientPriceCents);
    await expect(saveFabrication(db, U.finance.id, r.id, { projectId: s.projectId, name: "x", components: [], wastePpm: 0, warrantyPpm: 0, contingencyPpm: 0, markupPpm: 0, quoteIncludesLaborAndMaterials: false, contractType: "fixed_price" })).rejects.toThrow(/proposed/);
    await setFabricationStatus(db, U.finance.id, r.id, { status: "client_approved", name: "Dana Rivera" });
    await expect(setFabricationStatus(db, U.finance.id, r.id, { status: "committed" })).rejects.toThrow(/Only the owner/);
    await setFabricationStatus(db, U.owner.id, r.id, { status: "committed", committedCents: 8_000_00 });
  });
});

describe("supplier bills and contractor invoices", () => {
  it("records contractor invoices for non-employees only, refuses duplicates, and separates approval from payment", async () => {
    const [contractor] = await q("SELECT id FROM team_members WHERE user_id = $1", [U.contractor.id]);
    const [employee] = await q("SELECT id FROM team_members WHERE user_id = $1", [U.designer.id]);
    await expect(createBill(db, U.finance.id, { teamMemberId: employee!.id, billNumber: "1", amountCents: 100 })).rejects.toThrow(/payroll/);
    const b = await createBill(db, U.finance.id, { teamMemberId: contractor!.id, projectId: s.projectId, billNumber: "CD-001", amountCents: 1_300_00, category: "contract_labor" });
    await expect(createBill(db, U.finance.id, { teamMemberId: contractor!.id, billNumber: "CD-001", amountCents: 1 })).rejects.toThrow(/already recorded/);
    await expect(setBillStatus(db, U.finance.id, b.id, { status: "paid" })).rejects.toThrow(/open and cannot become paid/);
    await expect(setBillStatus(db, U.finance.id, b.id, { status: "approved" })).rejects.toThrow(/Only the owner/);
    await setBillStatus(db, U.owner.id, b.id, { status: "approved" });
    await setBillStatus(db, U.finance.id, b.id, { status: "paid", paidOn: "2026-12-10" });
    await expect(createBill(db, U.designer.id, { vendorId, billNumber: "V1", amountCents: 1 })).rejects.toThrow(/Only the owner/);
  });
});
