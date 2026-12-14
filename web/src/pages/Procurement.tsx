import { useMemo, useState } from "react";
import { FAB_HOUR_KINDS, FAB_KINDS, FAB_LABEL, computeFabrication } from "@domain/fabrication";
import { formatHours } from "@domain/money";
import { api } from "../api";
import type { Session } from "../App";
import { Field, PdfButtons, ProjectSelect, Section, Table, Tabs, Upload, centsOf, chOf, day, money, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, Modal, PageHeader, STATUS_TONE, go, toast, useLoad, useQuery } from "../ui";

const label = (s: string) => s.replace(/_/g, " ");
const dollars = (c: number | null | undefined) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));
const pct = (ppm: number | null | undefined) => (ppm === null || ppm === undefined ? "" : String(ppm / 10_000));
const ppmOf = (s: string) => (s.trim() ? Math.round(Number(s) * 10_000) : null);
const APPROVAL_TONE: Record<string, "neutral" | "good" | "warn" | "bad" | "info"> = { proposed: "neutral", client_approved: "info", client_rejected: "bad", owner_approved: "good" };

export function ProcurementPage({ session, sub }: { session: Session; sub: string[] }) {
  const q = useQuery();
  const fin = session.membership!.canSeeCosts;
  if (sub[0] === "po" && sub[1]) return <PoDetail id={sub[1]} session={session} />;
  const tab = q.get("tab") ?? "selections";
  return (
    <>
      <PageHeader eyebrow="Furniture" title="Furniture & Procurement" />
      <Tabs
        base="procurement"
        active={tab}
        tabs={[
          { key: "selections", label: "Project selections" },
          { key: "library", label: "Library" },
          { key: "pos", label: "Purchase orders", hidden: !fin },
          { key: "fabrication", label: "Custom fabrication", hidden: !fin },
          { key: "vendors", label: "Vendors" },
          { key: "bills", label: "Supplier bills", hidden: !fin },
        ]}
      />
      {tab === "selections" && <Selections session={session} initialProject={q.get("project") ?? ""} />}
      {tab === "library" && <Library session={session} />}
      {tab === "pos" && fin && <PurchaseOrders />}
      {tab === "fabrication" && fin && <Fabrication />}
      {tab === "vendors" && <Vendors session={session} />}
      {tab === "bills" && fin && <Bills />}
    </>
  );
}

/* ───────── Products ───────── */

function useVendors() {
  return useLoad<any[]>(() => api("/api/vendors"), []);
}

function productBody(p: any) {
  return {
    projectId: p.project_id ?? null, roomId: p.room_id ?? null, vendorId: p.vendor_id ?? null, name: p.name ?? "", category: p.category ?? "", imageUrl: p.image_url ?? null,
    productUrl: p.product_url ?? null, sku: p.sku ?? "", quantity: p.quantity ?? 1, dimensions: p.dimensions ?? "", material: p.material ?? "", finish: p.finish ?? "",
    commercialNotes: p.commercial_notes ?? "", notes: p.notes ?? "", retailPriceCents: p.retail_price_cents ?? null, clientPriceCents: p.client_price_cents ?? null,
    shippingCents: p.shipping_cents ?? 0, receivingCents: p.receiving_cents ?? 0, storageCents: p.storage_cents ?? 0, installationCents: p.installation_cents ?? 0,
    warranty: p.warranty ?? "", leadTimeWeeks: p.lead_time_weeks ?? null, taxClass: p.tax_class ?? "merchandise", purchasingModel: p.purchasing_model ?? "studio_resale",
    specs: p.specs ?? [],
  };
}

