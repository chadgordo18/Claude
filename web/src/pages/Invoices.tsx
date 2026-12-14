import { useState } from "react";
import { formatHours } from "@domain/money";
import { api } from "../api";
import { Field, PdfButtons, ProjectSelect, Section, Table, Tabs, centsOf, day, money, today, useAction } from "../kit";
import { Badge, Empty, ErrorBanner, Loading, Modal, PageHeader, STATUS_TONE, go, toast, useLoad, useQuery } from "../ui";

const METHODS = ["bank_transfer", "check", "card_via_provider", "cash", "other"];
const label = (s: string) => s.replace(/_/g, " ");

export function InvoicesPage({ id }: { id?: string }) {
  const q = useQuery();
  if (id) return <InvoiceDetail id={id} />;
  const tab = q.get("tab") ?? "invoices";
  return (
    <>
      <PageHeader eyebrow="Billing" title="Invoices & Payments">
        <a className="btn-primary" href="#/invoices?tab=new">New invoice</a>
      </PageHeader>
      <Tabs
        base="invoices"
        active={tab}
        tabs={[
          { key: "invoices", label: "Invoices" },
          { key: "new", label: "Generate" },
          { key: "receivables", label: "Receivables" },
          { key: "payments", label: "Payments & credits" },
        ]}
      />
      {tab === "invoices" && <InvoiceList />}
      {tab === "new" && <Generate initialProject={q.get("project") ?? ""} />}
      {tab === "receivables" && <Receivables />}
      {tab === "payments" && <Payments />}
    </>
  );
}

function InvoiceList() {
  const [status, setStatus] = useState("");
  const list = useLoad<any[]>(() => api(`/api/invoices${status ? `?status=${status}` : ""}`), [status]);
  if (list.error) return <ErrorBanner error={list.error} retry={list.reload} />;
  return (
    <Section
      title="Invoices"
      actions={
        <select className="field-sm" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="">All statuses</option>
          {["draft", "issued", "partially_paid", "overdue", "paid", "void"].map((s) => <option key={s} value={s}>{label(s)}</option>)}
        </select>
      }
    >
      {!list.data ? <Loading /> : (
        <Table
          rows={list.data}
          rowKey={(r) => r.id}
          empty="No invoices yet. Generate one from a project's approved billable items."
          cols={[
            { h: "Number", c: (r) => <a className="font-medium underline-offset-2 hover:underline" href={`#/invoices/${r.id}`}>{r.number ?? "Draft"}</a> },
            { h: "Client · project", c: (r) => <>{r.client_name}<span className="block text-xs text-ink-2">{r.project_name}</span></> },
            { h: "Kind", c: (r) => label(r.kind ?? "") },
            { h: "Issued", c: (r) => day(r.issue_date) },
            { h: "Due", c: (r) => <>{day(r.due_date)}{r.aging && r.aging !== "current" && <span className="block text-xs text-alert">{r.aging} days late</span>}</> },
            { h: "Total", num: true, c: (r) => money(r.total_cents) },
            { h: "Balance", num: true, c: (r) => money(r.balance_cents) },
            { h: "Status", c: (r) => <Badge tone={STATUS_TONE[r.status]}>{label(r.status)}</Badge> },
          ]}
        />
      )}
    </Section>
  );
}

/* ───────── Generate from billables ───────── */

function Generate({ initialProject }: { initialProject: string }) {
  const [projectId, setProjectId] = useState(initialProject);
  return (
    <>
      <Section title="Generate an invoice" note="Pick approved, unbilled items. This creates a draft only; nothing is sent to the client until you issue it.">
        <div className="max-w-md"><ProjectSelect value={projectId} onChange={setProjectId} /></div>
      </Section>
      {projectId && <Billables projectId={projectId} key={projectId} />}
    </>
  );
}

