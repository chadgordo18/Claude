/**
 * Phase 3 — vendors, furniture library, client and owner approvals, custom fabrication, purchase orders,
 * receiving, returns, supplier bills and contractor invoices (Sections 18–21).
 *
 * Confidential supplier data (trade prices, acquisition costs, markups, trade terms) lives in
 * finance-only storage and is returned only to the owner and financial administrator.
 * Nothing here places an order or pays anyone: every purchase needs a recorded owner approval, and
 * marking an order placed or a bill paid records an action a person took outside the system.
 */
import { z } from "zod";
import { allocateFreight } from "../src/domain/billing";
import { computeFabrication, fabInputsSchema, type FabInputs } from "../src/domain/fabrication";
import { applyPpm, sum } from "../src/domain/money";
import { TAX_CLASSES } from "../src/domain/types";
import { approval, audit, loadOrg, nextNumber, notify, num, requireFinance, requireManager, requireOwner, requireStaffM, requireText, setAuditReason, snapshot, today, type Row } from "./common";
import type { Db, Tx } from "./db";
import { conflict, forbidden, notFound, unprocessable } from "./errors";
import type { Membership } from "./estimates";
import { issueCreditNoteIn } from "./invoicing";

const cents = (min = 0) => z.number().int().min(min).max(10_000_000_000);
const optDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null);

/* ───────── Vendors ───────── */

const vendorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  kind: z.enum(["supplier", "manufacturer", "fabricator", "upholsterer", "installer", "freight", "receiving", "consultant", "other"]).default("supplier"),
  contactName: z.string().max(200).default(""),
  email: z.string().max(200).default(""),
  phone: z.string().max(60).default(""),
  website: z.string().max(300).default(""),
  tradeTerms: z.string().max(2000).default(""),
  notes: z.string().max(4000).default(""),
  archived: z.boolean().default(false),
});

export async function listVendors(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const rows = await tx.query(
      `SELECT v.*, (SELECT count(*)::int FROM purchase_orders po WHERE po.vendor_id = v.id) AS po_count
       FROM vendors v WHERE v.org_id = $1 ORDER BY v.archived, v.name`,
      [m.orgId],
    );
    // Trade terms are confidential vendor data.
    return rows.map((v) => (m.canSeeCosts ? v : { ...v, trade_terms: undefined }));
  });
}

export async function saveVendor(db: Db, userId: string, id: string | null, input: unknown) {
  const v = vendorSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    if (id) {
      const existing = await loadOrg(tx, "vendors", id, m.orgId, { lock: true });
      const terms = m.canSeeCosts ? v.tradeTerms : existing.trade_terms;
      await tx.query(
        "UPDATE vendors SET name = $2, kind = $3, contact_name = $4, email = $5, phone = $6, website = $7, trade_terms = $8, notes = $9, archived = $10 WHERE id = $1",
        [id, v.name, v.kind, v.contactName, v.email, v.phone, v.website, terms, v.notes, v.archived],
      );
      return { id };
    }
    const [row] = await tx.query(
      "INSERT INTO vendors (org_id, name, kind, contact_name, email, phone, website, trade_terms, notes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
      [m.orgId, v.name, v.kind, v.contactName, v.email, v.phone, v.website, m.canSeeCosts ? v.tradeTerms : "", v.notes],
    );
    return { id: row!.id as string };
  });
}

/* ───────── Furniture library ───────── */

const productSchema = z.object({
  projectId: z.string().uuid().nullable().default(null),
  roomId: z.string().uuid().nullable().default(null),
  vendorId: z.string().uuid().nullable().default(null),
  name: z.string().trim().min(1).max(200),
  category: z.string().max(100).default(""),
  imageUrl: z.string().url().max(1000).nullable().default(null),
  productUrl: z.string().url().max(1000).nullable().default(null),
  imageAttachmentId: z.string().uuid().nullable().default(null),
  sku: z.string().max(100).default(""),
  quantity: z.number().int().min(0).max(100_000).default(1),
  dimensions: z.string().max(300).default(""),
  material: z.string().max(300).default(""),
  finish: z.string().max(300).default(""),
  commercialNotes: z.string().max(2000).default(""),
  notes: z.string().max(4000).default(""),
  retailPriceCents: cents().nullable().default(null),
  clientPriceCents: cents().nullable().default(null),
  shippingCents: cents().default(0),
  receivingCents: cents().default(0),
  storageCents: cents().default(0),
  installationCents: cents().default(0),
  warranty: z.string().max(500).default(""),
  leadTimeWeeks: z.number().int().min(0).max(260).nullable().default(null),
  taxClass: z.enum(TAX_CLASSES).default("merchandise"),
  purchasingModel: z.enum(["client_direct", "studio_resale", "studio_disclosed"]).default("studio_resale"),
  specs: z.array(z.object({ key: z.string().trim().min(1).max(100), value: z.string().max(1000) })).max(50).default([]),
  /** Finance only. Ignored (never cleared) for anyone else. */
  costs: z
    .object({ tradePriceCents: cents().nullable(), acquisitionCostCents: cents().nullable(), markupPpm: z.number().int().min(0).max(5_000_000).nullable(), costNotes: z.string().max(2000).default("") })
    .optional(),
});

/** Fields that change what the client approved; editing them resets the approval. */
const APPROVAL_FIELDS = ["name", "quantity", "dimensions", "material", "finish", "client_price_cents", "vendor_id", "sku"];

