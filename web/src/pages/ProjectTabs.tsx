import { useState } from "react";
import { formatHours } from "@domain/money";
import { BILLING_METHODS, ROLE_CODES, TAX_CLASSES } from "@domain/types";
import { api } from "../api";
import type { Session } from "../App";
import { Field, PdfButtons, Section, Table, centsOf, chOf, day, money, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, Modal, STATUS_TONE, toast, useLoad } from "../ui";

const label = (s: string | null | undefined) => (s ?? "").replace(/_/g, " ");

/* ───────── Approved scope ───────── */

export function ScopeTab({ projectId, session }: { projectId: string; session: Session }) {
  const s = useLoad<any[]>(() => api(`/api/projects/${projectId}/scope`), [projectId]);
  const fin = session.membership!.canSeeCosts;
  if (s.error) return <ErrorBanner error={s.error} retry={s.reload} />;
  if (!s.data) return <Loading />;
  return (
    <Section title="Approved scope" note="Contract lines from the accepted proposal and approved change orders. Scope changes require a change order.">
      <Table
        rows={s.data}
        rowKey={(r) => r.id}
        empty="No approved scope yet. It is created when the client accepts a proposal."
        cols={[
          { h: "Line", c: (r) => <>{r.label}{r.change_order_id && <Badge tone="info">change order</Badge>}<span className="block text-xs text-ink-2">{[r.room_name, label(r.method), r.role_code].filter(Boolean).join(" · ")}</span></> },
          { h: "Approved h", num: true, c: (r) => formatHours(r.approved_hours_ch ?? 0) },
          { h: "Cap h", num: true, c: (r) => (r.cap_hours_ch === null ? "—" : formatHours(r.cap_hours_ch)) },
          { h: "Used h", num: true, c: (r) => <span className={r.approved_hours_ch && r.used_ch > r.approved_hours_ch ? "text-alert" : ""}>{formatHours(r.used_ch)}</span> },
          ...(fin ? [{ h: "Contract", num: true, c: (r: any) => money(r.contract_cents) }] : []),
        ]}
      />
    </Section>
  );
}

/* ───────── Tasks ───────── */