function Billables({ projectId }: { projectId: string }) {
  const b = useLoad<any>(() => api(`/api/projects/${projectId}/billables`), [projectId]);
  const [sel, setSel] = useState<Record<string, Set<string>>>({ ms: new Set(), time: new Set(), ret: new Set(), exp: new Set(), co: new Set() });
  const [detailMode, setDetailMode] = useState<"summary" | "entries">("summary");
  const [notes, setNotes] = useState("");
  const [key] = useState(() => `ui:${crypto.randomUUID()}`);
  const { busy, run } = useAction();
  if (b.error) return <ErrorBanner error={b.error} retry={b.reload} />;
  if (!b.data) return <Loading />;
  const d = b.data;
  const toggle = (group: string, id: string) => {
    const n = new Set(sel[group]);
    n.has(id) ? n.delete(id) : n.add(id);
    setSel({ ...sel, [group]: n });
  };
  const box = (group: string, id: string, name: string) => <input type="checkbox" aria-label={`Include ${name}`} checked={sel[group]!.has(id)} onChange={() => toggle(group, id)} />;
  const count = Object.values(sel).reduce((a, s) => a + s.size, 0);
  const openMs = d.milestones.filter((m: any) => !m.claimed && m.status !== "cancelled");
  const nothing = !openMs.length && !d.time.length && !d.retainers.length && !d.expenses.length && !d.changeOrderLines.length;
  const generate = async () => {
    const r = await run(() =>
      api<{ invoiceId: string; overCap: any[]; blocking: string[] }>(`/api/projects/${projectId}/invoices`, {
        body: {
          idempotencyKey: key,
          milestoneIds: [...sel.ms!], timeContractLineIds: [...sel.time!], retainerKeys: [...sel.ret!], expenseIds: [...sel.exp!], changeOrderLineIds: [...sel.co!],
          detailMode, notes,
        },
      }),
    );
    if (r) {
      toast(r.blocking?.length ? "Draft created. Resolve the flagged items before issuing." : "Draft invoice created");
      go(`invoices/${r.invoiceId}`);
    }
  };
  if (nothing) return <Empty title="Nothing to bill">No ready milestones, approved unbilled time, retainer months, approved expenses or accepted change orders on this project.</Empty>;
  return (
    <Section
      title="Billable items"
      actions={<button className="btn-primary" disabled={busy || count === 0} onClick={generate}>Create draft ({count})</button>}
    >
      {d.overCap?.length > 0 && (
        <p className="mb-3 rounded-md bg-[#f3e6c8] px-3 py-2 text-xs text-amber" role="alert">
          Some approved time exceeds a not-to-exceed cap and will not be billed: {d.overCap.map((o: any) => `${o.label} (${formatHours(o.overCapCh)} h over)`).join(", ")}. A change order is required to bill it.
        </p>
      )}
      {d.untracedTime?.n > 0 && <p className="mb-3 text-xs text-ink-2">{d.untracedTime.n} approved billable entries ({formatHours(d.untracedTime.ch)} h) aren't linked to an hourly contract line and can't be billed until they are.</p>}
      <div className="space-y-5">
        {openMs.length > 0 && (
          <Table
            rows={openMs}
            rowKey={(r: any) => r.id}
            empty=""
            cols={[
              { h: "", c: (r: any) => (r.status === "ready" ? box("ms", r.id, r.label) : null) },
              { h: "Milestone", c: (r: any) => <>{r.label}<span className="block text-xs text-ink-2">{r.trigger_text}</span></> },
              { h: "Status", c: (r: any) => <Badge tone={r.status === "ready" ? "good" : "neutral"}>{r.status}</Badge> },
              { h: "Amount", num: true, c: (r: any) => money(r.bill_amount_cents || r.amount_cents) },
            ]}
          />
        )}
        {d.time.length > 0 && (
          <Table
            rows={d.time}
            rowKey={(r: any) => r.contractLineId}
            empty=""
            cols={[
              { h: "", c: (r: any) => box("time", r.contractLineId, r.description) },
              { h: "Hourly time", c: (r: any) => <>{r.description}<span className="block text-xs text-ink-2">{r.entries} approved entries</span></> },
              { h: "Hours", num: true, c: (r: any) => formatHours(r.quantityCh ?? 0) },
              { h: "Amount", num: true, c: (r: any) => money(r.amountCents) },
            ]}
          />
        )}
        {d.retainers.length > 0 && (
          <Table rows={d.retainers} rowKey={(r: any) => r.claim.key} empty="" cols={[
            { h: "", c: (r: any) => box("ret", r.claim.key, r.description) },
            { h: "Retainer", c: (r: any) => r.description },
            { h: "Amount", num: true, c: (r: any) => money(r.amountCents) },
          ]} />
        )}
        {d.expenses.length > 0 && (
          <Table rows={d.expenses} rowKey={(r: any) => r.expenseId} empty="" cols={[
            { h: "", c: (r: any) => box("exp", r.expenseId, r.description) },
            { h: "Expense", c: (r: any) => r.description },
            { h: "Amount", num: true, c: (r: any) => money(r.amountCents) },
          ]} />
        )}
        {d.changeOrderLines.length > 0 && (
          <Table rows={d.changeOrderLines} rowKey={(r: any) => r.claim.key} empty="" cols={[
            { h: "", c: (r: any) => box("co", r.claim.key, r.description) },
            { h: "Change order", c: (r: any) => r.description },
            { h: "Amount", num: true, c: (r: any) => money(r.amountCents) },
          ]} />
        )}
      </div>
      <div className="mt-5 grid gap-3 sm:grid-cols-[200px_1fr]">
        <Field label="Time detail">
          <select className="field" value={detailMode} onChange={(e) => setDetailMode(e.target.value as "summary")}>
            <option value="summary">Summary by line</option>
            <option value="entries">Itemized entries</option>
          </select>
        </Field>
        <Field label="Notes to client"><input className="field" value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      </div>
    </Section>
  );
}