function ProductModal({ product, projectId, fin, onClose, onSaved }: { product: any; projectId: string | null; fin: boolean; onClose: () => void; onSaved: () => void }) {
  const vendors = useVendors();
  const [f, setF] = useState(() => {
    const b = productBody({ project_id: projectId, ...product });
    return {
      ...b, quantity: String(b.quantity), leadTimeWeeks: b.leadTimeWeeks === null ? "" : String(b.leadTimeWeeks), clientPrice: dollars(b.clientPriceCents), retail: dollars(b.retailPriceCents),
      shipping: dollars(b.shippingCents), installation: dollars(b.installationCents), acq: dollars(product.costs?.acquisitionCostCents), trade: dollars(product.costs?.tradePriceCents),
      markup: pct(product.costs?.markupPpm), costNotes: product.costs?.costNotes ?? "",
    };
  });
  const { busy, run } = useAction();
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const resets = product.id && ["client_approved", "owner_approved"].includes(product.approval_status);
  return (
    <Modal title={product.id ? "Edit selection" : projectId ? "Add selection" : "Add library item"} onClose={onClose} wide>
      <form
        className="grid grid-cols-2 gap-3 md:grid-cols-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = {
            ...productBody({}), ...Object.fromEntries(Object.entries(productBody({ project_id: projectId, ...product })).map(([k, v]) => [k, v])),
            vendorId: f.vendorId || null, name: f.name, category: f.category, sku: f.sku, quantity: Number(f.quantity) || 0, dimensions: f.dimensions, material: f.material, finish: f.finish,
            leadTimeWeeks: f.leadTimeWeeks ? Number(f.leadTimeWeeks) : null, warranty: f.warranty, notes: f.notes, purchasingModel: f.purchasingModel, taxClass: f.taxClass,
            productUrl: f.productUrl || null, imageUrl: f.imageUrl || null,
            clientPriceCents: centsOf(f.clientPrice), retailPriceCents: centsOf(f.retail), shippingCents: centsOf(f.shipping) ?? 0, installationCents: centsOf(f.installation) ?? 0,
            ...(fin ? { costs: { acquisitionCostCents: centsOf(f.acq), tradePriceCents: centsOf(f.trade), markupPpm: ppmOf(f.markup), costNotes: f.costNotes } } : {}),
          };
          if (await run(() => (product.id ? api(`/api/furniture/${product.id}`, { method: "PUT", body }) : api("/api/furniture", { body })))) {
            toast("Saved");
            onSaved();
          }
        }}
      >
        {resets && <p className="col-span-full rounded bg-[#f3e6c8] px-3 py-2 text-xs text-amber">Changing name, quantity, dimensions, material, finish, price, vendor or SKU resets the client's approval.</p>}
        <div className="col-span-2"><Field label="Name"><input className="field" required value={f.name} onChange={set("name")} /></Field></div>
        <Field label="Category"><input className="field" value={f.category} onChange={set("category")} placeholder="Seating" /></Field>
        <Field label="Vendor">
          <select className="field" value={f.vendorId ?? ""} onChange={set("vendorId")}>
            <option value="">—</option>
            {(vendors.data ?? []).filter((v) => !v.archived).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
        <Field label="SKU"><input className="field" value={f.sku} onChange={set("sku")} /></Field>
        <Field label="Quantity"><input className="field num" inputMode="numeric" value={f.quantity} onChange={set("quantity")} /></Field>
        <Field label="Lead time (weeks)"><input className="field num" inputMode="numeric" value={f.leadTimeWeeks} onChange={set("leadTimeWeeks")} /></Field>
        <Field label="Purchasing">
          <select className="field" value={f.purchasingModel} onChange={set("purchasingModel")}>
            <option value="studio_resale">Studio resale</option><option value="studio_disclosed">Studio, disclosed fee</option><option value="client_direct">Client buys direct</option>
          </select>
        </Field>
        <Field label="Dimensions"><input className="field" value={f.dimensions} onChange={set("dimensions")} /></Field>
        <Field label="Material"><input className="field" value={f.material} onChange={set("material")} /></Field>
        <Field label="Finish"><input className="field" value={f.finish} onChange={set("finish")} /></Field>
        <Field label="Warranty"><input className="field" value={f.warranty} onChange={set("warranty")} /></Field>
        <Field label="Client unit price"><input className="field num" inputMode="decimal" value={f.clientPrice} onChange={set("clientPrice")} /></Field>
        <Field label="Retail price"><input className="field num" inputMode="decimal" value={f.retail} onChange={set("retail")} /></Field>
        <Field label="Delivery / freight"><input className="field num" inputMode="decimal" value={f.shipping} onChange={set("shipping")} /></Field>
        <Field label="Installation"><input className="field num" inputMode="decimal" value={f.installation} onChange={set("installation")} /></Field>
        <div className="col-span-2"><Field label="Product link"><input className="field" type="url" value={f.productUrl ?? ""} onChange={set("productUrl")} /></Field></div>
        <div className="col-span-2"><Field label="Image link"><input className="field" type="url" value={f.imageUrl ?? ""} onChange={set("imageUrl")} /></Field></div>
        <div className="col-span-full"><Field label="Notes (internal)"><textarea className="field" rows={2} value={f.notes} onChange={set("notes")} /></Field></div>
        {fin && (
          <fieldset className="col-span-full grid grid-cols-2 gap-3 rounded-md border border-sage-light p-3 md:grid-cols-4">
            <legend className="px-1 text-xs font-semibold text-alert">Internal costs (never shown to clients)</legend>
            <Field label="Trade price"><input className="field num" value={f.trade} onChange={set("trade")} /></Field>
            <Field label="Acquisition cost"><input className="field num" value={f.acq} onChange={set("acq")} /></Field>
            <Field label="Markup %"><input className="field num" value={f.markup} onChange={set("markup")} /></Field>
            <Field label="Cost notes"><input className="field" value={f.costNotes} onChange={set("costNotes")} /></Field>
            {product.costs?.suggestedClientPriceCents != null && <p className="col-span-full text-xs text-ink-2">Suggested client price from cost and markup: {money(product.costs.suggestedClientPriceCents)}. The client price above is what the client sees.</p>}
          </fieldset>
        )}
        <div className="col-span-full flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.name.trim()}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

function Selections({ session, initialProject }: { session: Session; initialProject: string }) {
  const [projectId, setProjectId] = useState(initialProject);
  return (
    <>
      <Section title="Project" note="Selections are proposed to the client, approved by the client, then approved by the owner for purchase.">
        <div className="max-w-md"><ProjectSelect value={projectId} onChange={setProjectId} /></div>
      </Section>
      {projectId && <ProjectSelections projectId={projectId} session={session} key={projectId} />}
    </>
  );
}

function ProjectSelections({ projectId, session }: { projectId: string; session: Session }) {
  const m = session.membership!;
  const list = useLoad<any[]>(() => api(`/api/furniture?projectId=${projectId}`), [projectId]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [edit, setEdit] = useState<any | null>(null);
  const [decide, setDecide] = useState<null | "approved" | "rejected">(null);
  const [po, setPo] = useState(false);
  const { busy, run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const rows = list.data;
  const chosen = rows.filter((r) => sel.has(r.id));
  const reload = () => (setSel(new Set()), list.reload());
  const ownerApprove = async () => {
    if ((await run(() => api("/api/furniture/owner-approval", { body: { productIds: [...sel] } }))) !== undefined) (toast("Approved for purchase. No order has been placed."), reload());
  };
  return (
    <Section
      title="Selections"
      actions={
        <>
          <PdfButtons path={`/api/projects/${projectId}/furniture-approval/pdf${sel.size ? `?ids=${[...sel].join(",")}` : ""}`} label="Approval sheet" />
          <button className="btn" onClick={() => setEdit({})}>Add selection</button>
          {m.canManageDesign && <button className="btn" disabled={!sel.size} onClick={() => setDecide("approved")}>Record client decision</button>}
          {m.isOwner && <button className="btn" disabled={busy || !chosen.length || chosen.some((c) => c.approval_status !== "client_approved")} onClick={ownerApprove}>Owner approve purchase</button>}
          {m.canSeeCosts && <button className="btn-primary" disabled={!chosen.length || chosen.some((c) => c.approval_status !== "owner_approved")} onClick={() => setPo(true)}>Create PO</button>}
        </>
      }
    >
      <Table
        rows={rows}
        rowKey={(r) => r.id}
        empty="No selections yet. Add one, or copy an item from the library."
        cols={[
          { h: "", c: (r) => <input type="checkbox" aria-label={`Select ${r.name}`} checked={sel.has(r.id)} onChange={(e) => { const n = new Set(sel); e.target.checked ? n.add(r.id) : n.delete(r.id); setSel(n); }} /> },
          { h: "Item", c: (r) => <button className="text-left font-medium hover:underline" onClick={() => setEdit(r)}>{r.name}<span className="block text-xs font-normal text-ink-2">{[r.room_name, r.vendor_name, r.sku].filter(Boolean).join(" · ")}</span></button> },
          { h: "Qty", num: true, c: (r) => r.quantity },
          { h: "Client unit", num: true, c: (r) => (r.client_price_cents === null ? "—" : money(r.client_price_cents)) },
          ...(m.canSeeCosts ? [{ h: "Unit margin", num: true, c: (r: any) => (r.costs?.unitMarginCents == null ? "—" : money(r.costs.unitMarginCents)) }] : []),
          { h: "Lead", c: (r) => (r.lead_time_weeks ? `${r.lead_time_weeks} wk` : "—") },
          { h: "Approval", c: (r) => <Badge tone={APPROVAL_TONE[r.approval_status]}>{label(r.approval_status)}</Badge> },
        ]}
      />
      {edit && <ProductModal product={edit} projectId={projectId} fin={m.canSeeCosts} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), reload())} />}
      {decide && <ClientDecisionModal ids={[...sel]} onClose={() => setDecide(null)} onSaved={() => (setDecide(null), reload())} />}
      {po && <CreatePoModal projectId={projectId} products={chosen} onClose={() => setPo(false)} />}
    </Section>
  );
}

function ClientDecisionModal({ ids, onClose, onSaved }: { ids: string[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ decision: "approved", name: "", email: "", note: "" });
  const { busy, run } = useAction();
  return (
    <Modal title={`Record client decision (${ids.length})`} onClose={onClose}>
      <p className="mb-3 text-xs text-ink-2">Record what the client confirmed in writing or on a signed approval sheet. The approved details are fingerprinted so later edits are detectable.</p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Decision"><select className="field" value={f.decision} onChange={(e) => setF({ ...f, decision: e.target.value })}><option value="approved">Approved</option><option value="rejected">Rejected</option></select></Field>
        <Field label="Client name"><input className="field" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Client email"><input className="field" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        <Field label="Note"><input className="field" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.name.trim()} onClick={async () => (await run(() => api("/api/furniture/client-decision", { body: { productIds: ids, ...f } }))) && (toast("Recorded"), onSaved())}>Record</button>
        </div>
      </div>
    </Modal>
  );
}

function CreatePoModal({ projectId, products, onClose }: { projectId: string; products: any[]; onClose: () => void }) {
  const byVendor = new Map<string, any[]>();
  for (const p of products) byVendor.set(p.vendor_id ?? "", [...(byVendor.get(p.vendor_id ?? "") ?? []), p]);
  const { busy, run } = useAction();
  return (
    <Modal title="Create draft purchase orders" onClose={onClose}>
      <p className="mb-3 text-sm text-ink-2">One draft per vendor. Drafts do not order anything: the owner approves each PO, then you mark it ordered after placing it with the vendor.</p>
      {byVendor.has("") && <p className="mb-3 text-xs text-alert">Items without a vendor are skipped. Assign a vendor first.</p>}
      <ul className="mb-4 space-y-1 text-sm">
        {[...byVendor.entries()].filter(([v]) => v).map(([v, ps]) => <li key={v}>{ps[0].vendor_name}: {ps.length} item(s)</li>)}
      </ul>
      <div className="flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button
          className="btn-primary"
          disabled={busy || ![...byVendor.keys()].some(Boolean)}
          onClick={async () => {
            let last = "";
            for (const [vendorId, ps] of byVendor) {
              if (!vendorId) continue;
              const r = await run(() => api<{ id: string }>("/api/purchase-orders", { body: { projectId, vendorId, productIds: ps.map((p) => p.id) } }));
              if (!r) return;
              last = r.id;
            }
            toast("Draft purchase order(s) created");
            go(`procurement/po/${last}`);
          }}
        >
          Create drafts
        </button>
      </div>
    </Modal>
  );
}

function Library({ session }: { session: Session }) {
  const fin = session.membership!.canSeeCosts;
  const list = useLoad<any[]>(() => api("/api/furniture?library=1"), []);
  const [edit, setEdit] = useState<any | null>(null);
  const [copy, setCopy] = useState<any | null>(null);
  const [search, setSearch] = useState("");
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const rows = list.data.filter((r) => !search || `${r.name} ${r.category} ${r.vendor_name} ${r.sku}`.toLowerCase().includes(search.toLowerCase()));
  return (
    <Section title="Product library" note="Reusable items. Copy one into a project to propose it." actions={<><input className="field-sm" placeholder="Filter…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Filter library" /><button className="btn-primary" onClick={() => setEdit({})}>Add item</button></>}>
      <Table
        rows={rows}
        rowKey={(r) => r.id}
        empty="The library is empty."
        cols={[
          { h: "Item", c: (r) => <button className="text-left font-medium hover:underline" onClick={() => setEdit(r)}>{r.name}<span className="block text-xs font-normal text-ink-2">{[r.category, r.vendor_name, r.sku].filter(Boolean).join(" · ")}</span></button> },
          { h: "Client unit", num: true, c: (r) => (r.client_price_cents === null ? "—" : money(r.client_price_cents)) },
          ...(fin ? [{ h: "Cost", num: true, c: (r: any) => (r.costs?.acquisitionCostCents == null ? "—" : money(r.costs.acquisitionCostCents)) }] : []),
          { h: "Lead", c: (r) => (r.lead_time_weeks ? `${r.lead_time_weeks} wk` : "—") },
          { h: "", c: (r) => <button className="btn-ghost" onClick={() => setCopy(r)}>Add to project…</button> },
        ]}
      />
      {edit && <ProductModal product={edit} projectId={null} fin={fin} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), list.reload())} />}
      {copy && <CopyModal product={copy} onClose={() => setCopy(null)} />}
    </Section>
  );
}

