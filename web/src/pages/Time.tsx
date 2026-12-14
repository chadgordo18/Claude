import { useEffect, useState } from "react";
import { formatHours } from "@domain/money";
import { api, getSandboxUser } from "../api";
import type { Session } from "../App";
import { Field, PHI_WARNING, ProjectSelect, Section, Table, Tabs, Upload, centsOf, chOf, day, money, today, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, Modal, PageHeader, STATUS_TONE, toast, useLoad, useQuery } from "../ui";

const CATEGORIES = ["travel", "mileage", "samples", "printing", "shipping", "supplies", "meals", "software", "subcontractor", "merchandise", "other"];

export function TimePage({ session }: { session: Session }) {
  const q = useQuery();
  const m = session.membership!;
  const canApprove = m.canSeeCosts || m.canManageDesign;
  const tab = q.get("tab") ?? "mine";
  return (
    <>
      <PageHeader eyebrow="Work" title="Time & Expenses" />
      <Tabs
        base="time"
        active={tab}
        tabs={[
          { key: "mine", label: "My time" },
          { key: "approvals", label: "Approvals", hidden: !canApprove },
          { key: "expenses", label: "Expenses" },
        ]}
      />
      {tab === "mine" && <MyTime />}
      {tab === "approvals" && canApprove && <Approvals />}
      {tab === "expenses" && <Expenses session={session} />}
    </>
  );
}

/* ───────── Timer and my entries ───────── */

function elapsed(e: any, skewMs: number) {
  const seg = e.segment_started_at ? Math.max(0, (Date.now() + skewMs - new Date(e.segment_started_at).getTime()) / 1000) : 0;
  const s = Math.floor(Number(e.accrued_seconds ?? 0) + seg);
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function MyTime() {
  const list = useLoad<{ entries: any[]; running: any }>(() => api("/api/time?scope=mine"), []);
  const [, tick] = useState(0);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [edit, setEdit] = useState<any | null>(null);
  const { busy, run } = useAction();
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const { entries, running } = list.data;
  const skew = running?.server_now ? new Date(running.server_now).getTime() - Date.now() : 0;
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    if ((await run(fn)) !== undefined) {
      toast(msg);
      setSel(new Set());
      list.reload();
    }
  };
  const editable = (e: any) => ["draft", "rejected"].includes(e.status);
  return (
    <>
      <Section title="Timer" note="Times are recorded to the second. Billable hours use the studio's rounding rule; paid hours are never rounded down.">
        {running ? (
          <div className="flex flex-wrap items-center gap-4">
            <div className="h-serif num text-3xl" aria-live="polite">{elapsed(running, skew)}</div>
            <div className="text-sm">
              <div className="font-medium">{running.project_name}</div>
              <div className="text-xs text-ink-2">{running.description || "No description"} {running.segment_started_at ? "" : "· paused"}</div>
            </div>
            <div className="ml-auto flex gap-2">
              {running.segment_started_at ? (
                <button className="btn" disabled={busy} onClick={() => act(() => api(`/api/time/${running.id}/pause`, { body: {} }), "Paused")}>Pause</button>
              ) : (
                <button className="btn" disabled={busy} onClick={() => act(() => api(`/api/time/${running.id}/resume`, { body: {} }), "Resumed")}>Resume</button>
              )}
              <button className="btn-primary" disabled={busy} onClick={() => act(() => api(`/api/time/${running.id}/stop`, { body: {} }), "Timer stopped and saved as a draft")}>Stop</button>
            </div>
          </div>
        ) : (
          <TimerStart onStarted={list.reload} />
        )}
      </Section>

      <Section
        title="My entries"
        note="Drafts can be edited. Submit them for approval; approved time becomes billable or counts toward fixed-fee actuals."
        actions={
          <>
            <button className="btn" onClick={() => setEdit({})}>Log time</button>
            <button className="btn-primary" disabled={busy || sel.size === 0} onClick={() => act(() => api("/api/time/submit", { body: { ids: [...sel] } }), "Submitted for approval")}>
              Submit selected ({sel.size})
            </button>
          </>
        }
      >
        <Table
          rows={entries.filter((e) => e.status !== "running")}
          rowKey={(e) => e.id}
          empty="No time logged yet."
          cols={[
            {
              h: <span className="sr-only">Select</span>,
              c: (e) =>
                editable(e) ? (
                  <input
                    type="checkbox"
                    aria-label={`Select entry ${day(e.work_date)}`}
                    checked={sel.has(e.id)}
                    onChange={(x) => {
                      const n = new Set(sel);
                      x.target.checked ? n.add(e.id) : n.delete(e.id);
                      setSel(n);
                    }}
                  />
                ) : null,
            },
            { h: "Date", c: (e) => day(e.work_date) },
            { h: "Project", c: (e) => <>{e.project_name}{e.task_name && <span className="block text-xs text-ink-2">{e.task_name}</span>}</> },
            { h: "Description", c: (e) => <>{e.description}{e.rejection_reason && <span className="block text-xs text-alert">Rejected: {e.rejection_reason}</span>}</> },
            { h: "Hours", num: true, c: (e) => formatHours(Number(e.duration_ch ?? 0)) },
            { h: "Billable", num: true, c: (e) => (e.billable ? formatHours(Number(e.billable_ch ?? 0)) : "—") },
            { h: "Status", c: (e) => <Badge tone={STATUS_TONE[e.status]}>{e.invoiced ? "invoiced" : e.status}</Badge> },
            {
              h: "",
              c: (e) =>
                editable(e) ? (
                  <span className="flex gap-1">
                    <button className="btn-ghost" onClick={() => setEdit(e)}>Edit</button>
                    <button className="btn-ghost" disabled={busy} onClick={() => confirm("Delete this entry?") && act(() => api(`/api/time/${e.id}`, { method: "DELETE" }), "Deleted")}>Delete</button>
                  </span>
                ) : null,
            },
          ]}
        />
      </Section>
      {edit && <EntryModal entry={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), list.reload())} />}
    </>
  );
}