export async function listProducts(db: Db, userId: string, f: { projectId?: string | null; library?: boolean; includeArchived?: boolean }) {
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const rows = await tx.query(
      `SELECT fp.*, v.name AS vendor_name, r.name AS room_name, p.name AS project_name,
         COALESCE((SELECT json_agg(json_build_object('key', s.key, 'value', s.value) ORDER BY s.key) FROM product_specifications s WHERE s.product_id = fp.id), '[]') AS specs
       FROM furniture_products fp LEFT JOIN vendors v ON v.id = fp.vendor_id LEFT JOIN rooms r ON r.id = fp.room_id LEFT JOIN projects p ON p.id = fp.project_id
       WHERE fp.org_id = $1 AND ($2::uuid IS NULL OR fp.project_id = $2) AND (NOT $3 OR fp.project_id IS NULL) AND ($4 OR NOT fp.archived)
       ORDER BY r.name NULLS FIRST, fp.name`,
      [m.orgId, f.projectId ?? null, !!f.library, !!f.includeArchived],
    );
    let costs = new Map<string, Row>();
    if (m.canSeeCosts && rows.length) {
      costs = new Map((await tx.query("SELECT * FROM furniture_product_costs WHERE product_id = ANY($1)", [rows.map((r) => r.id)])).map((c) => [c.product_id, c]));
    }
    return rows.map((r) => shapeProduct(r, m, costs.get(r.id)));
  });
}

function shapeProduct(r: Row, m: Membership, c?: Row) {
  const out: Row = {
    ...r,
    retail_price_cents: r.retail_price_cents === null ? null : num(r.retail_price_cents),
    client_price_cents: r.client_price_cents === null ? null : num(r.client_price_cents),
    shipping_cents: num(r.shipping_cents), receiving_cents: num(r.receiving_cents), storage_cents: num(r.storage_cents), installation_cents: num(r.installation_cents),
  };
  if (m.canSeeCosts) {
    const acq = c?.acquisition_cost_cents === null || c?.acquisition_cost_cents === undefined ? null : num(c.acquisition_cost_cents);
    out.costs = {
      tradePriceCents: c?.trade_price_cents === null || c?.trade_price_cents === undefined ? null : num(c.trade_price_cents),
      acquisitionCostCents: acq,
      markupPpm: c?.markup_ppm ?? null,
      costNotes: c?.cost_notes ?? "",
      // Suggested client price from cost and markup; the stored client price is what the client sees.
      suggestedClientPriceCents: acq !== null && c?.markup_ppm !== null && c?.markup_ppm !== undefined ? acq + applyPpm(acq, c.markup_ppm) : null,
      unitMarginCents: acq !== null && out.client_price_cents !== null ? out.client_price_cents - acq : null,
    };
  }
  return out;
}

export async function saveProduct(db: Db, userId: string, id: string | null, input: unknown) {
  const p = productSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    if (p.projectId) await loadOrg(tx, "projects", p.projectId, m.orgId);
    if (p.roomId) {
      const [r] = await tx.query("SELECT 1 FROM rooms WHERE id = $1 AND project_id = $2", [p.roomId, p.projectId]);
      if (!r) throw unprocessable("That room is not part of this project.");
    }
    if (p.vendorId) await loadOrg(tx, "vendors", p.vendorId, m.orgId);
    if (p.imageAttachmentId) await loadOrg(tx, "attachments", p.imageAttachmentId, m.orgId);
    const values = [
      p.projectId, p.roomId, p.vendorId, p.name, p.category, p.imageUrl, p.productUrl, p.imageAttachmentId, p.sku, p.quantity, p.dimensions, p.material, p.finish,
      p.commercialNotes, p.notes, p.retailPriceCents, p.clientPriceCents, p.shippingCents, p.receivingCents, p.storageCents, p.installationCents, p.warranty,
      p.leadTimeWeeks, p.taxClass, p.purchasingModel,
    ];
    let productId = id;
    if (id) {
      const before = await loadOrg(tx, "furniture_products", id, m.orgId, { lock: true });
      const [locked] = await tx.query("SELECT 1 FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.purchase_order_id WHERE poi.product_id = $1 AND po.status NOT IN ('draft','cancelled') LIMIT 1", [id]);
      await tx.query(
        `UPDATE furniture_products SET project_id = $2, room_id = $3, vendor_id = $4, name = $5, category = $6, image_url = $7, product_url = $8, image_attachment_id = $9,
           sku = $10, quantity = $11, dimensions = $12, material = $13, finish = $14, commercial_notes = $15, notes = $16, retail_price_cents = $17, client_price_cents = $18,
           shipping_cents = $19, receiving_cents = $20, storage_cents = $21, installation_cents = $22, warranty = $23, lead_time_weeks = $24, tax_class = $25,
           purchasing_model = $26, updated_at = now() WHERE id = $1`,
        [id, ...values],
      );
      const [after] = await tx.query("SELECT * FROM furniture_products WHERE id = $1", [id]);
      const changed = APPROVAL_FIELDS.some((f) => String(before[f] ?? "") !== String(after![f] ?? ""));
      if (changed && before.approval_status !== "proposed") {
        if (locked) throw conflict("This item is on an approved purchase order. Record the change as a substitution or change order instead.");
        await tx.query("UPDATE furniture_products SET approval_status = 'proposed', client_approval_id = NULL, owner_approval_id = NULL WHERE id = $1", [id]);
        await audit(tx, m, "furniture_products", id, "approval_reset", { fields: APPROVAL_FIELDS.filter((f) => String(before[f] ?? "") !== String(after![f] ?? "")) });
      }
    } else {
      const [row] = await tx.query(
        `INSERT INTO furniture_products (org_id, project_id, room_id, vendor_id, name, category, image_url, product_url, image_attachment_id, sku, quantity, dimensions,
           material, finish, commercial_notes, notes, retail_price_cents, client_price_cents, shipping_cents, receiving_cents, storage_cents, installation_cents, warranty,
           lead_time_weeks, tax_class, purchasing_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26) RETURNING id`,
        [m.orgId, ...values],
      );
      productId = row!.id;
    }
    await tx.query("DELETE FROM product_specifications WHERE product_id = $1", [productId]);
    for (const s of p.specs) await tx.query("INSERT INTO product_specifications (org_id, product_id, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [m.orgId, productId, s.key, s.value]);
    if (p.costs) {
      if (!m.canSeeCosts) throw forbidden("Only the owner or financial administrator can enter supplier costs.");
      await tx.query(
        `INSERT INTO furniture_product_costs (product_id, org_id, trade_price_cents, acquisition_cost_cents, markup_ppm, cost_notes) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (product_id) DO UPDATE SET trade_price_cents = EXCLUDED.trade_price_cents, acquisition_cost_cents = EXCLUDED.acquisition_cost_cents,
           markup_ppm = EXCLUDED.markup_ppm, cost_notes = EXCLUDED.cost_notes`,
        [productId, m.orgId, p.costs.tradePriceCents, p.costs.acquisitionCostCents, p.costs.markupPpm, p.costs.costNotes],
      );
    }
    return { id: productId as string };
  });
}