/* ───────── Invoice detail ───────── */

function InvoiceDetail({ id }: { id: string }) {
  const inv = useLoad<any>(() => api(`/api/invoices/${id}`), [id]);
  const [pay, setPay] = useState(false);
  const { busy, run } = useAction();
  if (inv.error) return <ErrorBanner error={inv.error} retry={inv.reload} />;
  if (!inv.data) return <Loading />;
  const i = inv.data;
  const draft = i.status === "draft";
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    if ((await run(fn)) !== undefined) {
      toast(msg);
      inv.reload();
    }
  };
  return (
    <>
      <PageHeader eyebrow={`${i.context?.client_name} · ${i.context?.project_name}`} title={i.number ?? "Draft invoice"}>
        <Badge tone={STATUS_TONE[i.status]}>{label(i.status)}</Badge>
        <PdfButtons path={`/api/invoices/${id}/pdf`} label="Invoice PDF" />
        {draft && (
          <>
            <button className="btn" disabled={busy} onClick={() => confirm("Delete this draft? Its items return to the billable list.") && run(() => api(`/api/invoices/${id}`, { method: "DELETE" })).then((r) => r !== undefined && go("invoices"))}>Delete draft</button>
            <button className="btn-primary" disabled={busy} onClick={() => confirm("Issue this invoice? It becomes a locked financial record. Nothing is emailed automatically.") && act(() => api(`/api/invoices/${id}/issue`, { body: {} }), "Issued")}>Issue</button>
          </>
        )}
        {["issued", "partially_paid", "overdue"].includes(i.status) && <button className="btn-primary" onClick={() => setPay(true)}>Record payment</button>}
        {!draft && i.status !== "void" && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              const reason = prompt("Reason for voiding (kept in the audit log)?");
              if (reason && reason.trim().length >= 3) act(() => api(`/api/invoices/${id}/void`, { body: { reason } }), "Voided");
            }}
          >
            Void
          </button>
        )}
      </PageHeader>
      <div className="grid gap-5 xl:grid-cols-[1fr_300px]">
        <Section title="Lines" note={draft ? "Remove lines to return their items to the billable list. Issued invoices can only be corrected with a credit note or a void." : undefined}>
          <InvoiceLines lines={i.lines} draft={draft} busy={busy} remove={(lineId) => act(() => api(`/api/invoices/${id}`, { method: "PUT", body: { removeLineIds: [lineId] } }), "Line removed")} />
          {i.notes && <p className="mt-3 text-sm text-ink-2">{i.notes}</p>}
        </Section>
        <aside className="card h-fit p-5 text-sm">
          <dl className="space-y-1.5">
            {[
              ["Subtotal", money(i.subtotal_cents)],
              [`Tax${i.tax_jurisdiction ? ` (${i.tax_jurisdiction})` : ""}`, money(i.tax_cents)],
              ["Total", money(i.total_cents)],
              ["Paid", money(i.paid_cents)],
              ["Balance due", money(i.balance_cents)],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between"><dt className="text-ink-2">{k}</dt><dd className="num font-medium">{v}</dd></div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-ink-2">Issued {day(i.issue_date)} · due {day(i.due_date)}</p>
          {i.payments?.length > 0 && (
            <>
              <h3 className="label mt-4">Applied</h3>
              <ul className="space-y-1">
                {i.payments.map((p: any, n: number) => <li key={n} className="flex justify-between text-xs"><span>{label(p.method)} {p.reference}</span><span className="num">{money(p.amount_cents)}</span></li>)}
              </ul>
            </>
          )}
        </aside>
      </div>
      {pay && <PaymentModal clientId={i.client_id} projectId={i.project_id} invoice={i} onClose={() => setPay(false)} onSaved={() => (setPay(false), inv.reload())} />}
    </>
  );
}