function TimerStart({ onStarted }: { onStarted: () => void }) {
  const [projectId, setProjectId] = useState("");
  const [description, setDescription] = useState("");
  const [billable, setBillable] = useState(true);
  const { busy, run } = useAction();
  return (
    <form
      className="grid items-end gap-3 sm:grid-cols-[1fr_1.4fr_auto_auto]"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api("/api/time/timer", { body: { projectId, description, billable } }))) {
          toast("Timer started");
          onStarted();
        }
      }}
    >
      <ProjectSelect openForWork value={projectId} onChange={setProjectId} />
      <Field label="What are you working on?"><input className="field" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <label className="flex items-center gap-1.5 pb-2 text-sm"><input type="checkbox" checked={billable} onChange={(e) => setBillable(e.target.checked)} /> Billable</label>
      <button className="btn-primary" disabled={busy || !projectId}>Start timer</button>
    </form>
  );
}

function EntryModal({ entry, onClose, onSaved }: { entry: any; onClose: () => void; onSaved: () => void }) {
  const isNew = !entry.id;
  const [f, setF] = useState({
    projectId: entry.project_id ?? "",
    workDate: entry.work_date ? day(entry.work_date) : today(),
    hours: entry.duration_ch ? formatHours(Number(entry.duration_ch)) : "",
    description: entry.description ?? "",
    billable: entry.billable ?? true,
  });
  const { busy, run } = useAction();
  const ch = chOf(f.hours);
  return (
    <Modal title={isNew ? "Log time" : "Edit time entry"} onClose={onClose}>
      <form
        className="grid grid-cols-2 gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = { projectId: f.projectId, workDate: f.workDate, durationCh: ch, description: f.description, billable: f.billable };
          const r = await run(() => (isNew ? api("/api/time", { body }) : api(`/api/time/${entry.id}`, { method: "PUT", body })));
          if (r) {
            toast("Saved as draft");
            onSaved();
          }
        }}
      >
        <div className="col-span-2"><ProjectSelect openForWork value={f.projectId} onChange={(v) => setF({ ...f, projectId: v })} /></div>
        <Field label="Date"><input type="date" className="field" max={today()} value={f.workDate} onChange={(e) => setF({ ...f, workDate: e.target.value })} required /></Field>
        <Field label="Hours (e.g. 1.5)">
          <input className="field num" inputMode="decimal" value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })} required aria-invalid={!!f.hours && ch === null} />
        </Field>
        <Field label="Description" wide><textarea className="field" rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <label className="col-span-2 flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.billable} onChange={(e) => setF({ ...f, billable: e.target.checked })} /> Billable to the client</label>
        <p className="col-span-2 text-xs text-ink-2">{PHI_WARNING}</p>
        <div className="col-span-2 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.projectId || !ch}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