/** Copy a library item into a project (the library item is never modified by project edits). */
export async function copyProductToProject(db: Db, userId: string, productId: string, input: unknown) {
  const t = z.object({ projectId: z.string().uuid(), roomId: z.string().uuid().nullable().default(null), quantity: z.number().int().min(1).max(100_000).default(1) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireStaffM(tx, userId);
    const src = await loadOrg(tx, "furniture_products", productId, m.orgId);
    await loadOrg(tx, "projects", t.projectId, m.orgId);
    if (t.roomId) {
      const [r] = await tx.query("SELECT 1 FROM rooms WHERE id = $1 AND project_id = $2", [t.roomId, t.projectId]);
      if (!r) throw unprocessable("That room is not part of this project.");
    }
    const [row] = await tx.query(
      `INSERT INTO furniture_products (org_id, project_id, room_id, vendor_id, name, category, image_url, product_url, image_attachment_id, sku, quantity, dimensions, material,
         finish, commercial_notes, notes, retail_price_cents, client_price_cents, shipping_cents, receiving_cents, storage_cents, installation_cents, warranty, lead_time_weeks,
         tax_class, purchasing_model)
       SELECT org_id, $2, $3, vendor_id, name, category, image_url, product_url, image_attachment_id, sku, $4, dimensions, material, finish, commercial_notes, notes,
         retail_price_cents, client_price_cents, shipping_cents, receiving_cents, storage_cents, installation_cents, warranty, lead_time_weeks, tax_class, purchasing_model
       FROM furniture_products WHERE id = $1 RETURNING id`,
      [src.id, t.projectId, t.roomId, t.quantity],
    );
    await tx.query("INSERT INTO product_specifications (org_id, product_id, key, value) SELECT org_id, $2, key, value FROM product_specifications WHERE product_id = $1", [src.id, row!.id]);
    await tx.query(
      "INSERT INTO furniture_product_costs (product_id, org_id, trade_price_cents, acquisition_cost_cents, markup_ppm, cost_notes) SELECT $2, org_id, trade_price_cents, acquisition_cost_cents, markup_ppm, cost_notes FROM furniture_product_costs WHERE product_id = $1",
      [src.id, row!.id],
    );
    return { id: row!.id as string };
  });
}

/** Client-safe description of a selection (what the client approves). Never includes costs. */
export function clientProductView(p: Row) {
  return {
    name: p.name, room: p.room_name ?? null, vendor: p.vendor_name ?? null, sku: p.sku, quantity: p.quantity, dimensions: p.dimensions, material: p.material, finish: p.finish,
    leadTimeWeeks: p.lead_time_weeks, warranty: p.warranty, unitPriceCents: p.client_price_cents === null ? null : num(p.client_price_cents),
    extendedCents: p.client_price_cents === null ? null : num(p.client_price_cents) * p.quantity,
    deliveryCents: num(p.shipping_cents) + num(p.receiving_cents) + num(p.installation_cents), purchasingModel: p.purchasing_model, imageUrl: p.image_url, productUrl: p.product_url,
  };
}

/**
 * Records the client's decision on one or more selections (staff-recorded from a signed approval sheet or
 * written confirmation). The approved content is hashed so later edits are detectable.
 */
export async function recordClientDecision(db: Db, userId: string, input: unknown) {
  const d = z
    .object({ productIds: z.array(z.string().uuid()).min(1).max(200), decision: z.enum(["approved", "rejected"]), name: z.string().trim().min(1).max(200), email: z.string().max(200).default(""), note: z.string().max(2000).default("") })
    .parse(input);
  return db.system(async (tx) => {
    const m = await requireManager(tx, userId);
    const rows = await tx.query(
      `SELECT fp.*, r.name AS room_name, v.name AS vendor_name FROM furniture_products fp LEFT JOIN rooms r ON r.id = fp.room_id LEFT JOIN vendors v ON v.id = fp.vendor_id
       WHERE fp.id = ANY($1) AND fp.org_id = $2 FOR UPDATE OF fp`,
      [d.productIds, m.orgId],
    );
    if (rows.length !== new Set(d.productIds).size) throw notFound("Some selections were not found.");
    if (rows.some((r) => !r.project_id)) throw unprocessable("Library items are approved per project. Add the item to a project first.");
    if (d.decision === "approved" && rows.some((r) => r.purchasing_model !== "client_direct" && r.client_price_cents === null)) throw unprocessable("Set a client price before recording approval.");
    const view = rows.map(clientProductView);
    const snap = await snapshot(tx, m, "furniture_products", rows[0]!.id, "furniture_approval", view, view);
    for (const r of rows) {
      const approvalId = await approval(tx, m, { entity: "furniture_products", entityId: r.id, kind: "furniture_client_approval:staff_recorded", decision: d.decision, actorName: d.name, actorEmail: d.email, note: d.note, sha: snap.sha });
      await tx.query("UPDATE furniture_products SET approval_status = $2, client_approval_id = $3, owner_approval_id = NULL, updated_at = now() WHERE id = $1", [
        r.id, d.decision === "approved" ? "client_approved" : "client_rejected", approvalId,
      ]);
    }
    return { snapshotSha256: snap.sha, count: rows.length };
  });
}