/** Milestone lines are split across contract lines for tracking; show them grouped, with detail on demand. */
function InvoiceLines({ lines, draft, busy, remove }: { lines: any[]; draft: boolean; busy: boolean; remove: (id: string) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const groups: { key: string; title: string; lines: any[] }[] = [];
  for (const l of lines) {
    const key = l.milestone_label ? `ms:${l.milestone_label}` : `line:${l.id}`;
    const g = groups.find((x) => x.key === key);
    if (g) g.lines.push(l);
    else groups.push({ key, title: l.milestone_label ?? l.description, lines: [l] });
  }
  if (!lines.length) return <p className="text-sm text-ink-2">No lines.</p>;
  const sum = (ls: any[], k: string) => ls.reduce((a, l) => a + Number(l[k] ?? 0), 0);
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-sage-light text-left text-[11px] tracking-wider text-sage uppercase">
          <th className="px-2 py-1.5 font-semibold">Description</th>
          <th className="px-2 py-1.5 text-right font-semibold">Hours</th>
          <th className="px-2 py-1.5 text-right font-semibold">Tax</th>
          <th className="px-2 py-1.5 text-right font-semibold">Amount</th>
          {draft && <th />}
        </tr>
      </thead>
      <tbody className="divide-y divide-sage-light">
        {groups.map((g) => {
          const grouped = g.lines.length > 1;
          const expanded = open.has(g.key);
          const l0 = g.lines[0];
          return [
            <tr key={g.key}>
              <td className="px-2 py-1.5">
                {grouped ? (
                  <button className="text-left hover:underline" aria-expanded={expanded} onClick={() => setOpen((s) => { const n = new Set(s); n.has(g.key) ? n.delete(g.key) : n.add(g.key); return n; })}>
                    <span className="font-medium">{g.title}</span>
                    <span className="block text-xs text-ink-2">{expanded ? "Hide" : "Show"} {g.lines.length} contract lines</span>
                  </button>
                ) : (
                  <>{l0.description}<span className="block text-xs text-ink-2">{[l0.milestone_label, l0.room_name, l0.period_label].filter(Boolean).join(" · ")}</span></>
                )}
              </td>
              <td className="num px-2 py-1.5 text-right">{sum(g.lines, "quantity_ch") ? formatHours(sum(g.lines, "quantity_ch")) : ""}</td>
              <td className="num px-2 py-1.5 text-right">{sum(g.lines, "tax_cents") ? money(sum(g.lines, "tax_cents")) : "—"}</td>
              <td className="num px-2 py-1.5 text-right font-medium">{money(sum(g.lines, "amount_cents"))}</td>
              {draft && <td className="px-2 py-1.5"><button className="btn-ghost" disabled={busy} onClick={() => remove(l0.id)}>Remove</button></td>}
            </tr>,
            ...(grouped && expanded
              ? g.lines.map((l) => (
                  <tr key={l.id} className="text-xs text-ink-2">
                    <td className="py-1 pr-2 pl-6">{l.description}{l.room_name ? ` · ${l.room_name}` : ""}</td>
                    <td />
                    <td className="num px-2 py-1 text-right">{l.tax_cents ? money(l.tax_cents) : ""}</td>
                    <td className="num px-2 py-1 text-right">{money(l.amount_cents)}</td>
                    {draft && <td />}
                  </tr>
                ))
              : []),
          ];
        })}
      </tbody>
    </table>
  );
}

/* ───────── Payments ───────── */