function CopyModal({ product, onClose }: { product: any; onClose: () => void }) {
  const [projectId, setProjectId] = useState("");
  const [qty, setQty] = useState(String(product.quantity || 1));
  const { busy, run } = useAction();
  return (
    <Modal title={`Add "${product.name}" to a project`} onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <div className="col-span-2"><ProjectSelect value={projectId} onChange={setProjectId} /></div>
        <Field label="Quantity"><input className="field num" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !projectId || !(Number(qty) >= 1)} onClick={async () => (await run(() => api(`/api/furniture/${product.id}/copy`, { body: { projectId, quantity: Number(qty) } }))) && (toast("Added as a proposed selection"), onClose())}>Add</button>
        </div>
      </div>
    </Modal>
  );
}

/* ───────── Purchase orders ───────── */

function PurchaseOrders() {
  const list = useLoad<any[]>(() => api("/api/purchase-orders"), []);
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  return (
    <Section title="Purchase orders" note="Create POs from owner-approved selections under Project selections.">
      <Table
        rows={list.data}
        rowKey={(r) => r.id}
        empty="No purchase orders yet."
        cols={[
          { h: "PO", c: (r) => <a className="font-medium hover:underline" href={`#/procurement/po/${r.id}`}>{r.number}</a> },
          { h: "Vendor", c: (r) => r.vendor_name },
          { h: "Project", c: (r) => r.project_name },
          { h: "Expected", c: (r) => day(r.expected_on) },
          { h: "Received", num: true, c: (r) => `${r.received_units}/${r.units}${r.has_backorder ? " · backorder" : ""}` },
          { h: "Landed cost", num: true, c: (r) => money(r.total_cost_cents) },
          { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{label(r.status)}</Badge> },
        ]}
      />
    </Section>
  );
}

