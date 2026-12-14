/** HTTP routes for Phase 3: vendors, furniture, approvals, fabrication, purchase orders and bills. */
import type { Db } from "../db";
import type { Ctx, Router } from "../http";
import * as pr from "../procurement";
import { idParam, userOf } from "./operations";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidQ = (c: Ctx, k: string) => {
  const v = c.query.get(k);
  return v && UUID.test(v) ? v : null;
};

export function registerProcurement(r: Router, db: Db) {
  r.get("/api/vendors", (c) => pr.listVendors(db, userOf(c)));
  r.post("/api/vendors", async (c) => pr.saveVendor(db, userOf(c), null, await c.body()));
  r.put("/api/vendors/:id", async (c) => pr.saveVendor(db, userOf(c), idParam(c), await c.body()));

  r.get("/api/furniture", (c) => pr.listProducts(db, userOf(c), { projectId: uuidQ(c, "projectId"), library: c.query.get("library") === "1", includeArchived: c.query.get("archived") === "1" }));
  r.post("/api/furniture", async (c) => pr.saveProduct(db, userOf(c), null, await c.body()));
  r.put("/api/furniture/:id", async (c) => pr.saveProduct(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/furniture/:id/copy", async (c) => pr.copyProductToProject(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/furniture/client-decision", async (c) => pr.recordClientDecision(db, userOf(c), await c.body()));
  r.post("/api/furniture/owner-approval", async (c) => pr.ownerApproveProducts(db, userOf(c), await c.body()));

  r.get("/api/fabrication", (c) => pr.listFabrication(db, userOf(c), uuidQ(c, "projectId")));
  r.post("/api/fabrication", async (c) => pr.saveFabrication(db, userOf(c), null, await c.body()));
  r.put("/api/fabrication/:id", async (c) => pr.saveFabrication(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/fabrication/:id/status", async (c) => pr.setFabricationStatus(db, userOf(c), idParam(c), await c.body()));

  r.get("/api/purchase-orders", (c) => pr.listPurchaseOrders(db, userOf(c), uuidQ(c, "projectId")));
  r.post("/api/purchase-orders", async (c) => pr.createPurchaseOrder(db, userOf(c), await c.body()));
  r.get("/api/purchase-orders/:id", (c) => pr.getPurchaseOrder(db, userOf(c), idParam(c)));
  r.put("/api/purchase-orders/:id", async (c) => pr.updatePurchaseOrder(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/purchase-orders/:id/approve", async (c) => pr.approvePurchaseOrder(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/purchase-orders/:id/status", async (c) => pr.setPurchaseOrderStatus(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/purchase-orders/:id/receive", async (c) => pr.receiveItems(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/purchase-orders/:id/items/:item/substitute", async (c) => pr.substituteItem(db, userOf(c), idParam(c), idParam(c, "item"), await c.body()));
  r.post("/api/purchase-orders/:id/items/:item/return", async (c) => pr.returnItem(db, userOf(c), idParam(c), idParam(c, "item"), await c.body()));

  r.get("/api/bills", (c) => pr.listBills(db, userOf(c), { projectId: uuidQ(c, "projectId"), contractor: c.query.get("contractor") === null ? null : c.query.get("contractor") === "1" }));
  r.post("/api/bills", async (c) => pr.createBill(db, userOf(c), await c.body()));
  r.post("/api/bills/:id/status", async (c) => pr.setBillStatus(db, userOf(c), idParam(c), await c.body()));
}