function PaymentModal({ clientId, projectId, invoice, onClose, onSaved }: { clientId?: string; projectId?: string; invoice?: any; onClose: () => void; onSaved: () => void }) {
  const clients = useLoad<any[]>(() => api("/api/clients"), []);
  const [f, setF] = useState({ clientId: clientId ?? "", receivedOn: today(), method: "bank_transfer", reference: "", amount: invoice ? (invoice.balance_cents / 100).toFixed(2) : "", isDeposit: false, note: "" });
  const { busy, run } = useAction();
  const cents = centsOf(f.amount);
  return (
    <Modal title="Record a payment received" onClose={onClose}>
      <form
        className="grid grid-cols-2 gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const allocations = invoice && cents ? [{ invoiceId: invoice.id, amountCents: Math.min(cents, invoice.balance_cents) }] : [];
          const r = await run(() => api("/api/payments", { body: { clientId: f.clientId, projectId: projectId ?? null, receivedOn: f.receivedOn, method: f.method, reference: f.reference, amountCents: cents, isDeposit: f.isDeposit, note: f.note, allocations } }));
          if (r) {
            toast(invoice && cents! > invoice.balance_cents ? "Payment recorded; the excess is held on account" : "Payment recorded");
            onSaved();
          }
        }}
      >
        {!clientId && (
          <Field label="Client" wide>
            <select className="field" required value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })}>
              <option value="">Choose…</option>
              {(clients.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
        )}
        <Field label="Amount"><input className="field num" required inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Received on"><input type="date" className="field" value={f.receivedOn} onChange={(e) => setF({ ...f, receivedOn: e.target.value })} /></Field>
        <Field label="Method">
          <select className="field" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{METHODS.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
        </Field>
        <Field label="Reference (never a card number)"><input className="field" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></Field>
        <Field label="Note" wide><input className="field" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        {!invoice && <label className="col-span-2 flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.isDeposit} onChange={(e) => setF({ ...f, isDeposit: e.target.checked })} /> Deposit / retainer held on account</label>}
        <p className="col-span-2 text-xs text-ink-2">This records money already received. It does not charge a card or move funds. Card details are never stored.</p>
        <div className="col-span-2 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !cents || !f.clientId}>Record payment</button>
        </div>
      </form>
    </Modal>
  );
}

