import { useState } from "react";
import { api } from "../api";
import type { Session } from "../App";
import { Empty, ErrorBanner, Loading, Modal, PageHeader, toast, toastError, useLoad } from "../ui";

export function ClientsPage({ session }: { session: Session }) {
  const isOwner = !!session.membership?.isOwner;
  const { data, error, reload } = useLoad<any[]>(() => api("/api/clients"), []);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const removeClient = async (c: { id: string; name: string }) => {
    if (!window.confirm(`Delete the client "${c.name}"? This can't be undone (except by restoring a backup).`)) return;
    try {
      await api(`/api/clients/${c.id}`, { method: "DELETE" });
      toast("Client deleted");
      reload();
    } catch (e) {
      toastError(e);
    }
  };
  if (error) return <ErrorBanner error={error} retry={reload} />;
  const rows = (data ?? []).filter((c) => `${c.name} ${c.business_name}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <PageHeader eyebrow="Relationships" title="Clients">
        <input className="field w-56" placeholder="Search clients" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search clients" />
        <button className="btn-primary" onClick={() => setOpen(true)}>New client</button>
      </PageHeader>
      {!data ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty title="No clients yet">Add a client, or link one from a CRM lead by its lead id.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-[11px] tracking-wider text-sage uppercase">
              <tr>
                <th className="px-4 py-2.5">Client</th>
                <th className="px-4 py-2.5">Facility</th>
                <th className="px-4 py-2.5">Primary contact</th>
                <th className="px-4 py-2.5 text-right">Projects</th>
                {isOwner && <th className="px-4 py-2.5"><span className="sr-only">Actions</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-sage-light">
              {rows.map((c) => (
                <tr key={c.id}>
                  <td className="px-4 py-2.5">
                    <div className="font-medium">{c.name}</div>
                    <div className="text-xs text-ink-2">{c.business_name}</div>
                  </td>
                  <td className="px-4 py-2.5 text-ink-2">{c.facility_type || c.industry || "—"}</td>
                  <td className="px-4 py-2.5 text-ink-2">{c.contact ? `${c.contact.name}${c.contact.email ? ` · ${c.contact.email}` : ""}` : "—"}</td>
                  <td className="num px-4 py-2.5 text-right">{c.project_count}</td>
                  {isOwner && (
                    <td className="px-4 py-2.5 text-right">
                      {Number(c.project_count) === 0 ? (
                        <button className="btn-ghost text-xs text-alert" onClick={() => removeClient(c)}>Delete</button>
                      ) : (
                        <span className="text-xs text-ink-2" title="Delete or cancel this client's projects first">—</span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && <NewClient onClose={() => setOpen(false)} onSaved={() => (setOpen(false), reload())} />}
    </>
  );
}

export function NewClient({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState({ name: "", businessName: "", industry: "", facilityType: "", website: "", notes: "", sourceLeadId: "", contactName: "", contactTitle: "", contactEmail: "", contactPhone: "" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ id: string }>("/api/clients", {
        body: {
          name: f.name, businessName: f.businessName, industry: f.industry, facilityType: f.facilityType, website: f.website, notes: f.notes,
          sourceLeadId: f.sourceLeadId.trim() || null,
          contact: f.contactName ? { name: f.contactName, title: f.contactTitle, email: f.contactEmail, phone: f.contactPhone } : undefined,
        },
      });
      toast("Client added");
      onSaved(r.id);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="New client" onClose={onClose}>
      <form onSubmit={save} className="grid grid-cols-2 gap-3">
        <div className="col-span-2"><label className="label" htmlFor="c-name">Client name *</label><input id="c-name" className="field" required value={f.name} onChange={set("name")} autoFocus /></div>
        <div className="col-span-2"><label className="label" htmlFor="c-biz">Legal / business name</label><input id="c-biz" className="field" value={f.businessName} onChange={set("businessName")} /></div>
        <div><label className="label" htmlFor="c-ind">Industry</label><input id="c-ind" className="field" value={f.industry} onChange={set("industry")} placeholder="Mental health" /></div>
        <div><label className="label" htmlFor="c-fac">Facility type</label><input id="c-fac" className="field" value={f.facilityType} onChange={set("facilityType")} placeholder="Ketamine clinic" /></div>
        <div><label className="label" htmlFor="c-cn">Contact name</label><input id="c-cn" className="field" value={f.contactName} onChange={set("contactName")} /></div>
        <div><label className="label" htmlFor="c-ct">Contact title</label><input id="c-ct" className="field" value={f.contactTitle} onChange={set("contactTitle")} /></div>
        <div><label className="label" htmlFor="c-ce">Contact email</label><input id="c-ce" type="email" className="field" value={f.contactEmail} onChange={set("contactEmail")} /></div>
        <div><label className="label" htmlFor="c-cp">Contact phone</label><input id="c-cp" className="field" value={f.contactPhone} onChange={set("contactPhone")} /></div>
        <details className="col-span-2 text-sm">
          <summary className="cursor-pointer text-ink-2">More (website, CRM link, notes)</summary>
          <div className="mt-3 grid gap-3">
            <div><label className="label" htmlFor="c-web">Website</label><input id="c-web" className="field" value={f.website} onChange={set("website")} /></div>
            <div><label className="label" htmlFor="c-lead">CRM lead id (optional)</label><input id="c-lead" className="field" value={f.sourceLeadId} onChange={set("sourceLeadId")} placeholder="UUID of the lead in Studio Wellness Outreach" /></div>
            <div><label className="label" htmlFor="c-notes">Notes</label><textarea id="c-notes" className="field" rows={3} value={f.notes} onChange={set("notes")} /></div>
          </div>
        </details>
        <div className="col-span-2 mt-2 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy}>{busy ? "Saving…" : "Add client"}</button>
        </div>
      </form>
    </Modal>
  );
}