/* ───────── Approvals ───────── */

function Approvals() {
  const list = useLoad<{ entries: any[] }>(() => api("/api/time?scope=approvals"), []);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState("");
  const { busy, run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const decide = async (decision: "approved" | "rejected") => {
    if ((await run(() => api("/api/time/decide", { body: { ids: [...sel], decision, reason } }))) !== undefined) {
      toast(decision === "approved" ? "Approved" : "Returned for correction");
      setSel(new Set());
      setReason("");
      list.reload();
    }
  };
  const rows = list.data.entries;
  return (
    <Section
      title="Submitted time"
      note="Approving time does not invoice the client or pay anyone. It makes the time available for billing and actuals."
      actions={
        <>
          <input className="field-sm w-56" placeholder="Reason (required to reject)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Rejection reason" />
          <button className="btn" disabled={busy || !sel.size || !reason.trim()} onClick={() => decide("rejected")}>Reject</button>
          <button className="btn-primary" disabled={busy || !sel.size} onClick={() => decide("approved")}>Approve ({sel.size})</button>
        </>
      }
    >
      <label className="mb-2 flex items-center gap-1.5 text-xs text-ink-2">
        <input type="checkbox" checked={rows.length > 0 && sel.size === rows.length} onChange={(e) => setSel(new Set(e.target.checked ? rows.map((r) => r.id) : []))} /> Select all
      </label>
      <Table
        rows={rows}
        rowKey={(e) => e.id}
        empty="Nothing waiting for approval."
        cols={[
          {
            h: "",
            c: (e) => (
              <input
                type="checkbox"
                aria-label={`Select ${e.member_name} ${day(e.work_date)}`}
                checked={sel.has(e.id)}
                onChange={(x) => {
                  const n = new Set(sel);
                  x.target.checked ? n.add(e.id) : n.delete(e.id);
                  setSel(n);
                }}
              />
            ),
          },
          { h: "Person", c: (e) => e.member_name },
          { h: "Date", c: (e) => day(e.work_date) },
          { h: "Project", c: (e) => e.project_name },
          { h: "Description", c: (e) => e.description },
          { h: "Hours", num: true, c: (e) => formatHours(Number(e.duration_ch ?? 0)) },
          { h: "Billable", num: true, c: (e) => (e.billable ? formatHours(Number(e.billable_ch ?? 0)) : "non-billable") },
        ]}
      />
    </Section>
  );
}

/* ───────── Expenses ───────── */

function Expenses({ session }: { session: Session }) {
  const fin = session.membership!.canSeeCosts;
  const list = useLoad<any[]>(() => api(`/api/expenses?scope=${fin ? "all" : "mine"}`), []);
  const [adding, setAdding] = useState(false);
  const { busy, run } = useAction();
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  if (!list.data) return <Loading />;
  const decide = async (id: string, decision: "approved" | "rejected") => {
    const reason = decision === "rejected" ? prompt("Reason for rejecting this expense?") ?? "" : "";
    if (decision === "rejected" && !reason.trim()) return;
    if ((await run(() => api(`/api/expenses/${id}/decide`, { body: { decision, reason } }))) !== undefined) {
      toast(decision === "approved" ? "Expense approved (recorded as a cost; nothing is paid)" : "Expense rejected");
      list.reload();
    }
  };
  return (
    <Section
      title={fin ? "All expenses" : "My expenses"}
      note="Approving an expense records a project cost. It never reimburses anyone or bills the client by itself."
      actions={<button className="btn-primary" onClick={() => setAdding(true)}>New expense</button>}
    >
      <Table
        rows={list.data}
        rowKey={(e) => e.id}
        empty="No expenses yet."
        cols={[
          { h: "Date", c: (e) => day(e.incurred_on) },
          ...(fin ? [{ h: "Person", c: (e: any) => e.member_name ?? "—" }] : []),
          { h: "Project", c: (e) => e.project_name },
          { h: "Description", c: (e) => <>{e.description}<span className="block text-xs text-ink-2">{e.category}{e.vendor_name ? ` · ${e.vendor_name}` : ""}</span></> },
          { h: "Receipt", c: (e) => (e.receipt_attachment_id ? <a className="underline" href={`/api/attachments/${e.receipt_attachment_id}`} onClick={(x) => (x.preventDefault(), openAttachment(e.receipt_attachment_id))}>{e.receipt_name ?? "view"}</a> : "—") },
          { h: "Amount", num: true, c: (e) => money(e.amount_cents) },
          { h: "Status", c: (e) => <Badge tone={STATUS_TONE[e.status]}>{e.invoiced ? "invoiced" : e.status}</Badge> },
          ...(fin
            ? [
                {
                  h: "",
                  c: (e: any) =>
                    e.status === "submitted" ? (
                      <span className="flex gap-1">
                        <button className="btn-ghost" disabled={busy} onClick={() => decide(e.id, "approved")}>Approve</button>
                        <button className="btn-ghost" disabled={busy} onClick={() => decide(e.id, "rejected")}>Reject</button>
                      </span>
                    ) : null,
                },
              ]
            : []),
        ]}
      />
      {adding && <ExpenseModal fin={fin} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), list.reload())} />}
    </Section>
  );
}