function Receivables() {
  const r = useLoad<any>(() => api("/api/receivables"), []);
  const [month, setMonth] = useState(today().slice(0, 7));
  if (r.error) return <ErrorBanner error={r.error} retry={r.reload} />;
  if (!r.data) return <Loading />;
  const d = r.data;
  const clients = [...new Map(d.items.map((i: any) => [i.client_id, i.client_name])).entries()] as [string, string][];
  return (
    <>
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        {[["Outstanding", d.totalCents], ...Object.entries(d.buckets).map(([k, v]) => [k === "current" ? "Not yet due" : `${k} days`, v]), ["Unapplied funds", d.unappliedCents]].map(([k, v]) => (
          <div key={k as string} className="card p-3">
            <div className="text-[11px] font-semibold tracking-wider text-sage uppercase">{k as string}</div>
            <div className="num mt-1 text-lg">{money(v, false)}</div>
          </div>
        ))}
      </div>
      <Section title="Open invoices" note={`Deposits held on account: ${money(d.depositsHeldCents)}`}>
        <Table
          rows={d.items}
          rowKey={(x: any) => x.id}
          empty="No open receivables."
          cols={[
            { h: "Invoice", c: (x: any) => <a className="underline-offset-2 hover:underline" href={`#/invoices/${x.id}`}>{x.number}</a> },
            { h: "Client", c: (x: any) => x.client_name },
            { h: "Project", c: (x: any) => x.project_name },
            { h: "Due", c: (x: any) => day(x.due_date) },
            { h: "Aging", c: (x: any) => <Badge tone={x.aging === "current" ? "neutral" : "bad"}>{x.aging}</Badge> },
            { h: "Balance", num: true, c: (x: any) => money(x.balance_cents) },
          ]}
        />
      </Section>
      <Section title="Client statements" actions={<input type="month" className="field-sm" value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Statement month" />}>
        {clients.length === 0 ? <p className="text-sm text-ink-2">Statements are listed for clients with open balances.</p> : (
          <ul className="divide-y divide-sage-light text-sm">
            {clients.map(([id, name]) => (
              <li key={id} className="flex items-center justify-between py-2">{name}<PdfButtons path={`/api/clients/${id}/statement/pdf?month=${month}`} label="Statement" /></li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function Payments() {
  const p = useLoad<any>(() => api("/api/payments"), []);
  const invoices = useLoad<any[]>(() => api("/api/invoices"), []);
  const [modal, setModal] = useState<null | "payment" | "credit" | { kind: "refund" | "apply"; source: any }>(null);
  if (p.error) return <ErrorBanner error={p.error} retry={p.reload} />;
  if (!p.data) return <Loading />;
  const done = () => (setModal(null), p.reload(), invoices.reload());
  const srcCols = (kind: "payment" | "credit") => [
    {
      h: "",
      c: (x: any) => (
        <span className="flex gap-1">
          {kind === "payment" && <PdfButtons path={`/api/payments/${x.id}/receipt/pdf`} label="Receipt" />}
          {x.unapplied_cents > 0 && <button className="btn-ghost" onClick={() => setModal({ kind: "apply", source: { ...x, kind } })}>Apply</button>}
          {x.unapplied_cents > 0 && <button className="btn-ghost" onClick={() => setModal({ kind: "refund", source: { ...x, kind } })}>Refund</button>}
        </span>
      ),
    },
  ];
  return (
    <>
      <Section title="Payments received" actions={<><button className="btn" onClick={() => setModal("credit")}>Issue credit note</button><button className="btn-primary" onClick={() => setModal("payment")}>Record payment</button></>}>
        <Table
          rows={p.data.payments}
          rowKey={(x: any) => x.id}
          empty="No payments recorded."
          cols={[
            { h: "Date", c: (x: any) => day(x.received_on) },
            { h: "Client", c: (x: any) => <>{x.client_name}{x.is_deposit && <Badge tone="info">deposit</Badge>}</> },
            { h: "Method", c: (x: any) => <>{label(x.method)}<span className="block text-xs text-ink-2">{x.reference}</span></> },
            { h: "Amount", num: true, c: (x: any) => money(x.amount_cents) },
            { h: "Unapplied", num: true, c: (x: any) => money(x.unapplied_cents) },
            ...srcCols("payment"),
          ]}
        />
      </Section>
      <Section title="Credit notes">
        <Table
          rows={p.data.credits}
          rowKey={(x: any) => x.id}
          empty="No credit notes."
          cols={[
            { h: "Number", c: (x: any) => x.number },
            { h: "Client", c: (x: any) => x.client_name },
            { h: "Reason", c: (x: any) => x.reason },
            { h: "Amount incl. tax", num: true, c: (x: any) => money(x.amount_cents + x.tax_cents) },
            { h: "Unapplied", num: true, c: (x: any) => money(x.unapplied_cents) },
            ...srcCols("credit"),
          ]}
        />
      </Section>
      {modal === "payment" && <PaymentModal onClose={() => setModal(null)} onSaved={done} />}
      {modal === "credit" && <CreditModal invoices={invoices.data ?? []} onClose={() => setModal(null)} onSaved={done} />}
      {modal && typeof modal === "object" && modal.kind === "apply" && <ApplyModal source={modal.source} invoices={invoices.data ?? []} onClose={() => setModal(null)} onSaved={done} />}
      {modal && typeof modal === "object" && modal.kind === "refund" && <RefundModal source={modal.source} onClose={() => setModal(null)} onSaved={done} />}
    </>
  );
}

const srcRef = (s: any) => (s.kind === "payment" ? { paymentId: s.id, creditNoteId: null } : { paymentId: null, creditNoteId: s.id });

function ApplyModal({ source, invoices, onClose, onSaved }: { source: any; invoices: any[]; onClose: () => void; onSaved: () => void }) {
  const open = invoices.filter((i) => i.client_id === source.client_id && i.balance_cents > 0 && ["issued", "partially_paid", "overdue"].includes(i.status));
  const [invoiceId, setInvoiceId] = useState(open[0]?.id ?? "");
  const inv = open.find((i) => i.id === invoiceId);
  const [amount, setAmount] = useState("");
  const { busy, run } = useAction();
  const cents = centsOf(amount) ?? (inv ? Math.min(inv.balance_cents, source.unapplied_cents) : null);
  return (
    <Modal title="Apply funds to an invoice" onClose={onClose}>
      {open.length === 0 ? <p className="text-sm text-ink-2">This client has no open invoices.</p> : (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Invoice" wide>
            <select className="field" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)}>
              {open.map((i) => <option key={i.id} value={i.id}>{i.number} · balance {money(i.balance_cents)}</option>)}
            </select>
          </Field>
          <Field label={`Amount (available ${money(source.unapplied_cents)})`}><input className="field num" inputMode="decimal" placeholder={cents ? (cents / 100).toFixed(2) : ""} value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          <div className="col-span-2 flex justify-end gap-2">
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn-primary" disabled={busy || !cents} onClick={async () => (await run(() => api("/api/allocations", { body: { ...srcRef(source), invoiceId, amountCents: cents } }))) && (toast("Applied"), onSaved())}>Apply</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function RefundModal({ source, onClose, onSaved }: { source: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ amount: (source.unapplied_cents / 100).toFixed(2), refundedOn: today(), method: "bank_transfer", reference: "", note: "" });
  const { busy, run } = useAction();
  const cents = centsOf(f.amount);
  return (
    <Modal title="Record a refund already made" onClose={onClose}>
      <p className="mb-3 text-xs text-ink-2">This records a refund you have already sent outside the system. It does not move money.</p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Amount"><input className="field num" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Refunded on"><input type="date" className="field" value={f.refundedOn} onChange={(e) => setF({ ...f, refundedOn: e.target.value })} /></Field>
        <Field label="Method"><select className="field" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{METHODS.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></Field>
        <Field label="Reference"><input className="field" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></Field>
        <Field label="Reason (required)" wide><input className="field" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !cents || f.note.trim().length < 3} onClick={async () => (await run(() => api("/api/refunds", { body: { ...srcRef(source), amountCents: cents, refundedOn: f.refundedOn, method: f.method, reference: f.reference, note: f.note } }))) && (toast("Refund recorded"), onSaved())}>Record refund</button>
        </div>
      </div>
    </Modal>
  );
}

function CreditModal({ invoices, onClose, onSaved }: { invoices: any[]; onClose: () => void; onSaved: () => void }) {
  const issued = invoices.filter((i) => !["draft", "void"].includes(i.status));
  const [f, setF] = useState({ invoiceId: issued[0]?.id ?? "", reason: "", amount: "", bucket: "goods", taxClass: "merchandise", apply: true });
  const inv = issued.find((i) => i.id === f.invoiceId);
  const { busy, run } = useAction();
  const cents = centsOf(f.amount);
  return (
    <Modal title="Issue a credit note" onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Against invoice" wide>
          <select className="field" value={f.invoiceId} onChange={(e) => setF({ ...f, invoiceId: e.target.value })}>
            {issued.map((i) => <option key={i.id} value={i.id}>{i.number} · {i.client_name} · {money(i.total_cents)}</option>)}
          </select>
        </Field>
        <Field label="Reason" wide><input className="field" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <Field label="Amount before tax"><input className="field num" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Type">
          <select className="field" value={f.bucket} onChange={(e) => setF({ ...f, bucket: e.target.value, taxClass: e.target.value === "services" ? "professional_service" : e.target.value === "pass_through" ? "reimbursable" : "merchandise" })}>
            <option value="goods">Goods</option><option value="services">Services</option><option value="pass_through">Pass-through</option>
          </select>
        </Field>
        <label className="col-span-2 flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.apply} onChange={(e) => setF({ ...f, apply: e.target.checked })} /> Apply to the invoice balance now</label>
        <p className="col-span-2 text-xs text-ink-2">Tax on the credit uses the original invoice's rate for taxable classes. Confirm tax treatment of credits with your accountant.</p>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button
            className="btn-primary"
            disabled={busy || !inv || !cents || f.reason.trim().length < 3}
            onClick={async () => {
              const r = await run(async () => {
                // Goods are credited at the invoice's own rate when that invoice taxed any goods; services and pass-through carry no tax.
                const doc = await api<any>(`/api/invoices/${inv.id}`);
                const goodsTaxed = doc.lines.some((l: any) => l.tax_cents > 0 && ["merchandise", "fabrication"].includes(l.tax_class));
                const taxRatePpm = f.bucket === "goods" && goodsTaxed ? Number(doc.tax_rate_ppm ?? 0) : 0;
                return api("/api/credit-notes", { body: { clientId: inv.client_id, projectId: inv.project_id, invoiceId: inv.id, reason: f.reason, amountCents: cents, bucket: f.bucket, taxClass: f.taxClass, taxRatePpm, applyToInvoice: f.apply } });
              });
              if (r) (toast("Credit note issued"), onSaved());
            }}
          >
            Issue credit note
          </button>
        </div>
      </div>
    </Modal>
  );
}
