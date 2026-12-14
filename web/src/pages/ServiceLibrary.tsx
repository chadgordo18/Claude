import { useMemo, useState } from "react";
import { suggestHours } from "@domain/hours";
import { formatCents, formatHours, formatPpm, hoursTimesRate } from "@domain/money";
import { BILLING_METHODS, COMPLEXITY_LEVELS, ROLE_CODES, SERVICE_CATEGORIES, TAX_CLASSES, TIERS, type Complexity, type RateCard, type ServiceTemplate } from "@domain/types";
import { api } from "../api";
import type { Session } from "../App";
import { Badge, Empty, ErrorBanner, HoursInput, IntInput, Loading, Modal, PageHeader, PercentInput, toast, toastError, useLoad } from "../ui";

interface Catalog {
  services: ServiceTemplate[];
  rateCard: RateCard;
  settings: { hourIncrementCh: number; complexityPpm: Record<Complexity, number> };
}

const label = (s: string) => s.replace(/_/g, " ");

export function ServiceLibraryPage({ session }: { session: Session }) {
  const { data, error, reload } = useLoad<Catalog>(() => api("/api/catalog"), []);
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<ServiceTemplate | "new" | null>(null);
  const canEdit = !!session.membership?.canManageDesign;
  if (error) return <ErrorBanner error={error} retry={reload} />;
  if (!data) return <Loading />;
  const needle = q.trim().toLowerCase();
  const list = data.services.filter((s) => (showArchived || !s.archived) && (!needle || `${s.code} ${s.name} ${s.clientDescription}`.toLowerCase().includes(needle)));
  return (
    <>
      <PageHeader eyebrow="Pricing" title="Service library">
        <input className="field w-56" placeholder="Search services…" aria-label="Search services" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="flex items-center gap-1 text-xs text-ink-2"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> archived</label>
        {canEdit && <button className="btn-primary" onClick={() => setEditing("new")}>New service</button>}
      </PageHeader>
      <p className="mb-4 max-w-3xl text-sm text-ink-2">
        Each service defines how hours are suggested: a baseline, plus time per 1,000 sq ft, per room and per deliverable; complexity adjusts the variable part only; revision rounds and a coordination share are added; repeated rooms reuse design work. Edits apply to new and draft estimates — issued and accepted proposals keep the values they were priced with.
      </p>
      {list.length === 0 ? (
        <Empty title="No services match" />
      ) : (
        SERVICE_CATEGORIES.map((cat) => {
          const rows = list.filter((s) => s.category === cat);
          if (!rows.length) return null;
          return (
            <section key={cat} className="mb-6">
              <h2 className="h-serif mb-2 text-xl capitalize">{cat}</h2>
              <div className="card overflow-x-auto">
                <table className="w-full min-w-[760px] text-sm">
                  <thead className="text-left text-[10px] tracking-wider text-sage uppercase">
                    <tr>
                      <th className="px-3 py-2">Service</th>
                      <th className="px-3 py-2">Scope</th>
                      <th className="px-3 py-2">Role</th>
                      <th className="px-3 py-2 text-right">Baseline</th>
                      <th className="px-3 py-2 text-right">/1k sq ft</th>
                      <th className="px-3 py-2">Billing</th>
                      <th className="px-3 py-2">Tier</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sage-light">
                    {rows.map((s) => (
                      <tr key={s.id} className={s.archived ? "text-ink-2" : ""}>
                        <td className="px-3 py-2">
                          <div className="font-medium">{s.name} {s.archived && <Badge>archived</Badge>}</div>
                          <div className="text-[11px] text-ink-2">{s.code}{s.requiresQualifiedProfessional ? " · qualified professional" : ""}</div>
                        </td>
                        <td className="px-3 py-2">{s.scope}</td>
                        <td className="px-3 py-2">{data.rateCard.roles[s.role]?.name ?? s.role}</td>
                        <td className="num px-3 py-2 text-right">{formatHours(s.baselineCh)} h</td>
                        <td className="num px-3 py-2 text-right">{formatHours(s.perKSqftCh)} h</td>
                        <td className="px-3 py-2">{label(s.defaultBilling)}</td>
                        <td className="px-3 py-2 capitalize">{s.tier}</td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <button className="btn-ghost" onClick={() => setEditing(s)}>{canEdit ? "Edit" : "View"}</button>
                          {canEdit && (
                            <button
                              className="btn-ghost"
                              onClick={async () => {
                                try {
                                  await api(`/api/services/${s.id}/duplicate`, { body: {} });
                                  toast("Duplicated");
                                  reload();
                                } catch (e) {
                                  toastError(e);
                                }
                              }}
                            >
                              Duplicate
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })
      )}
      {editing && <ServiceForm initial={editing === "new" ? null : editing} catalog={data} readOnly={!canEdit} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), reload())} />}
    </>
  );
}

const BLANK: Omit<ServiceTemplate, "id"> = {
  code: "", name: "", category: "design", scope: "room", role: "designer", baselineCh: 100, perKSqftCh: 0, perRoomCh: 0, perDeliverableCh: 0,
  defaultDeliverables: 0, deliverableLabel: "", complexitySensitive: true, revisionCh: 0, coordinationPpm: 0, minCh: 0, maxCh: null,
  reuseEligible: false, reusePpm: 1_000_000, defaultBilling: "fixed_fee", taxClass: "professional_service", tier: "essential",
  clientDescription: "", internalNotes: "", requiresQualifiedProfessional: null, archived: false,
};

function ServiceForm({ initial, catalog, readOnly, onClose, onSaved }: { initial: ServiceTemplate | null; catalog: Catalog; readOnly: boolean; onClose: () => void; onSaved: () => void }) {
  const [s, setS] = useState<Omit<ServiceTemplate, "id">>(() => {
    if (!initial) return BLANK;
    const { id: _id, ...rest } = initial;
    return rest;
  });
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState({ sqft: 650, complexity: "standard" as Complexity, revisions: 2, repeated: false });
  const set = (patch: Partial<typeof s>) => setS({ ...s, ...patch });
  const sug = useMemo(
    () =>
      suggestHours({ ...s, id: "preview" }, {
        sqft: preview.sqft, rooms: 1, deliverables: s.defaultDeliverables, complexity: preview.complexity,
        complexityPpm: catalog.settings.complexityPpm[preview.complexity], revisionRounds: preview.revisions, repeated: preview.repeated,
        incrementCh: catalog.settings.hourIncrementCh,
      }),
    [s, preview, catalog.settings],
  );
  const rate = catalog.rateCard.roles[s.role]?.clientRateCents ?? 0;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api(initial ? `/api/services/${initial.id}` : "/api/services", { method: initial ? "PUT" : "POST", body: s });
      toast(initial ? "Service updated" : "Service created");
      onSaved();
    } catch (x) {
      toastError(x);
    } finally {
      setBusy(false);
    }
  };
  const H = (k: "baselineCh" | "perKSqftCh" | "perRoomCh" | "perDeliverableCh" | "revisionCh" | "minCh", l: string) => (
    <label><span className="label">{l}</span><HoursInput className="field" ariaLabel={l} disabled={readOnly} value={s[k]} onCommit={(v) => set({ [k]: v ?? 0 })} /></label>
  );
  return (
    <Modal title={initial ? `${readOnly ? "" : "Edit "}${initial.name}` : "New service"} onClose={onClose} wide>
      <form onSubmit={save}>
        <fieldset disabled={readOnly} className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="col-span-2"><span className="label">Name *</span><input className="field" required value={s.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label><span className="label">Code *</span><input className="field uppercase" required pattern="[A-Z0-9\-]+" value={s.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} /></label>
          <label><span className="label">Category</span><select className="field" value={s.category} onChange={(e) => set({ category: e.target.value as any })}>{SERVICE_CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label><span className="label">Scope</span><select className="field" value={s.scope} onChange={(e) => set({ scope: e.target.value as any })}><option value="room">per room</option><option value="project">once per project</option></select></label>
          <label><span className="label">Role</span><select className="field" value={s.role} onChange={(e) => set({ role: e.target.value as any })}>{ROLE_CODES.map((r) => <option key={r} value={r}>{catalog.rateCard.roles[r]?.name ?? r}</option>)}</select></label>
          <label><span className="label">Default billing</span><select className="field" value={s.defaultBilling} onChange={(e) => set({ defaultBilling: e.target.value as any })}>{BILLING_METHODS.map((b) => <option key={b} value={b}>{label(b)}</option>)}</select></label>
          <label><span className="label">Tier</span><select className="field" value={s.tier} onChange={(e) => set({ tier: e.target.value as any })}>{TIERS.map((t) => <option key={t}>{t}</option>)}</select></label>

          <h3 className="label col-span-full mt-2 border-t border-sage-light pt-3">Hours formula</h3>
          {H("baselineCh", "Baseline")}
          {H("perKSqftCh", "Per 1,000 sq ft")}
          {H("perRoomCh", "Per room")}
          {H("perDeliverableCh", "Per deliverable")}
          <label><span className="label">Default deliverables</span><IntInput className="field" ariaLabel="Default deliverables" disabled={readOnly} value={s.defaultDeliverables} onCommit={(v) => set({ defaultDeliverables: v ?? 0 })} /></label>
          <label><span className="label">Deliverable label</span><input className="field" value={s.deliverableLabel} placeholder="e.g. drawings" onChange={(e) => set({ deliverableLabel: e.target.value })} /></label>
          {H("revisionCh", "Per revision round")}
          <label><span className="label">Coordination share</span><PercentInput className="field" ariaLabel="Coordination share" disabled={readOnly} value={s.coordinationPpm} onCommit={(v) => set({ coordinationPpm: v ?? 0 })} /></label>
          {H("minCh", "Minimum")}
          <label><span className="label">Maximum suggested</span><HoursInput className="field" ariaLabel="Maximum suggested hours" disabled={readOnly} value={s.maxCh ?? undefined} placeholder="none" onCommit={(v) => set({ maxCh: v ?? null })} /></label>
          <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={s.complexitySensitive} onChange={(e) => set({ complexitySensitive: e.target.checked })} /> Complexity adjusts the variable hours</label>
          <label className="col-span-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={s.reuseEligible} onChange={(e) => set({ reuseEligible: e.target.checked })} /> Repeated rooms reuse this work at
            <span className="w-24"><PercentInput ariaLabel="Reuse share" disabled={readOnly || !s.reuseEligible} value={s.reusePpm} onCommit={(v) => set({ reusePpm: v ?? 0 })} /></span>
          </label>

          <h3 className="label col-span-full mt-2 border-t border-sage-light pt-3">Descriptions and compliance</h3>
          <label className="col-span-full"><span className="label">Client-facing description</span><textarea className="field" rows={2} value={s.clientDescription} onChange={(e) => set({ clientDescription: e.target.value })} /></label>
          <label className="col-span-full"><span className="label">Internal notes (staff only)</span><textarea className="field" rows={2} value={s.internalNotes} onChange={(e) => set({ internalNotes: e.target.value })} /></label>
          <label className="col-span-2"><span className="label">Tax class</span><select className="field" value={s.taxClass} onChange={(e) => set({ taxClass: e.target.value as any })}>{TAX_CLASSES.map((t) => <option key={t} value={t}>{label(t)}</option>)}</select></label>
          <label className="col-span-2"><span className="label">Requires a qualified professional</span><input className="field" placeholder="e.g. Licensed lighting/electrical engineer" value={s.requiresQualifiedProfessional ?? ""} onChange={(e) => set({ requiresQualifiedProfessional: e.target.value || null })} /></label>
          {initial && <label className="col-span-full flex items-center gap-2 text-sm"><input type="checkbox" checked={s.archived} onChange={(e) => set({ archived: e.target.checked })} /> Archived (hidden from new estimates; existing estimates keep it)</label>}
        </fieldset>

        <div className="mt-4 rounded-lg bg-sage-light/50 p-3 text-xs">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <b>Preview</b>
            <span className="w-20"><IntInput ariaLabel="Preview square feet" value={preview.sqft} onCommit={(v) => setPreview({ ...preview, sqft: v ?? 0 })} /></span> sq ft
            <select className="field-sm" aria-label="Preview complexity" value={preview.complexity} onChange={(e) => setPreview({ ...preview, complexity: e.target.value as Complexity })}>{COMPLEXITY_LEVELS.map((c) => <option key={c}>{c}</option>)}</select>
            <span className="w-14"><IntInput ariaLabel="Preview revisions" value={preview.revisions} onCommit={(v) => setPreview({ ...preview, revisions: v ?? 0 })} /></span> revisions
            <label className="flex items-center gap-1"><input type="checkbox" checked={preview.repeated} onChange={(e) => setPreview({ ...preview, repeated: e.target.checked })} /> repeated room</label>
          </div>
          <div className="grid grid-cols-[1fr_auto] gap-x-4 text-ink-2">
            {sug.breakdown.map((b, k) => <div key={k} className="contents"><span>{b.label}</span><span className="num text-right">{formatHours(b.ch)} h</span></div>)}
          </div>
          <div className="mt-1 flex justify-between border-t border-sage-2 pt-1 font-semibold">
            <span>Suggested</span>
            <span className="num">{formatHours(sug.hoursCh)} h × {formatCents(rate)} = {formatCents(hoursTimesRate(sug.hoursCh, rate))}</span>
          </div>
          {sug.reasons.length > 0 && <ul className="mt-1 list-disc pl-4 text-ink-2">{sug.reasons.map((r, k) => <li key={k}>{r}</li>)}</ul>}
          <p className="mt-1 text-[11px] text-ink-2">Complexity factor {formatPpm(catalog.settings.complexityPpm[preview.complexity] - 1_000_000)} on variable hours.</p>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>{readOnly ? "Close" : "Cancel"}</button>
          {!readOnly && <button className="btn-primary" disabled={busy}>{busy ? "Saving…" : "Save service"}</button>}
        </div>
      </form>
    </Modal>
  );
}
