import { useState } from "react";
import { loadedCostCents } from "@domain/rates";
import { formatCents, formatPpm } from "@domain/money";
import { COMPLEXITY_LEVELS, ROLE_CODES, TAX_CLASSES, type CostBasis, type RateCard, type RateCardRole, type TaxProfile } from "@domain/types";
import { api } from "../api";
import type { Session } from "../App";
import { Badge, ErrorBanner, IntInput, Loading, MoneyInput, PageHeader, PercentInput, toast, toastError, useLoad } from "../ui";

interface Catalog {
  rateCard: RateCard;
  settings: {
    targetMarginPpm: number; restrictedMarginPpm: number; overheadPerHourCents: number; hourIncrementCh: number;
    complexityPpm: Record<(typeof COMPLEXITY_LEVELS)[number], number>; proposalValidDays: number;
  };
  taxProfiles: TaxProfile[];
}

import { AgreementReview, Automations, BillingSettings, StartFresh } from "./SettingsExtra";
import { SalesTaxByZip } from "./SalesTax";

export function SettingsPage({ session }: { session: Session }) {
  const { data, error, reload } = useLoad<Catalog>(() => api("/api/catalog"), []);
  const finance = !!session.membership?.canSeeCosts;
  if (error) return <ErrorBanner error={error} retry={reload} />;
  if (!data) return <Loading />;
  return (
    <>
      <PageHeader eyebrow="Studio" title="Settings" />
      {!finance && <p className="mb-4 rounded-md bg-sage-light/60 p-3 text-sm text-ink-2">Rates, costs, margins and tax settings are managed by the owner and financial administrator. You can view client rates.</p>}
      <div className="space-y-6">
        <RateCardEditor card={data.rateCard} finance={finance} onSaved={reload} />
        {finance && <PricingSettings initial={data.settings} onSaved={reload} />}
        <SalesTaxByZip finance={finance} />
        <TaxProfiles profiles={data.taxProfiles} finance={finance} onSaved={reload} />
        {finance && <RateHistory />}
        <BillingSettings finance={finance} />
        {finance && <Automations session={session} />}
        <AgreementReview session={session} />
        <StartFresh session={session} />
      </div>
    </>
  );
}

function Card({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="card p-5">
      <h2 className="h-serif text-xl">{title}</h2>
      {hint && <p className="mb-3 text-xs text-ink-2">{hint}</p>}
      {children}
    </section>
  );
}

/* ───────── Rate card: changes publish a new version ───────── */

function basisAmount(b: CostBasis): number {
  return b.kind === "employee" ? b.baseHourlyCents : b.kind === "contractor" ? b.contractorHourlyCents : b.kind === "owner_imputed" ? b.imputedHourlyCents : b.hourlyCents;
}
function withAmount(kind: CostBasis["kind"], cents: number, burdenPpm = 0): CostBasis {
  switch (kind) {
    case "employee": return { kind, baseHourlyCents: cents, burdenPpm };
    case "contractor": return { kind, contractorHourlyCents: cents };
    case "owner_imputed": return { kind, imputedHourlyCents: cents };
    case "assumption": return { kind, hourlyCents: cents };
  }
}