const NEXT_STATUS: Record<string, string[]> = { approved: ["ordered", "cancelled"], ordered: ["in_production", "shipped", "cancelled"], in_production: ["shipped"], shipped: ["received"], received: ["installed"] };

function PoDetail({ id, session }: { id: string; session: Session }) {
  const po = useLoad<any>(() => api(`/api/purchase-orders/${id}`), [id]);
  const [recv, setRecv] = useState<Record<string, string>>({});
  const [freight, setFreight] = useState<string | null>(null);
  const { busy, run } = useAction();
  if (po.error) return <ErrorBanner error={po.error} retry={po.reload} />;
  if (!po.data) return <Loading />;
  const p = po.data;
  const act = async (fn: () => Promise<unknown>, msg: string) => ((await run(fn)) !== undefined ? (toast(msg), po.reload(), true) : false);
  const draft = p.status === "draft";
  const canReceive = ["ordered", "in_production", "shipped"].includes(p.status);
  return (
    <>
      <PageHeader eyebrow={`${p.context?.vendor_name} · ${p.context?.project_name}`} title={p.number}>
        <Badge tone={STATUS_TONE[p.status] ?? "neutral"}>{label(p.status)}</Badge>
        <PdfButtons path={`/api/purchase-orders/${id}/pdf`} label="PO PDF" />
        {draft && session.membership!.isOwner && (
          <button className="btn-primary" disabled={busy} onClick={() => confirm("Approve this purchase order? This authorizes the purchase; it does not place the order or pay the vendor.") && act(() => api(`/api/purchase-orders/${id}/approve`, { body: {} }), "Approved")}>Owner approve</button>
        )}
        {(NEXT_STATUS[p.status] ?? []).map((s) => (
          <button
            key={s}
            className="btn"
            disabled={busy}
            onClick={() => {
              const confirmationRef = s === "ordered" ? prompt("Vendor confirmation / order reference (optional)") ?? "" : "";
              const reason = s === "cancelled" ? prompt("Reason for cancelling?") ?? "" : "";
              if (s === "cancelled" && !reason.trim()) return;
              act(() => api(`/api/purchase-orders/${id}/status`, { body: { status: s, confirmationRef, reason } }), `Marked ${label(s)}`);
            }}
          >
            Mark {label(s)}
          </button>
        ))}
      </PageHeader>
      {p.ownerApproval && <p className="mb-4 text-xs text-ink-2">Approved by {p.ownerApproval.actor_name} on {day(p.ownerApproval.created_at)}.</p>}
      <Section
        title="Items"
        note="Vendor costs only. Freight is allocated across items by extended cost to give landed cost."
        actions={
          <>
            {draft && (
              <>
                <input className="field-sm w-28 num" placeholder={dollars(p.freight_cents)} value={freight ?? ""} onChange={(e) => setFreight(e.target.value)} aria-label="Freight" />
                <button className="btn" disabled={busy || freight === null} onClick={() => act(() => api(`/api/purchase-orders/${id}`, { method: "PUT", body: { freightCents: centsOf(freight ?? "") ?? 0, notes: p.notes ?? "", expectedOn: p.expected_on ? day(p.expected_on) : null } }), "Freight updated").then(() => setFreight(null))}>Set freight</button>
              </>
            )}
            {canReceive && (
              <button
                className="btn-primary"
                disabled={busy || !Object.keys(recv).length}
                onClick={() => act(() => api(`/api/purchase-orders/${id}/receive`, { body: { items: Object.entries(recv).map(([itemId, q]) => ({ id: itemId, receivedQuantity: Number(q) || 0 })) } }), "Receipt recorded").then((ok) => ok && setRecv({}))}
              >
                Record receipt
              </button>
            )}
          </>
        }
      >
        <Table
          rows={p.items}
          rowKey={(i: any) => i.id}
          empty="No items."
          cols={[
            { h: "Item", c: (i: any) => <>{i.product_name ?? i.description}<span className="block text-xs text-ink-2">{i.room_name}</span></> },
            { h: "Qty", num: true, c: (i: any) => i.quantity },
            { h: "Unit cost", num: true, c: (i: any) => money(i.unit_cost_cents) },
            { h: "Freight", num: true, c: (i: any) => money(i.allocated_freight_cents) },
            { h: "Landed", num: true, c: (i: any) => money(i.landed_cost_cents) },
            {
              h: "Received",
              num: true,
              c: (i: any) =>
                canReceive ? (
                  <input className="field-sm w-16 num" aria-label={`Received quantity for ${i.product_name}`} placeholder={String(i.received_quantity ?? 0)} value={recv[i.id] ?? ""} onChange={(e) => setRecv({ ...recv, [i.id]: e.target.value })} />
                ) : (
                  `${i.received_quantity ?? 0}${i.backordered ? " (backorder)" : ""}`
                ),
            },
            { h: "Status", c: (i: any) => label(i.status) },
            {
              h: "",
              c: (i: any) =>
                ["received", "installed"].includes(p.status) && (i.received_quantity ?? 0) > 0 ? (
                  <button
                    className="btn-ghost"
                    onClick={() => {
                      const q = Number(prompt("Quantity returned?", "1"));
                      const reason = prompt("Reason for return?") ?? "";
                      if (q >= 1 && reason.trim().length >= 3) act(() => api(`/api/purchase-orders/${id}/items/${i.id}/return`, { body: { quantity: q, reason } }), "Return recorded");
                    }}
                  >
                    Return
                  </button>
                ) : null,
            },
          ]}
        />
      </Section>
    </>
  );
}