export function TasksTab({ projectId }: { projectId: string }) {
  const t = useLoad<any[]>(() => api(`/api/projects/${projectId}/tasks`), [projectId]);
  const team = useLoad<any>(() => api("/api/team"), []);
  const scope = useLoad<any[]>(() => api(`/api/projects/${projectId}/scope`), [projectId]);
  const [edit, setEdit] = useState<any | null>(null);
  const { busy, run } = useAction();
  if (t.error) return <ErrorBanner error={t.error} retry={t.reload} />;
  if (!t.data) return <Loading />;
  const body = (x: any) => ({ name: x.name, description: x.description ?? "", roomId: x.room_id ?? null, contractLineId: x.contract_line_id || null, assigneeId: x.assignee_id || null, estimatedCh: x.estimated_ch ?? 0, dueDate: x.due_date ? day(x.due_date) : null, status: x.status ?? "open" });
  const save = async (x: any) => {
    const r = await run(() => (x.id ? api(`/api/projects/${projectId}/tasks/${x.id}`, { method: "PUT", body: body(x) }) : api(`/api/projects/${projectId}/tasks`, { body: body(x) })));
    if (r) (toast("Saved"), setEdit(null), t.reload());
  };
  return (
    <Section title="Tasks" actions={<button className="btn-primary" onClick={() => setEdit({ status: "open", estimated_ch: 0 })}>Add task</button>}>
      <Table
        rows={t.data}
        rowKey={(r) => r.id}
        empty="No tasks yet."
        cols={[
          { h: "Task", c: (r) => <button className="text-left font-medium hover:underline" onClick={() => setEdit(r)}>{r.name}<span className="block text-xs font-normal text-ink-2">{r.room_name ?? ""}</span></button> },
          { h: "Assignee", c: (r) => r.assignee_name ?? "—" },
          { h: "Due", c: (r) => day(r.due_date) },
          { h: "Hours", num: true, c: (r) => <span className={r.estimated_ch && r.actual_ch > r.estimated_ch ? "text-alert" : ""}>{formatHours(r.actual_ch)} / {formatHours(r.estimated_ch)}</span> },
          {
            h: "Status",
            c: (r) => (
              <select className="field-sm" value={r.status} disabled={busy} aria-label={`Status of ${r.name}`} onChange={(e) => save({ ...r, status: e.target.value })}>
                {["open", "in_progress", "done", "cancelled"].map((s) => <option key={s} value={s}>{label(s)}</option>)}
              </select>
            ),
          },
        ]}
      />
      {edit && (
        <Modal title={edit.id ? "Edit task" : "Add task"} onClose={() => setEdit(null)}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name" wide><input className="field" value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="Assignee">
              <select className="field" value={edit.assignee_id ?? ""} onChange={(e) => setEdit({ ...edit, assignee_id: e.target.value })}>
                <option value="">Unassigned</option>
                {(team.data?.members ?? []).filter((m: any) => m.active).map((m: any) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </Field>
            <Field label="Due"><input type="date" className="field" value={edit.due_date ? day(edit.due_date) : ""} onChange={(e) => setEdit({ ...edit, due_date: e.target.value || null })} /></Field>
            <Field label="Estimated hours"><input className="field num" defaultValue={formatHours(edit.estimated_ch ?? 0)} onBlur={(e) => setEdit({ ...edit, estimated_ch: chOf(e.target.value) ?? 0 })} /></Field>
            <Field label="Contract line">
              <select className="field" value={edit.contract_line_id ?? ""} onChange={(e) => setEdit({ ...edit, contract_line_id: e.target.value })}>
                <option value="">—</option>
                {(scope.data ?? []).map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
              </select>
            </Field>
            <Field label="Description" wide><textarea className="field" rows={2} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></Field>
            <div className="col-span-2 flex justify-end gap-2"><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn-primary" disabled={busy || !edit.name?.trim()} onClick={() => save(edit)}>Save</button></div>
          </div>
        </Modal>
      )}
    </Section>
  );
}

/* ───────── Milestones ───────── */

export function MilestonesTab({ projectId, session }: { projectId: string; session: Session }) {
  const ms = useLoad<any[]>(() => api(`/api/projects/${projectId}/milestones`), [projectId]);
  const { busy, run } = useAction();
  if (ms.error) return <ErrorBanner error={ms.error} retry={ms.reload} />;
  if (!ms.data) return <Loading />;
  const fin = session.membership!.canSeeCosts;
  const ready = async (id: string, r: boolean) => ((await run(() => api(`/api/milestones/${id}/ready`, { body: { ready: r } }))) !== undefined ? (toast(r ? "Marked ready to bill" : "Marked pending"), ms.reload()) : null);
  return (
    <Section
      title="Payment milestones"
      note="From the accepted payment schedule. Marking a milestone ready makes it available to invoice; it does not send anything."
      actions={fin && <a className="btn-primary" href={`#/invoices?tab=new&project=${projectId}`}>Invoice ready items</a>}
    >
      <Table
        rows={ms.data}
        rowKey={(r) => r.id}
        empty="No payment schedule yet."
        cols={[
          { h: "Milestone", c: (r) => <>{r.label}{r.is_final && <Badge>final</Badge>}<span className="block text-xs text-ink-2">{r.trigger_text}</span></> },
          ...(fin ? [{ h: "Amount", num: true, c: (r: any) => money(r.amount_cents) }] : []),
          { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status] ?? (r.status === "ready" ? "good" : "neutral")}>{r.status}</Badge> },
          { h: "", c: (r) => (r.status === "pending" ? <button className="btn-ghost" disabled={busy} onClick={() => ready(r.id, true)}>Mark ready</button> : r.status === "ready" ? <button className="btn-ghost" disabled={busy} onClick={() => ready(r.id, false)}>Undo</button> : null) },
        ]}
      />
    </Section>
  );
}

/* ───────── Change orders ───────── */

const CO_CATEGORIES = ["additional_rooms", "increased_area", "extra_revisions", "additional_meetings", "furniture_substitution", "vendor_price_increase", "additional_site_visits", "expedited_work", "new_requirements", "scope_removal", "other"];

export function ChangeOrdersTab({ projectId, session }: { projectId: string; session: Session }) {
  const list = useLoad<any[]>(() => api(`/api/change-orders?projectId=${projectId}`), [projectId]);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  return (
    <Section title="Change orders" note="Approved scope never changes silently. Additions, removals and price changes go through a change order the client accepts." actions={<button className="btn-primary" onClick={() => setCreating(true)}>New change order</button>}>
      <Table
        rows={list.data}
        rowKey={(r) => r.id}
        empty="No change orders."
        cols={[
          { h: "Number", c: (r) => <button className="font-medium hover:underline" onClick={() => setOpen(r.id)}>{r.number}</button> },
          { h: "Title", c: (r) => <>{r.title}<span className="block text-xs text-ink-2">{label(r.category)}</span></> },
          { h: "Change", num: true, c: (r) => money(r.amount_cents) },
          { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{r.status}</Badge> },
          { h: "", c: (r) => <PdfButtons path={`/api/change-orders/${r.id}/pdf`} /> },
        ]}
      />
      {creating && <NewCoModal projectId={projectId} onClose={() => setCreating(false)} onCreated={(id) => (setCreating(false), list.reload(), setOpen(id))} />}
      {open && <CoEditor id={open} projectId={projectId} session={session} onClose={() => (setOpen(null), list.reload())} />}
    </Section>
  );
}

function NewCoModal({ projectId, onClose, onCreated }: { projectId: string; onClose: () => void; onCreated: (id: string) => void }) {
  const [f, setF] = useState({ title: "", category: "new_requirements", reason: "" });
  const { busy, run } = useAction();
  return (
    <Modal title="New change order" onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Title" wide><input className="field" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
        <Field label="Category"><select className="field" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CO_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></Field>
        <Field label="Reason"><input className="field" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.title.trim() || !f.reason.trim()} onClick={async () => { const r = await run(() => api<{ id: string }>(`/api/projects/${projectId}/change-orders`, { body: f })); if (r) onCreated(r.id); }}>Create draft</button>
        </div>
      </div>
    </Modal>
  );
}

