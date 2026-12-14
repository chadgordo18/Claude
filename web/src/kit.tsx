import { useState, type ReactNode } from "react";
import { formatCents, parseCents, parseHours } from "@domain/money";
import { api, openPdf } from "./api";
import { go, toastError, useLoad } from "./ui";

/* Shared building blocks for the operational workspaces. */

export const money = (c: unknown, cents = true) => formatCents(Number(c ?? 0), { cents });
export const day = (d: unknown) => (d ? String(d).slice(0, 10) : "—");
export const today = () => new Date().toISOString().slice(0, 10);

/** Parses a typed dollar amount; returns null (and leaves validation to the caller) when blank or invalid. */
export function centsOf(s: string): number | null {
  if (!s.trim()) return null;
  try {
    return parseCents(s);
  } catch {
    return null;
  }
}
export function chOf(s: string): number | null {
  if (!s.trim()) return null;
  try {
    return parseHours(s);
  } catch {
    return null;
  }
}

export function Tabs({ tabs, active, base }: { tabs: { key: string; label: string; hidden?: boolean }[]; active: string; base: string }) {
  return (
    <div role="tablist" className="mb-5 flex flex-wrap gap-1 border-b border-sage-light">
      {tabs
        .filter((t) => !t.hidden)
        .map((t) => (
          <a
            key={t.key}
            role="tab"
            aria-selected={active === t.key}
            href={`#/${base}?tab=${t.key}`}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${active === t.key ? "border-forest font-medium text-forest" : "border-transparent text-ink-2 hover:text-forest"}`}
          >
            {t.label}
          </a>
        ))}
    </div>
  );
}

export function Section({ title, note, actions, children }: { title: string; note?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card mb-5 p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="h-serif text-xl">{title}</h2>
          {note && <p className="mt-0.5 text-xs text-ink-2">{note}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** A plain data table; columns render from each row. */
export function Table<T>({ rows, cols, empty, rowKey }: { rows: T[]; cols: { h: ReactNode; c: (r: T) => ReactNode; num?: boolean }[]; empty: string; rowKey: (r: T) => string }) {
  if (!rows.length) return <p className="text-sm text-ink-2">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-sage-light text-left text-[11px] tracking-wider text-sage uppercase">
            {cols.map((c, i) => (
              <th key={i} className={`px-2 py-1.5 font-semibold ${c.num ? "text-right" : ""}`}>{c.h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-sage-light">
          {rows.map((r) => (
            <tr key={rowKey(r)}>
              {cols.map((c, i) => (
                <td key={i} className={`px-2 py-1.5 align-top ${c.num ? "num text-right whitespace-nowrap" : ""}`}>{c.c(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`block ${wide ? "col-span-2" : ""}`}>
      <span className="label">{label}</span>
      {children}
    </label>
  );
}

/** All projects (staff), or only those open for time and expenses (any member; contractors get names only). */
export function useProjects(openForWork = false) {
  return useLoad<any[]>(() => api(openForWork ? "/api/work/projects" : "/api/projects"), [openForWork]);
}

export function ProjectSelect({ value, onChange, required = true, label = "Project", openForWork = false }: { value: string; onChange: (v: string) => void; required?: boolean; label?: string; openForWork?: boolean }) {
  const p = useProjects(openForWork);
  return (
    <Field label={label}>
      <select className="field" value={value} required={required} onChange={(e) => onChange(e.target.value)}>
        <option value="">{required ? "Choose a project…" : "Any project"}</option>
        {(p.data ?? []).map((x) => (
          <option key={x.id} value={x.id}>
            {x.client_name ? `${x.name} · ${x.client_name}` : x.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Preview and download buttons for a server-generated PDF. */
export function PdfButtons({ path, label = "PDF" }: { path: string; label?: string }) {
  const [busy, setBusy] = useState(false);
  const run = async (download: boolean) => {
    setBusy(true);
    try {
      await openPdf(path, download);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex gap-1">
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => run(false)}>{label}</button>
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => run(true)} aria-label={`Download ${label}`}>↓</button>
    </span>
  );
}

/** Wraps an async action with a busy flag and error toast. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      toastError(e);
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

export const PHI_WARNING =
  "Do not upload or enter protected patient information: no patient names, records, diagnoses or anything that identifies a patient.";

/** Reads a file into base64 for the attachments endpoint. */
export function fileToBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

/** File picker that requires the no-patient-information confirmation before uploading. */
export function Upload({ entity, onUploaded }: { entity: string; onUploaded: (a: { id: string; fileName: string }) => void }) {
  const [ok, setOk] = useState(false);
  const [name, setName] = useState("");
  const { busy, run } = useAction();
  return (
    <div className="rounded-md border border-dashed border-sage-2 p-3 text-sm">
      <p className="mb-2 rounded bg-[#f3e6c8] px-2 py-1.5 text-xs text-amber" role="note">{PHI_WARNING}</p>
      <label className="mb-2 flex items-start gap-2 text-xs">
        <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} />
        I confirm this file contains no patient-identifiable or medical information.
      </label>
      <input
        type="file"
        accept="application/pdf,image/png,image/jpeg,image/webp"
        disabled={!ok || busy}
        aria-label="Choose file"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          const r = await run(async () =>
            api<{ id: string; fileName: string }>("/api/attachments", { body: { fileName: f.name, mimeType: f.type, dataBase64: await fileToBase64(f), entity, noPatientInfo: true } }),
          );
          if (r) {
            setName(r.fileName);
            onUploaded(r);
          }
        }}
      />
      {name && <p className="mt-1 text-xs text-ink-2">Attached: {name}</p>}
    </div>
  );
}

export const link = (path: string) => (e: { preventDefault: () => void }) => {
  e.preventDefault();
  go(path);
};