/** Owner approval to purchase. Required before any purchase order containing the item can be approved. */
export async function ownerApproveProducts(db: Db, userId: string, input: unknown) {
  const d = z.object({ productIds: z.array(z.string().uuid()).min(1).max(200), note: z.string().max(2000).default("") }).parse(input);
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const rows = await tx.query("SELECT * FROM furniture_products WHERE id = ANY($1) AND org_id = $2 FOR UPDATE", [d.productIds, m.orgId]);
    if (rows.length !== new Set(d.productIds).size) throw notFound("Some selections were not found.");
    for (const r of rows) {
      if (r.approval_status !== "client_approved") throw conflict(`"${r.name}" needs the client's approval first.`);
      const [c] = await tx.query("SELECT acquisition_cost_cents FROM furniture_product_costs WHERE product_id = $1", [r.id]);
      if (r.purchasing_model !== "client_direct" && (c?.acquisition_cost_cents === null || c?.acquisition_cost_cents === undefined)) throw unprocessable(`Enter the acquisition cost for "${r.name}" before approving the purchase.`);
      const approvalId = await approval(tx, m, { entity: "furniture_products", entityId: r.id, kind: "furniture_owner_approval", decision: "approved", note: d.note });
      await tx.query("UPDATE furniture_products SET approval_status = 'owner_approved', owner_approval_id = $2, updated_at = now() WHERE id = $1", [r.id, approvalId]);
    }
    return { count: rows.length };
  });
}

/* ───────── Custom fabrication ───────── */

const fabSchema = fabInputsSchema.extend({
  projectId: z.string().uuid(),
  roomId: z.string().uuid().nullable().default(null),
  vendorId: z.string().uuid().nullable().default(null),
  name: z.string().trim().min(1).max(200),
  notes: z.string().max(4000).default(""),
  taxClass: z.enum(TAX_CLASSES).default("fabrication"),
});

function fabInputsOf(row: Row): FabInputs {
  return {
    components: row.components ?? [], wastePpm: row.waste_ppm, warrantyPpm: row.warranty_ppm, contingencyPpm: row.contingency_ppm, markupPpm: row.markup_ppm,
    quoteIncludesLaborAndMaterials: row.quote_includes_labor_and_materials, contractType: row.contract_type,
  };
}

export async function listFabrication(db: Db, userId: string, projectId: string | null) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT f.*, p.name AS project_name, r.name AS room_name, v.name AS vendor_name FROM fabrication_estimates f JOIN projects p ON p.id = f.project_id
       LEFT JOIN rooms r ON r.id = f.room_id LEFT JOIN vendors v ON v.id = f.vendor_id WHERE f.org_id = $1 AND ($2::uuid IS NULL OR f.project_id = $2) ORDER BY f.created_at DESC`,
      [m.orgId, projectId],
    );
    return rows.map((r) => ({ ...r, result: computeFabrication(fabInputsOf(r)), quoted_cents: num(r.quoted_cents), committed_cents: num(r.committed_cents), actual_cents: num(r.actual_cents) }));
  });
}

export async function saveFabrication(db: Db, userId: string, id: string | null, input: unknown) {
  const f = fabSchema.parse(input);
  const result = computeFabrication(f);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "projects", f.projectId, m.orgId);
    if (f.vendorId) await loadOrg(tx, "vendors", f.vendorId, m.orgId);
    const quoted = sum(f.components.filter((c) => c.kind === "subcontractor_quote").map((c) => c.quantity * c.unitCostCents));
    const values = [
      f.projectId, f.roomId, f.vendorId, f.name, f.contractType, JSON.stringify(f.components), f.quoteIncludesLaborAndMaterials, quoted, f.contingencyPpm, f.markupPpm,
      f.taxClass, f.wastePpm, f.warrantyPpm, result.clientPriceCents, result.designFeeCents, f.notes,
    ];
    if (id) {
      const row = await loadOrg(tx, "fabrication_estimates", id, m.orgId, { lock: true });
      if (row.status !== "draft") throw conflict(`This fabrication estimate is ${row.status}. Create a revision or a change order instead.`);
      await tx.query(
        `UPDATE fabrication_estimates SET project_id = $2, room_id = $3, vendor_id = $4, name = $5, contract_type = $6, components = $7, quote_includes_labor_and_materials = $8,
           quoted_cents = $9, contingency_ppm = $10, markup_ppm = $11, tax_class = $12, waste_ppm = $13, warranty_ppm = $14, client_price_cents = $15, design_fee_cents = $16,
           notes = $17, updated_at = now() WHERE id = $1`,
        [id, ...values],
      );
      return { id, result };
    }
    const [row] = await tx.query(
      `INSERT INTO fabrication_estimates (org_id, project_id, room_id, vendor_id, name, contract_type, components, quote_includes_labor_and_materials, quoted_cents,
         contingency_ppm, markup_ppm, tax_class, waste_ppm, warranty_ppm, client_price_cents, design_fee_cents, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [m.orgId, ...values],
    );
    return { id: row!.id as string, result };
  });
}

/** Client-facing fabrication proposal: design fee and fabricated price only — never the cost build-up. */
export function clientFabricationView(row: Row, project?: string) {
  const r = computeFabrication(fabInputsOf(row));
  return {
    name: row.name, project: project ?? row.project_name, room: row.room_name ?? null, contractType: row.contract_type, notes: row.notes,
    designFeeCents: r.designFeeCents, fabricationPriceCents: r.clientPriceCents, totalCents: r.designFeeCents + r.clientPriceCents,
    designIntentOnly: row.design_intent_only,
  };
}