/* ───────── Custom fabrication ───────── */

type Comp = { id: string; kind: string; label: string; quantity: number; unitCostCents: number; hoursCh?: number; rateCents?: number };

function Fabrication() {
  const list = useLoad<any[]>(() => api("/api/fabrication"), []);
  const [edit, setEdit] = useState<any | null>(null);
  const { run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const status = async (r: any, s: string) => {
    const body: Record<string, unknown> = { status: s };
    if (s === "client_approved") {
      body.name = prompt("Name of the client approving?") ?? "";
      if (!String(body.name).trim()) return;
    }
    if ((await run(() => api(`/api/fabrication/${r.id}/status`, { body }))) !== undefined) (toast(`Marked ${label(s)}`), list.reload());
  };
  const NEXT: Record<string, string[]> = { draft: ["proposed"], proposed: ["client_approved", "draft"], client_approved: ["committed"], committed: ["complete"] };
  return (
    <Section title="Custom fabrication estimates" note="The client sees the design fee and fabricated price only, never the cost build-up." actions={<button className="btn-primary" onClick={() => setEdit({})}>New estimate</button>}>
      <Table
        rows={list.data}
        rowKey={(r) => r.id}
        empty="No fabrication estimates."
        cols={[
          { h: "Piece", c: (r) => <button className="text-left font-medium hover:underline" disabled={r.status !== "draft"} onClick={() => setEdit(r)}>{r.name}<span className="block text-xs font-normal text-ink-2">{r.project_name}{r.vendor_name ? ` · ${r.vendor_name}` : ""}</span></button> },
          { h: "Design fee", num: true, c: (r) => money(r.design_fee_cents) },
          { h: "Fabricated price", num: true, c: (r) => money(r.client_price_cents) },
          { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{label(r.status)}</Badge> },
          { h: "", c: (r) => <span className="flex flex-wrap gap-1"><PdfButtons path={`/api/fabrication/${r.id}/pdf`} label="Proposal" />{(NEXT[r.status] ?? []).map((s) => <button key={s} className="btn-ghost" onClick={() => status(r, s)}>{label(s)}</button>)}</span> },
        ]}
      />
      {edit && <FabModal row={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), list.reload())} />}
    </Section>
  );
}

