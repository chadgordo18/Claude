import { useRef, useState } from "react";
import { formatPpm } from "@domain/money";
import { api } from "../api";
import { Field, Section, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, toast, useLoad } from "../ui";

/*
 * Sales tax by ZIP code.
 * Twice a year (January and July) the owner downloads free rate tables, one per state, and imports them here.
 * The app then looks up a project's rate from its site ZIP code and flags anything out of date.
 */

const pct = (ppm: number) => formatPpm(ppm, 3);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "2026-07-01" → "July 1, 2026"; "2026-07" → "July 2026". */
const nice = (d: string | null) => {
  if (!d) return "—";
  const [y, m, dd] = d.split("-");
  const month = MONTHS[Number(m) - 1];
  if (!month) return d;
  return dd ? `${month} ${Number(dd.slice(0, 2))}, ${y}` : `${month} ${y}`;
};

export function SalesTaxByZip({ finance }: { finance: boolean }) {
  const s = useLoad<any>(() => api("/api/tax-rates/status"), []);
  const fileInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState("Avalara free sales tax rate tables");
  const [result, setResult] = useState<any | null>(null);
  const { busy, run } = useAction();
  if (s.error) return <ErrorBanner error={s.error} retry={s.reload} />;
  if (!s.data) return <Loading />;
  const d = s.data;

  const importFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    const files = await Promise.all([...list].map(async (f) => ({ name: f.name, text: await f.text() })));
    const r = await run(() => api<any>("/api/tax-rates/import", { body: { files, source } }));
    if (fileInput.current) fileInput.current.value = "";
    if (r) {
      setResult(r);
      toast(`Imported ${r.imported.map((i: any) => i.state).join(", ")}`);
      s.reload();
    }
  };
  const applyAll = async () => {
    const r = await run(() => api<any>("/api/tax-rates/apply-all", { body: {} }));
    if (r) {
      toast(r.changed.length ? `Updated ${r.changed.length} tax profile${r.changed.length === 1 ? "" : "s"}` : "All ZIP tax profiles were already up to date");
      setResult(null);
      s.reload();
    }
  };

  return (
    <Section
      title="Sales tax by ZIP code"
      note={`Rates come from free state rate tables you import twice a year, in January and July. Next update: ${nice(d.nextUpdate)}.`}
    >
      {d.needsAttention && (
        <div className="mb-4 rounded-md bg-amber/15 p-3 text-sm">
          <p className="font-medium">Needs attention</p>
          <ul className="mt-1 list-disc pl-5 text-ink-2">
            {d.dueStates.length > 0 && <li>New rate files are due for: <b>{d.dueStates.join(", ")}</b>. Download the current file for each and import it below.</li>}
            {d.projectsWithoutRate.length > 0 && (
              <li>
                No rate on file for {d.projectsWithoutRate.map((p: any) => `${p.name} (ZIP ${p.site_zip})`).join(", ")}. Import the file for that state.
              </li>
            )}
            {d.outdatedProfiles.length > 0 && <li>{d.outdatedProfiles.length} ZIP tax profile{d.outdatedProfiles.length === 1 ? " is" : "s are"} behind the latest table. Click "Apply new rates".</li>}
          </ul>
        </div>
      )}

      {d.states.length > 0 ? (
        <table className="mb-4 w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] tracking-wider text-sage uppercase">
              <th className="py-1.5">State</th><th>Rate table</th><th>Imported</th><th className="text-right">ZIP codes</th><th className="pl-6">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-sage-light">
            {d.states.map((r: any) => (
              <tr key={r.state}>
                <td className="py-1.5 font-medium">{r.state}{r.inUse && <span className="ml-2 text-xs text-ink-2">in use</span>}</td>
                <td>{nice(r.tableLabel)}</td>
                <td>{r.importedOn ? nice(r.importedOn) : "Never"}</td>
                <td className="num text-right">{r.rows.toLocaleString("en-US")}</td>
                <td className="pl-6">{r.due ? <Badge tone={r.inUse ? "warn" : "neutral"}>{r.importedOn ? "Due for update" : "Needed"}</Badge> : <Badge tone="good">Current</Badge>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="mb-4 text-sm text-ink-2">No rate tables imported yet. Add a site ZIP code to a project, then import the rate file for that state.</p>
      )}

      {d.outdatedProfiles.length > 0 && (
        <div className="mb-4 text-sm">
          <p className="font-medium">Tax profiles behind the latest table</p>
          <ul className="mt-1 text-ink-2">
            {d.outdatedProfiles.map((p: any) => <li key={p.id}>{p.name}: {pct(p.rate_ppm)} → {pct(p.combined_ppm)}</li>)}
          </ul>
          {finance && <button className="btn-primary mt-2" disabled={busy} onClick={applyAll}>Apply new rates</button>}
          <p className="mt-1 text-xs text-ink-2">Draft proposals pick up the new rate the next time they're saved. Issued proposals and invoices keep the rate they were issued with.</p>
        </div>
      )}

      {finance && (
        <details className="rounded-md border border-sage-light p-3" open={d.states.length === 0 || d.dueStates.length > 0}>
          <summary className="cursor-pointer text-sm font-medium">Import rate files</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-ink-2">
            <li>In your web browser, search for <b>"Avalara free sales tax rate tables"</b> and open Avalara's page.</li>
            <li>Pick a state and download its file. It's free; Avalara may ask for your name and email the first time.</li>
            <li>Repeat for each state you have projects in{d.dueStates.length ? <> (right now: <b>{d.dueStates.join(", ")}</b>)</> : null}. The files land in your Downloads folder and end in <code>.csv</code>.</li>
            <li>Click <b>Choose files</b> below and pick them all at once (hold Command to select several).</li>
          </ol>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <Field label="Where the files came from">
              <input className="field w-72" value={source} onChange={(e) => setSource(e.target.value)} />
            </Field>
            <input ref={fileInput} type="file" accept=".csv,text/csv" multiple className="hidden" onChange={(e) => importFiles(e.target.files)} aria-label="Rate files" />
            <button className="btn-primary" disabled={busy} onClick={() => fileInput.current?.click()}>{busy ? "Importing…" : "Choose files"}</button>
          </div>
          <p className="mt-2 text-xs text-ink-2">
            Importing a state replaces that state's old rates. Rates are by ZIP code, and some ZIP codes cross city or county lines, so confirm the rate for the exact
            address on large purchases. Which items are taxable differs by state: check with your accountant.
          </p>
        </details>
      )}

      {result && (
        <div className="mt-3 rounded-md bg-sage-light/50 p-3 text-sm">
          <p className="font-medium">Imported</p>
          <ul className="text-ink-2">
            {result.imported.map((i: any) => <li key={i.state}>{i.state} ({nice(i.label)}): {i.rows.toLocaleString("en-US")} ZIP codes{i.skipped ? `, ${i.skipped} unreadable rows skipped` : ""}</li>)}
          </ul>
        </div>
      )}
    </Section>
  );
}

/** Site ZIP field with its looked-up rate, for the project page. */
export function ProjectZip({ projectId, zip, onSaved }: { projectId: string; zip: string | null; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(zip ?? "");
  const { busy, run } = useAction();
  const look = useLoad<any>(() => (zip ? api(`/api/tax-rates/zip/${zip}`) : Promise.resolve(null)), [zip]);
  const save = async () => {
    if (await run(() => api(`/api/projects/${projectId}/zip`, { method: "PUT", body: { zip: val.trim() } }))) {
      setEditing(false);
      onSaved();
    }
  };
  return (
    <div>
      <dt className="text-[11px] font-semibold tracking-wider text-sage uppercase">Site ZIP code (sales tax)</dt>
      {editing ? (
        <dd className="mt-1 flex gap-2">
          <input className="field num w-24" inputMode="numeric" maxLength={5} value={val} onChange={(e) => setVal(e.target.value.replace(/\D/g, ""))} aria-label="Site ZIP code" autoFocus />
          <button className="btn" disabled={busy || (val !== "" && val.length !== 5)} onClick={save}>Save</button>
          <button className="btn" onClick={() => (setEditing(false), setVal(zip ?? ""))}>Cancel</button>
        </dd>
      ) : (
        <dd className="text-ink-2">
          {zip ?? "Not set"}{" "}
          <button className="text-xs text-forest underline" onClick={() => setEditing(true)}>{zip ? "Change" : "Add"}</button>
          {zip && look.data && (
            <span className="block text-xs">
              {look.data.found ? (
                <>
                  {pct(look.data.combinedPpm)} combined · {look.data.state} table {nice(look.data.tableLabel)}
                  {look.data.due && <span className="text-alert"> · table is due for its twice-yearly update</span>}
                </>
              ) : (
                <span className="text-alert">No rate on file yet. Import this state's rate file in Settings.</span>
              )}
            </span>
          )}
        </dd>
      )}
    </div>
  );
}

/** On a proposal: shows the project ZIP's table rate and offers to use it. */
export function ZipTaxHelper({ projectId, selectedId, editable, finance, onUse }: {
  projectId: string; selectedId: string | null; editable: boolean; finance: boolean; onUse: (taxProfileId: string) => Promise<void> | void;
}) {
  const proj = useLoad<any>(() => api(`/api/projects/${projectId}`), [projectId]);
  const zip: string | null = proj.data?.project?.site_zip ?? null;
  const look = useLoad<any>(() => (zip ? api(`/api/tax-rates/zip/${zip}`) : Promise.resolve(null)), [zip]);
  const { busy, run } = useAction();
  if (!proj.data) return null;
  if (!zip) return <p className="mt-1 text-[11px] text-ink-2">Add the site ZIP code on the project page to look up its sales-tax rate.</p>;
  const l = look.data;
  if (!l) return null;
  if (!l.found) return <p className="mt-1 text-[11px] text-alert">ZIP {zip}: no rate on file. Import the state's rate file in Settings → Sales tax by ZIP code.</p>;
  const profile = l.profile;
  const usingIt = profile && selectedId === profile.id;
  const profileBehind = profile && profile.rate_ppm !== l.combinedPpm;
  const use = async () => {
    const r = await run(() => api<any>(`/api/tax-rates/zip/${zip}/apply`, { body: {} }));
    if (r) {
      await onUse(r.id);
      toast(`Using ${r.name} (${pct(r.ratePpm)})`);
      look.reload();
    }
  };
  return (
    <div className="mt-1 text-[11px] text-ink-2">
      ZIP {zip}: <b>{pct(l.combinedPpm)}</b> combined ({l.state} table {nice(l.tableLabel)}).
      {l.due && <span className="text-alert"> This table is due for its twice-yearly update.</span>}
      {usingIt && !profileBehind && <span className="text-forest"> ✓ In use.</span>}
      {profileBehind && <span className="text-alert"> The saved profile is {pct(profile.rate_ppm)}, behind the table.</span>}
      {editable && finance && (!usingIt || profileBehind) && (
        <button className="btn ml-2 py-0.5 text-xs" disabled={busy} onClick={use}>Use this ZIP's rate</button>
      )}
      {l.riskLevel && Number(l.riskLevel) > 1 && <span className="block">This ZIP code spans more than one tax area. Confirm the rate for the exact address.</span>}
    </div>
  );
}

/** Overview reminder, shown when the twice-yearly update is due or rates are missing. */
export function SalesTaxReminder() {
  const s = useLoad<any>(() => api("/api/tax-rates/status"), []);
  const d = s.data;
  if (!d || !d.needsAttention) return null;
  const parts: string[] = [];
  if (d.dueStates.length) parts.push(`new rate files are due for ${d.dueStates.join(", ")}`);
  if (d.projectsWithoutRate.length) parts.push(`${d.projectsWithoutRate.length} project${d.projectsWithoutRate.length === 1 ? " has" : "s have"} a ZIP code with no rate on file`);
  if (d.outdatedProfiles.length) parts.push(`${d.outdatedProfiles.length} tax profile${d.outdatedProfiles.length === 1 ? " needs" : "s need"} the new rate applied`);
  return (
    <a href="#/settings" className="mb-6 block rounded-md bg-amber/15 p-3 text-sm hover:bg-amber/25">
      <b>Sales tax update:</b> {parts.join("; ")}. <span className="underline">Open Settings → Sales tax by ZIP code</span>
    </a>
  );
}