function RateCardEditor({ card, finance, onSaved }: { card: RateCard; finance: boolean; onSaved: () => void }) {
  const [roles, setRoles] = useState<RateCardRole[]>(() => ROLE_CODES.map((c) => card.roles[c]));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const changed = JSON.stringify(roles) !== JSON.stringify(ROLE_CODES.map((c) => card.roles[c]));
  const set = (i: number, patch: Partial<RateCardRole>) => setRoles(roles.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const publish = async () => {
    setBusy(true);
    try {
      const r = await api<{ versionNumber: number }>("/api/rate-card/versions", { body: { note, roles } });
      toast(`Rate card v${r.versionNumber} published. Drafts keep their rates until you apply current rates.`);
      setNote("");
      onSaved();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title={`Rate card · version ${card.versionNumber}`} hint="Publishing creates a new version; existing estimates, proposals and contracts keep the rates they were priced with. Defaults are provisional planning assumptions — replace them with your actual numbers.">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="text-left text-[10px] tracking-wider text-sage uppercase">
            <tr>
              <th className="py-1.5 pr-2">Role</th>
              <th className="w-32 py-1.5 pr-2">Client rate /h</th>
              {finance && <th className="w-36 py-1.5 pr-2">Cost basis</th>}
              {finance && <th className="w-28 py-1.5 pr-2">Base /h</th>}
              {finance && <th className="w-24 py-1.5 pr-2">Burden</th>}
              {finance && <th className="w-24 py-1.5 pr-2 text-right">Loaded /h</th>}
              {finance && <th className="w-24 py-1.5 pr-2 text-right">Margin</th>}
            </tr>
          </thead>
          <tbody>
            {roles.map((r, i) => {
              const loaded = finance ? loadedCostCents(r.costBasis) : 0;
              const margin = r.clientRateCents ? Math.round(((r.clientRateCents - loaded) / r.clientRateCents) * 1_000_000) : null;
              return (
                <tr key={r.code} className="border-t border-sage-light">
                  <td className="py-1.5 pr-2">
                    <input className="field-sm w-full" aria-label={`${r.code} name`} disabled={!finance} value={r.name} onChange={(e) => set(i, { name: e.target.value })} />
                  </td>
                  <td className="py-1.5 pr-2"><MoneyInput ariaLabel={`${r.name} client rate`} disabled={!finance} value={r.clientRateCents} onCommit={(v) => set(i, { clientRateCents: v ?? 0 })} /></td>
                  {finance && (
                    <>
                      <td className="py-1.5 pr-2">
                        <select className="field-sm w-full" aria-label={`${r.name} cost basis`} value={r.costBasis.kind} onChange={(e) => set(i, { costBasis: withAmount(e.target.value as CostBasis["kind"], basisAmount(r.costBasis)) })}>
                          <option value="assumption">assumption</option>
                          <option value="employee">employee</option>
                          <option value="contractor">contractor</option>
                          <option value="owner_imputed">owner (imputed)</option>
                        </select>
                      </td>
                      <td className="py-1.5 pr-2"><MoneyInput ariaLabel={`${r.name} base cost`} value={basisAmount(r.costBasis)} onCommit={(v) => set(i, { costBasis: withAmount(r.costBasis.kind, v ?? 0, r.costBasis.kind === "employee" ? r.costBasis.burdenPpm : 0) })} /></td>
                      <td className="py-1.5 pr-2">
                        {r.costBasis.kind === "employee" ? (
                          <PercentInput ariaLabel={`${r.name} payroll burden`} value={r.costBasis.burdenPpm} onCommit={(v) => set(i, { costBasis: withAmount("employee", basisAmount(r.costBasis), v ?? 0) })} />
                        ) : (
                          <span className="text-xs text-ink-2">—</span>
                        )}
                      </td>
                      <td className="num py-1.5 pr-2 text-right">{formatCents(loaded)}</td>
                      <td className="num py-1.5 pr-2 text-right">{formatPpm(margin)}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {finance && (
        <>
          <p className="mt-2 text-[11px] text-ink-2">
            Worker classification (employee vs contractor) is a legal determination — choose the basis that matches your actual arrangement; this tool does not classify anyone. Owner time is costed at an imputed rate even if unpaid.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="min-w-64 flex-1"><span className="label">Reason for change *</span><input className="field" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. 2027 rate review" /></label>
            <button className="btn-primary" disabled={!changed || !note.trim() || busy} onClick={publish}>Publish new version</button>
            {changed && <button className="btn" onClick={() => setRoles(ROLE_CODES.map((c) => card.roles[c]))}>Discard</button>}
          </div>
        </>
      )}
    </Card>
  );
}

function PricingSettings({ initial, onSaved }: { initial: Catalog["settings"]; onSaved: () => void }) {
  const [s, setS] = useState(initial);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api("/api/settings", { method: "PUT", body: s });
      toast("Pricing settings saved");
      onSaved();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Pricing rules" hint="Estimates below the restricted threshold require owner approval before they can be issued.">
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <label><span className="label">Target margin</span><PercentInput className="field" ariaLabel="Target margin" value={s.targetMarginPpm} onCommit={(v) => setS({ ...s, targetMarginPpm: v ?? 0 })} /></label>
        <label><span className="label">Restricted threshold</span><PercentInput className="field" ariaLabel="Restricted threshold" value={s.restrictedMarginPpm} onCommit={(v) => setS({ ...s, restrictedMarginPpm: v ?? 0 })} /></label>
        <label><span className="label">Overhead per hour</span><MoneyInput className="field" ariaLabel="Overhead per hour" value={s.overheadPerHourCents} onCommit={(v) => setS({ ...s, overheadPerHourCents: v ?? 0 })} /></label>
        <label><span className="label">Hour increment (min)</span><IntInput className="field" ariaLabel="Hour increment in minutes" value={Math.round((s.hourIncrementCh * 60) / 100)} onCommit={(v) => setS({ ...s, hourIncrementCh: Math.max(1, Math.round(((v ?? 15) * 100) / 60)) })} /></label>
        <label><span className="label">Proposal valid (days)</span><IntInput className="field" ariaLabel="Proposal valid days" value={s.proposalValidDays} onCommit={(v) => setS({ ...s, proposalValidDays: v ?? 30 })} /></label>
      </div>
      <h3 className="label mt-4">Complexity factors (variable hours only)</h3>
      <div className="grid gap-3 sm:grid-cols-4">
        {COMPLEXITY_LEVELS.map((c) => (
          <label key={c}>
            <span className="text-xs text-ink-2 capitalize">{c}</span>
            <PercentInput className="field" ariaLabel={`${c} factor`} value={s.complexityPpm[c]} onCommit={(v) => setS({ ...s, complexityPpm: { ...s.complexityPpm, [c]: v ?? 1_000_000 } })} />
          </label>
        ))}
      </div>
      <p className="mt-1 text-[11px] text-ink-2">100% = no adjustment. 115% adds 15% to area, room and deliverable hours.</p>
      <div className="mt-3 flex justify-end gap-2">
        <button className="btn" disabled={JSON.stringify(s) === JSON.stringify(initial)} onClick={() => setS(initial)}>Discard</button>
        <button className="btn-primary" disabled={busy || JSON.stringify(s) === JSON.stringify(initial)} onClick={save}>Save pricing rules</button>
      </div>
    </Card>
  );
}

function TaxProfiles({ profiles, finance, onSaved }: { profiles: TaxProfile[]; finance: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState<TaxProfile | "new" | null>(null);
  return (
    <Card title="Tax profiles" hint="Tax is calculated on the taxable base of each invoice and allocated to lines. Rates and the taxability of design services, furniture, fabrication, installation and shipping vary by jurisdiction — verify with a qualified tax professional before use.">
      <ul className="divide-y divide-sage-light text-sm">
        {profiles.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <div className="font-medium">{p.name} <span className="num text-ink-2">· {formatPpm(p.ratePpm, 3)}</span></div>
              <div className="text-xs text-ink-2">{p.jurisdiction} · taxable: {p.taxableClasses.map((c) => c.replace(/_/g, " ")).join(", ") || "none"}{p.source ? ` · source: ${p.source}` : ""}</div>
            </div>
            {finance && <button className="btn-ghost" onClick={() => setEditing(p)}>Edit</button>}
          </li>
        ))}
        {profiles.length === 0 && <li className="py-2 text-ink-2">No tax profiles.</li>}
      </ul>
      {finance && !editing && <button className="btn mt-2" onClick={() => setEditing("new")}>+ Tax profile</button>}
      {editing && <TaxForm initial={editing === "new" ? null : editing} onDone={() => (setEditing(null), onSaved())} onCancel={() => setEditing(null)} />}
    </Card>
  );
}

function TaxForm({ initial, onDone, onCancel }: { initial: TaxProfile | null; onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState({
    name: initial?.name ?? "", jurisdiction: initial?.jurisdiction ?? "", ratePpm: initial?.ratePpm ?? 0,
    taxableClasses: initial?.taxableClasses ?? (["merchandise", "fabrication"] as TaxProfile["taxableClasses"]), source: initial?.source ?? "",
  });
  const save = async (archived?: boolean) => {
    try {
      if (initial) await api(`/api/tax-profiles/${initial.id}`, { method: "PATCH", body: { ...f, ...(archived ? { archived: true } : {}) } });
      else await api("/api/tax-profiles", { body: f });
      toast(archived ? "Tax profile archived" : "Tax profile saved");
      onDone();
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="mt-3 rounded-lg border border-sage-light p-3">
      <div className="grid gap-3 sm:grid-cols-4">
        <label className="sm:col-span-2"><span className="label">Name *</span><input className="field" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label><span className="label">Rate</span><PercentInput className="field" ariaLabel="Tax rate" value={f.ratePpm} onCommit={(v) => setF({ ...f, ratePpm: v ?? 0 })} /></label>
        <label><span className="label">Jurisdiction *</span><input className="field" value={f.jurisdiction} onChange={(e) => setF({ ...f, jurisdiction: e.target.value })} /></label>
        <label className="sm:col-span-4"><span className="label">Source of rate and taxability</span><input className="field" placeholder="e.g. State tax agency lookup, 2026-12-01, verified by CPA" value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} /></label>
      </div>
      <fieldset className="mt-3">
        <legend className="label">Taxable classes</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {TAX_CLASSES.filter((c) => c !== "unclassified" && c !== "exempt").map((c) => (
            <label key={c} className="flex items-center gap-1">
              <input type="checkbox" checked={f.taxableClasses.includes(c)} onChange={(e) => setF({ ...f, taxableClasses: e.target.checked ? [...f.taxableClasses, c] : f.taxableClasses.filter((x) => x !== c) })} />
              {c.replace(/_/g, " ")}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mt-3 flex justify-end gap-2">
        {initial && <button className="btn mr-auto text-alert" onClick={() => save(true)}>Archive</button>}
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn-primary" disabled={!f.name.trim() || !f.jurisdiction.trim()} onClick={() => save()}>Save</button>
      </div>
    </div>
  );
}

function RateHistory() {
  const { data } = useLoad<any[]>(() => api("/api/rate-card/versions"), []);
  if (!data) return null;
  return (
    <Card title="Rate card history" hint="Locked versions are referenced by an accepted proposal and can never change.">
      <ul className="divide-y divide-sage-light text-sm">
        {data.map((v) => (
          <li key={v.id} className="flex items-center justify-between py-1.5">
            <span>Version {v.version_number} · <span className="text-ink-2">{v.note}</span></span>
            <span className="flex items-center gap-2 text-xs text-ink-2">{String(v.created_at).slice(0, 10)} {v.locked && <Badge tone="info">locked</Badge>}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