async function openAttachment(id: string) {
  const u = getSandboxUser();
  const res = await fetch(`/api/attachments/${id}`, { headers: u ? { "x-ow-user": u } : {} });
  if (!res.ok) return toast("Could not open the file", "error");
  window.open(URL.createObjectURL(await res.blob()), "_blank", "noopener");
}

function ExpenseModal({ fin, onClose, onSaved }: { fin: boolean; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ projectId: "", category: "samples", description: "", amount: "", incurredOn: today(), reimbursable: false, markup: "" });
  const [receipt, setReceipt] = useState<string | null>(null);
  const { busy, run } = useAction();
  const cents = centsOf(f.amount);
  return (
    <Modal title="New expense" onClose={onClose}>
      <form
        className="grid grid-cols-2 gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const markupPpm = fin && f.markup.trim() ? Math.round(Number(f.markup) * 10_000) : 0;
          const body = { projectId: f.projectId, category: f.category, description: f.description, amountCents: cents, incurredOn: f.incurredOn, reimbursable: f.reimbursable, markupPpm, receiptAttachmentId: receipt };
          if (await run(() => api("/api/expenses", { body }))) {
            toast("Expense submitted for approval");
            onSaved();
          }
        }}
      >
        <div className="col-span-2"><ProjectSelect openForWork value={f.projectId} onChange={(v) => setF({ ...f, projectId: v })} /></div>
        <Field label="Category">
          <select className="field" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
            {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Date"><input type="date" className="field" value={f.incurredOn} onChange={(e) => setF({ ...f, incurredOn: e.target.value })} /></Field>
        <Field label="Description" wide><input className="field" required value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Amount"><input className="field num" inputMode="decimal" placeholder="$" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} aria-invalid={!!f.amount && cents === null} /></Field>
        {fin ? (
          <Field label="Markup % (internal)"><input className="field num" inputMode="decimal" value={f.markup} onChange={(e) => setF({ ...f, markup: e.target.value })} /></Field>
        ) : <div />}
        <label className="col-span-2 flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.reimbursable} onChange={(e) => setF({ ...f, reimbursable: e.target.checked })} /> I paid personally and need reimbursement</label>
        <div className="col-span-2">
          <span className="label">Receipt</span>
          <Upload entity="pending" onUploaded={(a) => setReceipt(a.id)} />
        </div>
        <div className="col-span-2 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.projectId || !cents}>Submit expense</button>
        </div>
      </form>
    </Modal>
  );
}