export async function setFabricationStatus(db: Db, userId: string, id: string, input: unknown) {
  const d = z
    .object({ status: z.enum(["proposed", "client_approved", "committed", "complete", "cancelled", "draft"]), name: z.string().max(200).default(""), email: z.string().max(200).default(""), note: z.string().max(2000).default(""), committedCents: cents().optional(), actualCents: cents().optional() })
    .parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const row = await loadOrg(tx, "fabrication_estimates", id, m.orgId, { lock: true });
    const allowed: Record<string, string[]> = { draft: ["proposed", "cancelled"], proposed: ["client_approved", "draft", "cancelled"], client_approved: ["committed", "cancelled"], committed: ["complete", "committed"], complete: [], cancelled: [] };
    if (!allowed[row.status]?.includes(d.status)) throw conflict(`A ${row.status} fabrication estimate cannot move to ${d.status}.`);
    if (d.status === "proposed") {
      const view = clientFabricationView(row);
      const snap = await snapshot(tx, m, "fabrication_estimates", id, "fabrication_proposal", { inputs: fabInputsOf(row), result: computeFabrication(fabInputsOf(row)) }, view);
      await tx.query("UPDATE fabrication_estimates SET status = 'proposed', snapshot_id = $2, updated_at = now() WHERE id = $1", [id, snap.id]);
      return { ok: true, snapshotSha256: snap.sha };
    }
    if (d.status === "client_approved") {
      requireText(d.name, "Enter the name of the person approving.");
      const [s] = await tx.query("SELECT sha256 FROM document_snapshots WHERE id = $1", [row.snapshot_id]);
      const approvalId = await approval(tx, m, { entity: "fabrication_estimates", entityId: id, kind: "fabrication_client_approval:staff_recorded", decision: "approved", actorName: d.name, actorEmail: d.email, note: d.note, sha: s?.sha256 ?? null });
      await tx.query("UPDATE fabrication_estimates SET status = 'client_approved', client_approval_id = $2, updated_at = now() WHERE id = $1", [id, approvalId]);
      return { ok: true };
    }
    if (d.status === "committed") {
      // Committing to a fabricator is an owner decision; it records the commitment, it does not place an order.
      if (!m.isOwner) throw forbidden("Only the owner can commit to a fabricator.");
    }
    await setAuditReason(tx, d.note || d.status);
    await tx.query(
      "UPDATE fabrication_estimates SET status = $2, committed_cents = COALESCE($3, committed_cents), actual_cents = COALESCE($4, actual_cents), updated_at = now() WHERE id = $1",
      [id, d.status, d.committedCents ?? null, d.actualCents ?? null],
    );
    return { ok: true };
  });
}

/* ───────── Purchase orders ───────── */

async function poSummary(tx: Tx, poId: string) {
  const items = await tx.query(
    `SELECT poi.*, fp.name AS product_name, r.name AS room_name FROM purchase_order_items poi LEFT JOIN furniture_products fp ON fp.id = poi.product_id
     LEFT JOIN rooms r ON r.id = poi.room_id WHERE poi.purchase_order_id = $1 ORDER BY poi.description, poi.id`,
    [poId],
  );
  return items.map((i): Row => ({
    ...i, unit_cost_cents: num(i.unit_cost_cents), allocated_freight_cents: num(i.allocated_freight_cents), client_price_cents: num(i.client_price_cents),
    extended_cost_cents: num(i.unit_cost_cents) * i.quantity, landed_cost_cents: num(i.unit_cost_cents) * i.quantity + num(i.allocated_freight_cents),
  }));
}

export async function listPurchaseOrders(db: Db, userId: string, projectId: string | null) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT po.*, v.name AS vendor_name, p.name AS project_name,
         COALESCE((SELECT sum(unit_cost_cents * quantity + allocated_freight_cents) FROM purchase_order_items WHERE purchase_order_id = po.id AND status <> 'cancelled'), 0) AS total_cost_cents,
         COALESCE((SELECT sum(quantity) FROM purchase_order_items WHERE purchase_order_id = po.id AND status <> 'cancelled'), 0)::int AS units,
         COALESCE((SELECT sum(received_quantity) FROM purchase_order_items WHERE purchase_order_id = po.id), 0)::int AS received_units,
         EXISTS (SELECT 1 FROM purchase_order_items WHERE purchase_order_id = po.id AND backordered) AS has_backorder
       FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id JOIN projects p ON p.id = po.project_id
       WHERE po.org_id = $1 AND ($2::uuid IS NULL OR po.project_id = $2) ORDER BY po.created_at DESC`,
      [m.orgId, projectId],
    );
    return rows.map((r) => ({ ...r, freight_cents: num(r.freight_cents), total_cost_cents: num(r.total_cost_cents) }));
  });
}

export async function getPurchaseOrder(db: Db, userId: string, id: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    return loadPoDoc(tx, m.orgId, id);
  });
}

export async function loadPoDoc(tx: Tx, orgId: string, id: string): Promise<Row> {
  const po = await loadOrg(tx, "purchase_orders", id, orgId);
  const [ctx] = await tx.query(
    `SELECT v.name AS vendor_name, v.contact_name, v.email AS vendor_email, v.phone AS vendor_phone, p.name AS project_name, p.location, o.name AS org_name
     FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id JOIN projects p ON p.id = po.project_id JOIN organizations o ON o.id = po.org_id WHERE po.id = $1`,
    [id],
  );
  let ownerApproval: Row | null | undefined = null;
  if (po.owner_approval_id) [ownerApproval] = await tx.query("SELECT actor_name, created_at, note FROM approval_records WHERE id = $1", [po.owner_approval_id]);
  return { ...po, freight_cents: num(po.freight_cents), items: await poSummary(tx, id), context: ctx, ownerApproval };
}

/** Builds a draft PO from owner-approved selections of one vendor. Does not order anything. */
export async function createPurchaseOrder(db: Db, userId: string, input: unknown) {
  const d = z.object({ projectId: z.string().uuid(), vendorId: z.string().uuid(), productIds: z.array(z.string().uuid()).min(1).max(200), notes: z.string().max(4000).default("") }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "projects", d.projectId, m.orgId);
    await loadOrg(tx, "vendors", d.vendorId, m.orgId);
    const products = await tx.query(
      `SELECT fp.*, c.acquisition_cost_cents, c.trade_price_cents FROM furniture_products fp LEFT JOIN furniture_product_costs c ON c.product_id = fp.id
       WHERE fp.id = ANY($1) AND fp.org_id = $2`,
      [d.productIds, m.orgId],
    );
    if (products.length !== new Set(d.productIds).size) throw notFound("Some selections were not found.");
    for (const p of products) {
      if (p.project_id !== d.projectId) throw unprocessable(`"${p.name}" is not part of this project.`);
      if (p.vendor_id !== d.vendorId) throw unprocessable(`"${p.name}" is from a different vendor.`);
      if (p.purchasing_model === "client_direct") throw unprocessable(`"${p.name}" is purchased directly by the client.`);
      if (p.approval_status !== "owner_approved") throw conflict(`"${p.name}" needs client and owner approval before it can be ordered.`);
      const [onPo] = await tx.query("SELECT po.number FROM purchase_order_items poi JOIN purchase_orders po ON po.id = poi.purchase_order_id WHERE poi.product_id = $1 AND po.status <> 'cancelled' AND poi.status <> 'cancelled' LIMIT 1", [p.id]);
      if (onPo) throw conflict(`"${p.name}" is already on ${onPo.number}.`);
    }
    const number = await nextNumber(tx, m.orgId, "purchase_order", "PO");
    const [po] = await tx.query("INSERT INTO purchase_orders (org_id, project_id, vendor_id, number, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [m.orgId, d.projectId, d.vendorId, number, d.notes, m.userId]);
    for (const p of products) {
      await tx.query(
        `INSERT INTO purchase_order_items (org_id, purchase_order_id, product_id, room_id, description, quantity, unit_cost_cents, client_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [m.orgId, po!.id, p.id, p.room_id, [p.name, p.sku, p.finish].filter(Boolean).join(" · "), Math.max(1, p.quantity), num(p.acquisition_cost_cents ?? p.trade_price_cents), num(p.client_price_cents)],
      );
    }
    return { id: po!.id as string, number };
  });
}