type CoLine = { label: string; description: string; bucket: string; method: string; roleCode: string | null; hoursCh: number; capHoursCh: number | null; rateCents: number; amountCents: number | null; taxClass: string; roomId: string | null; amendsContractLineId: string | null };

function CoEditor({ id, projectId, session, onClose }: { id: string; projectId: string; session: Session; onClose: () => void }) {
  const co = useLoad<any>(() => api(`/api/change-orders/${id}`), [id]);
  const scope = useLoad<any[]>(() => api(`/api/projects/${projectId}/scope`), [projectId]);
  const [h, setH] = useState<any | null>(null);
  const [lines, setLines] = useState<CoLine[] | null>(null);
  const [decide, setDecide] = useState({ decision: "accepted", name: "", email: "", note: "" });
  const { busy, run } = useAction();
  if (co.error) return <Modal title="Change order" onClose={onClose}><ErrorBanner error={co.error} /></Modal>;
  if (!co.data) return <Modal title="Change order" onClose={onClose}><Loading /></Modal>;
  const c = co.data;
  const draft = c.status === "draft";
  const header = h ?? { title: c.title, category: c.category, reason: c.reason, explanation: c.explanation ?? "", scheduleEffectDays: c.schedule_effect_days ?? 0 };
  const ls: CoLine[] = lines ?? c.lines.map((l: any) => ({
    label: l.label, description: l.description ?? "", bucket: l.bucket, method: l.method, roleCode: l.role_code, hoursCh: Number(l.hours_ch ?? 0), capHoursCh: l.cap_hours_ch === null ? null : Number(l.cap_hours_ch),
    rateCents: Number(l.rate_cents ?? 0), amountCents: Number(l.amount_cents), taxClass: l.tax_class, roomId: l.room_id, amendsContractLineId: l.amends_contract_line_id,
  }));
  const setLine = (i: number, p: Partial<CoLine>) => setLines(ls.map((l, k) => (k === i ? { ...l, ...p } : l)));
  const lineAmount = (l: CoLine) => (l.amountCents !== null ? l.amountCents : Math.round(((l.capHoursCh ?? l.hoursCh) * l.rateCents) / 100));
  const total = ls.reduce((a, l) => a + lineAmount(l), 0);
  const act = async (fn: () => Promise<unknown>, msg: string) => ((await run(fn)) !== undefined ? (toast(msg), setLines(null), setH(null), co.reload(), true) : false);
  return (
    <Modal title={`${c.number} · ${c.title}`} onClose={onClose} wide>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Badge tone={STATUS_TONE[c.status] ?? "neutral"}>{c.status}</Badge>
        <span className="text-sm text-ink-2">Current contract {money(c.current_contract_cents)} · this change {money(draft ? total : c.amount_cents)}</span>
        <span className="ml-auto"><PdfButtons path={`/api/change-orders/${id}/pdf`} /></span>
      </div>
      {draft ? (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="col-span-2"><Field label="Title"><input className="field" value={header.title} onChange={(e) => setH({ ...header, title: e.target.value })} /></Field></div>
            <Field label="Category"><select className="field" value={header.category} onChange={(e) => setH({ ...header, category: e.target.value })}>{CO_CATEGORIES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></Field>
            <Field label="Schedule effect (days)"><input className="field num" value={header.scheduleEffectDays} onChange={(e) => setH({ ...header, scheduleEffectDays: Number(e.target.value) || 0 })} /></Field>
            <div className="col-span-2"><Field label="Reason"><input className="field" value={header.reason} onChange={(e) => setH({ ...header, reason: e.target.value })} /></Field></div>
            <div className="col-span-2"><Field label="Explanation for the client"><input className="field" value={header.explanation} onChange={(e) => setH({ ...header, explanation: e.target.value })} /></Field></div>
          </div>
          <h3 className="label mt-4">Lines (negative amounts remove scope)</h3>
          <div className="space-y-2">
            {ls.map((l, i) => (
              <div key={i} className="grid grid-cols-2 gap-2 rounded-md border border-sage-light p-2 md:grid-cols-6">
                <input className="field-sm col-span-2" placeholder="Label" value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} aria-label="Line label" />
                <select className="field-sm" value={l.bucket} onChange={(e) => setLine(i, { bucket: e.target.value, taxClass: e.target.value === "services" ? "professional_service" : e.target.value === "goods" ? "merchandise" : "reimbursable" })} aria-label="Bucket">
                  <option value="services">Services</option><option value="goods">Goods</option><option value="pass_through">Pass-through</option>
                </select>
                <select className="field-sm" value={l.method} onChange={(e) => setLine(i, { method: e.target.value })} aria-label="Billing method">{BILLING_METHODS.map((m) => <option key={m} value={m}>{label(m)}</option>)}</select>
                <select className="field-sm" value={l.taxClass} onChange={(e) => setLine(i, { taxClass: e.target.value })} aria-label="Tax class">{TAX_CLASSES.filter((t) => t !== "unclassified").map((t) => <option key={t} value={t}>{label(t)}</option>)}</select>
                <button className="btn-ghost justify-self-end" onClick={() => setLines(ls.filter((_, k) => k !== i))}>Remove</button>
                {l.bucket === "services" && (
                  <>
                    <select className="field-sm" value={l.roleCode ?? ""} onChange={(e) => setLine(i, { roleCode: e.target.value || null })} aria-label="Role"><option value="">Role…</option>{ROLE_CODES.map((r) => <option key={r}>{r}</option>)}</select>
                    <input className="field-sm num" placeholder="hours" defaultValue={l.hoursCh ? formatHours(l.hoursCh) : ""} onBlur={(e) => setLine(i, { hoursCh: e.target.value.trim().startsWith("-") ? -(chOf(e.target.value.trim().slice(1)) ?? 0) : chOf(e.target.value) ?? 0 })} aria-label="Hours" />
                    <input className="field-sm num" placeholder="rate $" defaultValue={l.rateCents ? (l.rateCents / 100).toFixed(2) : ""} onBlur={(e) => setLine(i, { rateCents: centsOf(e.target.value) ?? 0 })} aria-label="Rate" />
                  </>
                )}
                <input className="field-sm num" placeholder={l.bucket === "services" ? "or fixed $" : "amount $"} defaultValue={l.amountCents !== null ? (l.amountCents / 100).toFixed(2) : ""} onBlur={(e) => setLine(i, { amountCents: centsOf(e.target.value) })} aria-label="Amount" />
                <select className="field-sm col-span-2" value={l.amendsContractLineId ?? ""} onChange={(e) => setLine(i, { amendsContractLineId: e.target.value || null })} aria-label="Amends contract line">
                  <option value="">New scope</option>
                  {(scope.data ?? []).map((s) => <option key={s.id} value={s.id}>Amends: {s.label}</option>)}
                </select>
                <span className="num self-center text-right text-sm">{money(lineAmount(l))}</span>
              </div>
            ))}
            <button className="btn-ghost" onClick={() => setLines([...ls, { label: "", description: "", bucket: "services", method: "fixed_fee", roleCode: null, hoursCh: 0, capHoursCh: null, rateCents: 0, amountCents: null, taxClass: "professional_service", roomId: null, amendsContractLineId: null }])}>+ Add line</button>
          </div>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <button className="btn" disabled={busy} onClick={() => confirm("Delete this draft change order?") && run(() => api(`/api/change-orders/${id}`, { method: "DELETE" })).then((r) => r !== undefined && onClose())}>Delete</button>
            <button className="btn" disabled={busy} onClick={() => act(() => api(`/api/change-orders/${id}`, { method: "PUT", body: { ...header, lines: ls } }), "Saved")}>Save</button>
            {(session.membership!.isOwner || session.membership!.canManageDesign) && (
              <button className="btn-primary" disabled={busy || !ls.length} onClick={async () => { if (await act(() => api(`/api/change-orders/${id}`, { method: "PUT", body: { ...header, lines: ls } }), "Saved")) act(() => api(`/api/change-orders/${id}/submit`, { body: {} }), "Issued to client (locked). Nothing was emailed."); }}>
                Save & issue
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <Table rows={c.lines} rowKey={(l: any) => l.id} empty="" cols={[
            { h: "Line", c: (l: any) => <>{l.label}<span className="block text-xs text-ink-2">{[label(l.bucket), label(l.method), l.amends_label && `amends ${l.amends_label}`].filter(Boolean).join(" · ")}</span></> },
            { h: "Amount", num: true, c: (l: any) => money(l.amount_cents) },
          ]} />
          {c.approval && <p className="mt-3 text-xs text-ink-2">Decision recorded from {c.approval.actor_name} on {day(c.approval.created_at)}.</p>}
          {c.status === "submitted" && (
            <div className="mt-4 grid grid-cols-2 gap-3 rounded-md border border-sage-light p-3 md:grid-cols-4">
              <Field label="Client decision"><select className="field" value={decide.decision} onChange={(e) => setDecide({ ...decide, decision: e.target.value })}><option value="accepted">Accepted</option><option value="rejected">Rejected</option></select></Field>
              <Field label="Client name"><input className="field" value={decide.name} onChange={(e) => setDecide({ ...decide, name: e.target.value })} /></Field>
              <Field label="Client email"><input className="field" value={decide.email} onChange={(e) => setDecide({ ...decide, email: e.target.value })} /></Field>
              <Field label="Note"><input className="field" value={decide.note} onChange={(e) => setDecide({ ...decide, note: e.target.value })} /></Field>
              <div className="col-span-full flex justify-end gap-2">
                <button className="btn" disabled={busy} onClick={() => act(() => api(`/api/change-orders/${id}/withdraw`, { body: {} }), "Withdrawn")}>Withdraw</button>
                <button className="btn-primary" disabled={busy || !decide.name.trim()} onClick={() => act(() => api(`/api/change-orders/${id}/decide`, { body: decide }), decide.decision === "accepted" ? "Accepted. Contract scope updated." : "Rejection recorded")}>Record decision</button>
              </div>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

/* ───────── Completion ───────── */

export function CompletionTab({ projectId, session, status }: { projectId: string; session: Session; status: string }) {
  const c = useLoad<any>(() => api(`/api/projects/${projectId}/completion`), [projectId]);
  const [ack, setAck] = useState(false);
  const [note, setNote] = useState("");
  const { busy, run } = useAction();
  if (c.error) return <ErrorBanner error={c.error} retry={c.reload} />;
  if (!c.data) return <Loading />;
  const d = c.data;
  const blocking: string[] = status === "completed" ? [] : d.blocking;
  const warnings: string[] = status === "completed" ? [] : d.warnings;
  return (
    <Section title="Project completion" note="Completing locks the financial reconciliation as a snapshot. Everything must be approved, billed and closed first.">
      {blocking.length === 0 ? <p className="text-sm text-forest">No blocking items.</p> : (
        <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-alert">{blocking.map((b) => <li key={b}>{b}</li>)}</ul>
      )}
      {warnings.length > 0 && <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-amber">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      {status === "completed" && <p className="text-sm text-ink-2">This project is completed.</p>}
      {session.membership!.isOwner && status !== "completed" && (
        <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Completion note"><input className="field" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <button className="btn-primary" disabled={busy || blocking.length > 0 || (warnings.length > 0 && !ack)} onClick={async () => (await run(() => api(`/api/projects/${projectId}/complete`, { body: { note, acknowledgeWarnings: ack } }))) !== undefined && (toast("Project completed; reconciliation saved"), c.reload())}>Complete project</button>
          {warnings.length > 0 && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I've reviewed the warnings above</label>}
        </div>
      )}
      {status === "completed" && <div className="mt-3"><PdfButtons path={`/api/projects/${projectId}/reconciliation/pdf`} label="Reconciliation PDF" /></div>}
    </Section>
  );
}