function FabModal({ row, onClose, onSaved }: { row: any; onClose: () => void; onSaved: () => void }) {
  const vendors = useVendors();
  const [f, setF] = useState({
    projectId: row.project_id ?? "", vendorId: row.vendor_id ?? "", name: row.name ?? "", notes: row.notes ?? "", contractType: row.contract_type ?? "fixed_price",
    quoteIncludesLaborAndMaterials: row.quote_includes_labor_and_materials ?? false, waste: pct(row.waste_ppm ?? 100_000), warranty: pct(row.warranty_ppm ?? 30_000),
    contingency: pct(row.contingency_ppm ?? 100_000), markup: pct(row.markup_ppm ?? 300_000),
  });
  const [comps, setComps] = useState<Comp[]>(row.components ?? []);
  const { busy, run } = useAction();
  const inputs = { components: comps as any, wastePpm: ppmOf(f.waste) ?? 0, warrantyPpm: ppmOf(f.warranty) ?? 0, contingencyPpm: ppmOf(f.contingency) ?? 0, markupPpm: ppmOf(f.markup) ?? 0, quoteIncludesLaborAndMaterials: f.quoteIncludesLaborAndMaterials, contractType: f.contractType as "fixed_price" };
  const result = useMemo(() => {
    try {
      return computeFabrication(inputs);
    } catch {
      return null;
    }
  }, [JSON.stringify(inputs)]);
  const upd = (i: number, patch: Partial<Comp>) => setComps(comps.map((c, k) => (k === i ? { ...c, ...patch } : c)));
  const isHours = (k: string) => (FAB_HOUR_KINDS as readonly string[]).includes(k);
  return (
    <Modal title={row.id ? "Edit fabrication estimate" : "New fabrication estimate"} onClose={onClose} wide>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="col-span-2"><ProjectSelect value={f.projectId} onChange={(v) => setF({ ...f, projectId: v })} /></div>
        <Field label="Piece name"><input className="field" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Fabricator">
          <select className="field" value={f.vendorId} onChange={(e) => setF({ ...f, vendorId: e.target.value })}>
            <option value="">—</option>
            {(vendors.data ?? []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
        <Field label="Waste %"><input className="field num" value={f.waste} onChange={(e) => setF({ ...f, waste: e.target.value })} /></Field>
        <Field label="Warranty %"><input className="field num" value={f.warranty} onChange={(e) => setF({ ...f, warranty: e.target.value })} /></Field>
        <Field label="Contingency %"><input className="field num" value={f.contingency} onChange={(e) => setF({ ...f, contingency: e.target.value })} /></Field>
        <Field label="Markup %"><input className="field num" value={f.markup} onChange={(e) => setF({ ...f, markup: e.target.value })} /></Field>
        <Field label="Contract"><select className="field" value={f.contractType} onChange={(e) => setF({ ...f, contractType: e.target.value })}><option value="fixed_price">Fixed price</option><option value="time_and_materials">Time & materials</option></select></Field>
        <label className="col-span-3 flex items-center gap-1.5 self-end pb-2 text-sm"><input type="checkbox" checked={f.quoteIncludesLaborAndMaterials} onChange={(e) => setF({ ...f, quoteIncludesLaborAndMaterials: e.target.checked })} /> Subcontractor quote already includes labor and materials</label>
      </div>
      <h3 className="label mt-4">Components</h3>
      <div className="space-y-1.5">
        {comps.map((c, i) => (
          <div key={c.id} className="grid grid-cols-[150px_1fr_90px_110px_auto] items-center gap-2">
            <select className="field-sm" value={c.kind} onChange={(e) => upd(i, { kind: e.target.value })} aria-label="Component kind">
              {FAB_KINDS.map((k) => <option key={k} value={k}>{FAB_LABEL[k]}</option>)}
            </select>
            <input className="field-sm" value={c.label} onChange={(e) => upd(i, { label: e.target.value })} aria-label="Component label" placeholder="Description" />
            {isHours(c.kind) ? (
              <>
                <input className="field-sm num" aria-label="Hours" placeholder="hours" defaultValue={c.hoursCh ? formatHours(c.hoursCh) : ""} onBlur={(e) => upd(i, { hoursCh: chOf(e.target.value) ?? 0 })} />
                <input className="field-sm num" aria-label="Client rate" placeholder="rate $" defaultValue={dollars(c.rateCents)} onBlur={(e) => upd(i, { rateCents: centsOf(e.target.value) ?? 0 })} />
              </>
            ) : (
              <>
                <input className="field-sm num" aria-label="Quantity" placeholder="qty" defaultValue={String(c.quantity)} onBlur={(e) => upd(i, { quantity: Number(e.target.value) || 0 })} />
                <input className="field-sm num" aria-label="Unit cost" placeholder="unit $" defaultValue={dollars(c.unitCostCents)} onBlur={(e) => upd(i, { unitCostCents: centsOf(e.target.value) ?? 0 })} />
              </>
            )}
            <button className="btn-ghost" onClick={() => setComps(comps.filter((_, k) => k !== i))} aria-label="Remove component">✕</button>
          </div>
        ))}
        <button className="btn-ghost" onClick={() => setComps([...comps, { id: crypto.randomUUID().slice(0, 12), kind: "materials", label: "", quantity: 1, unitCostCents: 0 }])}>+ Add component</button>
      </div>
      {result && (
        <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-1 rounded-md bg-sage-light/50 p-3 text-sm md:grid-cols-4">
          {[["Design fee", result.designFeeCents], ["Direct cost", result.directCostCents], ["Warranty", result.warrantyCents], ["Contingency", result.contingencyCents], ["Markup", result.markupCents], ["Fabricated price", result.clientPriceCents]].map(([k, v]) => (
            <div key={k as string} className="flex justify-between"><span className="text-ink-2">{k}</span><span className="num">{money(v)}</span></div>
          ))}
          {result.warnings.map((w) => <p key={w} className="col-span-full text-xs text-amber">{w}</p>)}
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button
          className="btn-primary"
          disabled={busy || !f.projectId || !f.name.trim()}
          onClick={async () => {
            const body = { ...inputs, projectId: f.projectId, vendorId: f.vendorId || null, name: f.name, notes: f.notes };
            if (await run(() => (row.id ? api(`/api/fabrication/${row.id}`, { method: "PUT", body }) : api("/api/fabrication", { body })))) (toast("Saved"), onSaved());
          }}
        >
          Save
        </button>
      </div>
    </Modal>
  );
}

/* ───────── Vendors and bills ───────── */

const VENDOR_KINDS = ["supplier", "manufacturer", "fabricator", "upholsterer", "installer", "freight", "receiving", "consultant", "other"];

function Vendors({ session }: { session: Session }) {
  const list = useVendors();
  const [edit, setEdit] = useState<any | null>(null);
  const { busy, run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const canEdit = session.membership!.canSeeCosts || session.membership!.canManageDesign;
  return (
    <Section title="Vendors" actions={canEdit && <button className="btn-primary" onClick={() => setEdit({ kind: "supplier" })}>Add vendor</button>}>
      <Table
        rows={list.data}
        rowKey={(r) => r.id}
        empty="No vendors yet."
        cols={[
          { h: "Name", c: (r) => <>{canEdit ? <button className="font-medium hover:underline" onClick={() => setEdit(r)}>{r.name}</button> : r.name}{r.archived && <Badge>archived</Badge>}</> },
          { h: "Kind", c: (r) => r.kind },
          { h: "Contact", c: (r) => <>{r.contact_name}<span className="block text-xs text-ink-2">{[r.email, r.phone].filter(Boolean).join(" · ")}</span></> },
          { h: "POs", num: true, c: (r) => r.po_count },
        ]}
      />
      {edit && (
        <Modal title={edit.id ? "Edit vendor" : "Add vendor"} onClose={() => setEdit(null)}>
          <form
            className="grid grid-cols-2 gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const fd = Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>;
              const body = { name: fd.name, kind: fd.kind, contactName: fd.contactName, email: fd.email, phone: fd.phone, website: fd.website, tradeTerms: fd.tradeTerms, notes: fd.notes, archived: fd.archived === "on" };
              if (await run(() => (edit.id ? api(`/api/vendors/${edit.id}`, { method: "PUT", body }) : api("/api/vendors", { body })))) (toast("Saved"), setEdit(null), list.reload());
            }}
          >
            <Field label="Name"><input name="name" className="field" required defaultValue={edit.name} /></Field>
            <Field label="Kind"><select name="kind" className="field" defaultValue={edit.kind}>{VENDOR_KINDS.map((k) => <option key={k}>{k}</option>)}</select></Field>
            <Field label="Contact"><input name="contactName" className="field" defaultValue={edit.contact_name} /></Field>
            <Field label="Email"><input name="email" className="field" defaultValue={edit.email} /></Field>
            <Field label="Phone"><input name="phone" className="field" defaultValue={edit.phone} /></Field>
            <Field label="Website"><input name="website" className="field" defaultValue={edit.website} /></Field>
            <Field label="Trade terms" wide><input name="tradeTerms" className="field" defaultValue={edit.trade_terms} /></Field>
            <Field label="Notes" wide><textarea name="notes" className="field" rows={2} defaultValue={edit.notes} /></Field>
            {edit.id && <label className="col-span-2 flex items-center gap-1.5 text-sm"><input type="checkbox" name="archived" defaultChecked={edit.archived} /> Archived</label>}
            <div className="col-span-2 flex justify-end gap-2"><button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn-primary" disabled={busy}>Save</button></div>
          </form>
        </Modal>
      )}
    </Section>
  );
}

function Bills() {
  const list = useLoad<any[]>(() => api("/api/bills"), []);
  const vendors = useVendors();
  const team = useLoad<any>(() => api("/api/team"), []);
  const pos = useLoad<any[]>(() => api("/api/purchase-orders"), []);
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ payee: "", billNumber: "", billDate: "", dueOn: "", amount: "", category: "merchandise", purchaseOrderId: "", projectId: "", notes: "" });
  const [att, setAtt] = useState<string | null>(null);
  const { busy, run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const status = async (b: any, s: string) => {
    const paidOn = s === "paid" ? prompt("Date paid (YYYY-MM-DD)?", new Date().toISOString().slice(0, 10)) : null;
    if (s === "paid" && !paidOn) return;
    const note = s === "void" ? prompt("Reason for voiding?") ?? "" : "";
    if (s === "void" && !note.trim()) return;
    if ((await run(() => api(`/api/bills/${b.id}/status`, { body: { status: s, paidOn, note } }))) !== undefined) (toast(`Marked ${s}`), list.reload());
  };
  return (
    <Section title="Supplier & contractor bills" note="Bills record what the studio owes. Marking a bill paid records a payment you made elsewhere; nothing is paid from here." actions={<button className="btn-primary" onClick={() => setAdding(true)}>Record bill</button>}>
      <Table
        rows={list.data}
        rowKey={(r) => r.id}
        empty="No bills recorded."
        cols={[
          { h: "Bill", c: (r) => <>{r.bill_number}<span className="block text-xs text-ink-2">{r.po_number ?? r.project_name ?? ""}</span></> },
          { h: "Payee", c: (r) => <>{r.vendor_name ?? r.member_name}{r.is_contractor_invoice && <Badge tone="info">contractor</Badge>}</> },
          { h: "Due", c: (r) => day(r.due_on) },
          { h: "Amount", num: true, c: (r) => money(r.amount_cents) },
          { h: "Variance", num: true, c: (r) => (r.variance_cents ? <span className={Number(r.variance_cents) > 0 ? "text-alert" : ""}>{money(r.variance_cents)}</span> : "—") },
          { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{r.status}</Badge> },
          { h: "", c: (r) => <span className="flex gap-1">{r.status === "open" && <button className="btn-ghost" onClick={() => status(r, "approved")}>Approve</button>}{r.status === "approved" && <button className="btn-ghost" onClick={() => status(r, "paid")}>Mark paid</button>}{r.status !== "paid" && r.status !== "void" && <button className="btn-ghost" onClick={() => status(r, "void")}>Void</button>}</span> },
        ]}
      />
      {adding && (
        <Modal title="Record a bill" onClose={() => setAdding(false)} wide>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="col-span-2">
              <Field label="Payee">
                <select className="field" value={f.payee} onChange={(e) => setF({ ...f, payee: e.target.value })}>
                  <option value="">Choose…</option>
                  <optgroup label="Vendors">{(vendors.data ?? []).map((v) => <option key={v.id} value={`v:${v.id}`}>{v.name}</option>)}</optgroup>
                  <optgroup label="Contractors">{(team.data?.members ?? []).filter((t: any) => t.kind === "independent_business").map((t: any) => <option key={t.id} value={`t:${t.id}`}>{t.name}</option>)}</optgroup>
                </select>
              </Field>
            </div>
            <Field label="Bill number"><input className="field" value={f.billNumber} onChange={(e) => setF({ ...f, billNumber: e.target.value })} /></Field>
            <Field label="Amount"><input className="field num" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
            <Field label="Bill date"><input type="date" className="field" value={f.billDate} onChange={(e) => setF({ ...f, billDate: e.target.value })} /></Field>
            <Field label="Due"><input type="date" className="field" value={f.dueOn} onChange={(e) => setF({ ...f, dueOn: e.target.value })} /></Field>
            <Field label="Category"><select className="field" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{["merchandise", "fabrication", "freight", "installation", "contract_labor", "consultant", "software", "other"].map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
            <Field label="Purchase order"><select className="field" value={f.purchaseOrderId} onChange={(e) => setF({ ...f, purchaseOrderId: e.target.value })}><option value="">—</option>{(pos.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.number} · {p.vendor_name}</option>)}</select></Field>
            <div className="col-span-2"><ProjectSelect value={f.projectId} onChange={(v) => setF({ ...f, projectId: v })} required={false} label="Project (optional)" /></div>
            <div className="col-span-2"><Field label="Notes"><input className="field" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field></div>
            <div className="col-span-full"><Upload entity="pending" onUploaded={(a) => setAtt(a.id)} /></div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button className="btn" onClick={() => setAdding(false)}>Cancel</button>
            <button
              className="btn-primary"
              disabled={busy || !f.payee || !f.billNumber.trim() || centsOf(f.amount) === null}
              onClick={async () => {
                const body = {
                  vendorId: f.payee.startsWith("v:") ? f.payee.slice(2) : null, teamMemberId: f.payee.startsWith("t:") ? f.payee.slice(2) : null, purchaseOrderId: f.purchaseOrderId || null,
                  projectId: f.projectId || null, billNumber: f.billNumber, billDate: f.billDate || null, dueOn: f.dueOn || null, amountCents: centsOf(f.amount), category: f.category, notes: f.notes, attachmentId: att,
                };
                if (await run(() => api("/api/bills", { body }))) (toast("Bill recorded"), setAdding(false), list.reload());
              }}
            >
              Save bill
            </button>
          </div>
        </Modal>
      )}
    </Section>
  );
}