const poEditSchema = z.object({
  freightCents: cents().default(0),
  notes: z.string().max(4000).default(""),
  expectedOn: optDate,
  items: z.array(z.object({ id: z.string().uuid(), quantity: z.number().int().min(1).max(100_000), unitCostCents: cents() })).default([]),
});

async function reallocateFreight(tx: Tx, poId: string, freight: number) {
  const items = await tx.query("SELECT id, unit_cost_cents, quantity FROM purchase_order_items WHERE purchase_order_id = $1 AND status <> 'cancelled' ORDER BY id", [poId]);
  const parts = allocateFreight(freight, items.map((i) => num(i.unit_cost_cents) * i.quantity));
  for (const [k, i] of items.entries()) await tx.query("UPDATE purchase_order_items SET allocated_freight_cents = $2 WHERE id = $1", [i.id, parts[k]]);
}

export async function updatePurchaseOrder(db: Db, userId: string, id: string, input: unknown) {
  const d = poEditSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", id, m.orgId, { lock: true });
    if (po.status !== "draft") throw conflict(`${po.number} is ${po.status}. Approved orders cannot be edited; cancel or record a substitution.`);
    for (const i of d.items) await tx.query("UPDATE purchase_order_items SET quantity = $3, unit_cost_cents = $4 WHERE id = $1 AND purchase_order_id = $2", [i.id, id, i.quantity, i.unitCostCents]);
    await tx.query("UPDATE purchase_orders SET freight_cents = $2, notes = $3, expected_on = $4 WHERE id = $1", [id, d.freightCents, d.notes, d.expectedOn]);
    await reallocateFreight(tx, id, d.freightCents);
    return { ok: true };
  });
}

/** Owner approval of the purchase. Recorded; nothing is sent to the vendor. */
export async function approvePurchaseOrder(db: Db, userId: string, id: string, input: unknown) {
  const { note } = z.object({ note: z.string().max(2000).default("") }).parse(input ?? {});
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", id, m.orgId, { lock: true });
    if (po.status !== "draft") throw conflict(`${po.number} is already ${po.status}.`);
    const items = await poSummary(tx, id);
    if (!items.length) throw unprocessable("This purchase order has no items.");
    const notApproved = await tx.query("SELECT fp.name FROM purchase_order_items poi JOIN furniture_products fp ON fp.id = poi.product_id WHERE poi.purchase_order_id = $1 AND fp.approval_status <> 'owner_approved'", [id]);
    if (notApproved.length) throw conflict(`Not approved for purchase: ${notApproved.map((r) => r.name).join(", ")}.`);
    const doc = await loadPoDoc(tx, m.orgId, id);
    const snap = await snapshot(tx, m, "purchase_orders", id, "purchase_order", doc, doc);
    const approvalId = await approval(tx, m, { entity: "purchase_orders", entityId: id, kind: "purchase_order_owner_approval", decision: "approved", note, sha: snap.sha });
    await tx.query("UPDATE purchase_orders SET status = 'approved', owner_approval_id = $2 WHERE id = $1", [id, approvalId]);
    await tx.query("UPDATE purchase_order_items SET status = 'approved' WHERE purchase_order_id = $1 AND status = 'draft'", [id]);
    return { ok: true, snapshotSha256: snap.sha };
  });
}

const PO_FLOW: Record<string, string[]> = {
  approved: ["ordered", "cancelled"],
  ordered: ["in_production", "shipped", "cancelled"],
  in_production: ["shipped", "cancelled"],
  shipped: ["received"],
  received: ["installed"],
  installed: [],
  draft: ["cancelled"],
  returned: [],
  cancelled: [],
};

/** Records a status the team observed (e.g. the order was placed by phone). Never contacts the vendor. */
export async function setPurchaseOrderStatus(db: Db, userId: string, id: string, input: unknown) {
  const d = z.object({ status: z.enum(["ordered", "in_production", "shipped", "received", "installed", "cancelled"]), confirmationRef: z.string().max(200).default(""), expectedOn: optDate, reason: z.string().max(1000).default("") }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", id, m.orgId, { lock: true });
    if (!PO_FLOW[po.status]?.includes(d.status)) throw conflict(`${po.number} is ${po.status} and cannot move to ${d.status}.`);
    if (d.status === "cancelled") requireText(d.reason, "Give a reason for cancelling.");
    if (d.status === "received") {
      const [open] = await tx.query("SELECT 1 FROM purchase_order_items WHERE purchase_order_id = $1 AND status <> 'cancelled' AND received_quantity < quantity LIMIT 1", [id]);
      if (open) throw conflict("Some items have not been fully received. Record receipts per item.");
    }
    await setAuditReason(tx, d.reason || d.status);
    await tx.query(
      `UPDATE purchase_orders SET status = $2::ow_po_status, confirmation_ref = CASE WHEN $3::text <> '' THEN $3::text ELSE confirmation_ref END,
         expected_on = COALESCE($4::date, expected_on), ordered_at = CASE WHEN $2::text = 'ordered' THEN now() ELSE ordered_at END WHERE id = $1`,
      [id, d.status, d.confirmationRef, d.expectedOn],
    );
    await tx.query("UPDATE purchase_order_items SET status = $2::ow_po_status WHERE purchase_order_id = $1 AND status NOT IN ('cancelled', 'returned', 'received')", [id, d.status]);
    return { ok: true };
  });
}

/** Partial receipts, backorders and damage notes per item. The PO becomes "received" once everything arrives. */
export async function receiveItems(db: Db, userId: string, id: string, input: unknown) {
  const d = z.object({ items: z.array(z.object({ id: z.string().uuid(), receivedQuantity: z.number().int().min(0), backordered: z.boolean().default(false) })).min(1) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", id, m.orgId, { lock: true });
    if (!["ordered", "in_production", "shipped", "received"].includes(po.status)) throw conflict(`Receipts can be recorded once ${po.number} is ordered.`);
    for (const i of d.items) {
      const [it] = await tx.query("SELECT * FROM purchase_order_items WHERE id = $1 AND purchase_order_id = $2 FOR UPDATE", [i.id, id]);
      if (!it) throw notFound("Item not found");
      if (i.receivedQuantity > it.quantity) throw unprocessable(`Cannot receive more than ordered (${it.quantity}) for ${it.description}.`);
      if (i.receivedQuantity < it.returned_quantity) throw unprocessable("Received quantity cannot be less than the quantity returned.");
      await tx.query("UPDATE purchase_order_items SET received_quantity = $2, backordered = $3, status = CASE WHEN $2 = quantity THEN 'received'::ow_po_status ELSE status END WHERE id = $1", [i.id, i.receivedQuantity, i.backordered && i.receivedQuantity < it.quantity]);
      if (i.backordered) await notify(tx, m.orgId, { kind: "backorder", title: `Backorder on ${po.number}: ${it.description}`, entity: "purchase_orders", entityId: id, urgency: 2, link: `/procurement/po/${id}`, dedupeKey: `backorder:${i.id}` });
    }
    const [open] = await tx.query("SELECT 1 FROM purchase_order_items WHERE purchase_order_id = $1 AND status <> 'cancelled' AND received_quantity < quantity LIMIT 1", [id]);
    if (!open && po.status !== "received") await tx.query("UPDATE purchase_orders SET status = 'received' WHERE id = $1", [id]);
    return { ok: true, fullyReceived: !open };
  });
}

/**
 * Substitution: records a replacement item on the PO (owner only). The client must re-approve the substitute;
 * a price difference to the client needs a change order (flagged, never applied silently).
 */
export async function substituteItem(db: Db, userId: string, poId: string, itemId: string, input: unknown) {
  const d = z.object({ productId: z.string().uuid(), reason: z.string().trim().min(3).max(1000) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", poId, m.orgId, { lock: true });
    if (["cancelled", "returned", "installed"].includes(po.status)) throw conflict(`${po.number} is ${po.status}.`);
    const [it] = await tx.query("SELECT * FROM purchase_order_items WHERE id = $1 AND purchase_order_id = $2 FOR UPDATE", [itemId, poId]);
    if (!it) throw notFound("Item not found");
    if (it.received_quantity > 0) throw conflict("Received items are returned, not substituted.");
    const [p] = await tx.query("SELECT fp.*, c.acquisition_cost_cents FROM furniture_products fp LEFT JOIN furniture_product_costs c ON c.product_id = fp.id WHERE fp.id = $1 AND fp.org_id = $2", [d.productId, m.orgId]);
    if (!p) throw notFound("Substitute not found");
    if (p.approval_status !== "owner_approved") throw conflict("The substitute needs the client's approval and yours before it can be ordered.");
    await setAuditReason(tx, d.reason);
    await tx.query("UPDATE purchase_order_items SET status = 'cancelled' WHERE id = $1", [itemId]);
    const [n] = await tx.query(
      `INSERT INTO purchase_order_items (org_id, purchase_order_id, product_id, room_id, description, quantity, unit_cost_cents, client_price_cents, status, substitution_of)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [m.orgId, poId, p.id, p.room_id ?? it.room_id, `Substitute: ${p.name}`, it.quantity, num(p.acquisition_cost_cents), num(p.client_price_cents), po.status === "draft" ? "draft" : po.status, itemId],
    );
    await reallocateFreight(tx, poId, num(po.freight_cents));
    await audit(tx, m, "purchase_order_items", n!.id, "substitution", { replaces: itemId }, null, d.reason);
    const priceDelta = (num(p.client_price_cents) - num(it.client_price_cents)) * it.quantity;
    return { id: n!.id as string, clientPriceDeltaCents: priceDelta, changeOrderSuggested: priceDelta !== 0 };
  });
}

/** Records a return of received items; optionally credits the client for resold goods. */
export async function returnItem(db: Db, userId: string, poId: string, itemId: string, input: unknown) {
  const d = z.object({ quantity: z.number().int().min(1), reason: z.string().trim().min(3).max(1000), creditClient: z.boolean().default(false), invoiceId: z.string().uuid().nullable().default(null), taxRatePpm: z.number().int().min(0).max(500_000).default(0) }).parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const po = await loadOrg(tx, "purchase_orders", poId, m.orgId, { lock: true });
    const [it] = await tx.query("SELECT poi.*, fp.tax_class FROM purchase_order_items poi LEFT JOIN furniture_products fp ON fp.id = poi.product_id WHERE poi.id = $1 AND poi.purchase_order_id = $2 FOR UPDATE OF poi", [itemId, poId]);
    if (!it) throw notFound("Item not found");
    if (it.returned_quantity + d.quantity > it.received_quantity) throw unprocessable("You can only return items that were received and not already returned.");
    await setAuditReason(tx, d.reason);
    await tx.query("UPDATE purchase_order_items SET returned_quantity = returned_quantity + $2, status = CASE WHEN returned_quantity + $2 = quantity THEN 'returned'::ow_po_status ELSE status END WHERE id = $1", [itemId, d.quantity]);
    let credit: { creditNoteId: string; number: string } | null = null;
    if (d.creditClient && num(it.client_price_cents) > 0) {
      const [p] = await tx.query("SELECT client_id FROM projects WHERE id = $1", [po.project_id]);
      credit = await issueCreditNoteIn(tx, m, {
        clientId: p!.client_id, projectId: po.project_id, invoiceId: d.invoiceId, reason: `Return: ${it.description} × ${d.quantity} (${po.number}). ${d.reason}`,
        amountCents: num(it.client_price_cents) * d.quantity, bucket: "goods", taxClass: it.tax_class ?? "merchandise", taxRatePpm: d.taxRatePpm,
        purchaseOrderItemId: itemId, returnedQuantity: d.quantity, applyToInvoice: !!d.invoiceId,
      });
    }
    return { ok: true, credit };
  });
}

/* ───────── Supplier bills and contractor invoices ───────── */

const billSchema = z
  .object({
    vendorId: z.string().uuid().nullable().default(null),
    teamMemberId: z.string().uuid().nullable().default(null),
    purchaseOrderId: z.string().uuid().nullable().default(null),
    projectId: z.string().uuid().nullable().default(null),
    billNumber: z.string().trim().min(1).max(100),
    billDate: optDate,
    dueOn: optDate,
    amountCents: z.number().int().min(-10_000_000_000).max(10_000_000_000),
    category: z.enum(["merchandise", "fabrication", "freight", "installation", "contract_labor", "consultant", "software", "other"]).default("merchandise"),
    notes: z.string().max(4000).default(""),
    attachmentId: z.string().uuid().nullable().default(null),
  })
  .refine((b) => !!b.vendorId !== !!b.teamMemberId, "Choose a vendor or a contractor.");

export async function listBills(db: Db, userId: string, f: { projectId?: string | null; contractor?: boolean | null }) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rows = await tx.query(
      `SELECT b.*, v.name AS vendor_name, tm.name AS member_name, po.number AS po_number, p.name AS project_name FROM supplier_bills b
       LEFT JOIN vendors v ON v.id = b.vendor_id LEFT JOIN team_members tm ON tm.id = b.team_member_id LEFT JOIN purchase_orders po ON po.id = b.purchase_order_id
       LEFT JOIN projects p ON p.id = b.project_id
       WHERE b.org_id = $1 AND ($2::uuid IS NULL OR b.project_id = $2) AND ($3::boolean IS NULL OR b.is_contractor_invoice = $3) ORDER BY b.created_at DESC`,
      [m.orgId, f.projectId ?? null, f.contractor ?? null],
    );
    return rows.map((r) => ({ ...r, amount_cents: num(r.amount_cents) }));
  });
}

export async function createBill(db: Db, userId: string, input: unknown) {
  const b = billSchema.parse(input);
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    if (b.vendorId) await loadOrg(tx, "vendors", b.vendorId, m.orgId);
    if (b.teamMemberId) {
      const tm = await loadOrg(tx, "team_members", b.teamMemberId, m.orgId);
      if (tm.kind === "employee") throw unprocessable("Employees are paid through payroll, not contractor invoices.");
    }
    let projectId = b.projectId;
    if (b.purchaseOrderId) {
      const po = await loadOrg(tx, "purchase_orders", b.purchaseOrderId, m.orgId);
      if (b.vendorId && po.vendor_id !== b.vendorId) throw unprocessable("That purchase order is with a different vendor.");
      projectId = projectId ?? po.project_id;
    }
    if (projectId) await loadOrg(tx, "projects", projectId, m.orgId);
    if (b.attachmentId) await loadOrg(tx, "attachments", b.attachmentId, m.orgId);
    try {
      const [row] = await tx.query(
        `INSERT INTO supplier_bills (org_id, vendor_id, team_member_id, purchase_order_id, project_id, bill_number, bill_date, due_on, amount_cents, is_contractor_invoice, category, notes, attachment_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [m.orgId, b.vendorId, b.teamMemberId, b.purchaseOrderId, projectId, b.billNumber, b.billDate ?? today(), b.dueOn, b.amountCents, !!b.teamMemberId, b.category, b.notes, b.attachmentId],
      );
      return { id: row!.id as string };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw conflict("A bill with this number from this party is already recorded.");
      throw e;
    }
  });
}

/**
 * Approve a bill for payment (owner), then record that it was paid (finance). Payment itself happens
 * outside the system; this never moves money.
 */
export async function setBillStatus(db: Db, userId: string, id: string, input: unknown) {
  const d = z.object({ status: z.enum(["approved", "paid", "void"]), paidOn: optDate, note: z.string().max(1000).default("") }).parse(input);
  return db.system(async (tx) => {
    const m = d.status === "approved" ? await requireOwner(tx, userId) : await requireFinance(tx, userId);
    const b = await loadOrg(tx, "supplier_bills", id, m.orgId, { lock: true });
    const allowed: Record<string, string[]> = { open: ["approved", "void"], approved: ["paid", "void"], paid: [], void: [] };
    if (!allowed[b.status]?.includes(d.status)) throw conflict(`This bill is ${b.status} and cannot become ${d.status}.`);
    if (d.status === "void") requireText(d.note, "Give a reason for voiding the bill.");
    await audit(tx, m, "supplier_bills", id, `bill_${d.status}`, { status: d.status, paidOn: d.paidOn }, { status: b.status }, d.note);
    await tx.query("UPDATE supplier_bills SET status = $2, paid_on = CASE WHEN $2 = 'paid' THEN COALESCE($3, current_date) ELSE paid_on END WHERE id = $1", [id, d.status, d.paidOn]);
    return { ok: true };
  });
}
