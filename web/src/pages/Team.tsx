import { useState } from "react";
import { formatHours } from "@domain/money";
import { api } from "../api";
import type { Session } from "../App";
import { Field, Section, Table, centsOf, chOf, money, today, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, Modal, PageHeader, toast, useLoad } from "../ui";

const KIND_LABEL: Record<string, string> = { owner: "Owner", employee: "Employee", independent_business: "Independent business", vendor: "Vendor" };
const ROLE_CODES = ["principal", "clinical", "designer", "technical", "pm", "procurement", "junior"];
const pct = (ppm: number | null) => (ppm === null ? "—" : `${Math.round(ppm / 10_000)}%`);

export function TeamPage({ session }: { session: Session }) {
  const m = session.membership!;
  const team = useLoad<{ week: { start: string; end: string }; members: any[] }>(() => api("/api/team"), []);
  const [edit, setEdit] = useState<any | null>(null);
  const [comp, setComp] = useState<any | null>(null);
  if (team.error) return <ErrorBanner error={team.error} retry={team.reload} />;
  if (!team.data) return <Loading />;
  const { week, members } = team.data;
  return (
    <>
      <PageHeader eyebrow="People" title="Team & Contractors">{m.isOwner && <button className="btn-primary" onClick={() => setEdit({})}>Add person</button>}</PageHeader>
      <p className="mb-5 max-w-3xl rounded-md bg-[#f3e6c8] px-3 py-2 text-xs text-amber" role="note">
        Classification (employee or independent business) is recorded by the owner after their own legal or accounting review. The system never decides it. This is not a payroll system: wages, overtime and employment taxes stay with your payroll provider.
      </p>
      <Section title="Capacity this week" note={`${week.start} to ${week.end}. Utilization is logged hours over weekly capacity.`}>
        <Table
          rows={members}
          rowKey={(r) => r.id}
          empty="No team members yet."
          cols={[
            { h: "Name", c: (r) => <>{m.canSeeCosts ? <button className="font-medium hover:underline" onClick={() => setEdit(r)}>{r.name}</button> : r.name}{!r.active && <Badge>inactive</Badge>}<span className="block text-xs text-ink-2">{r.role_code ?? ""}{r.skills?.length ? ` · ${r.skills.join(", ")}` : ""}</span></> },
            { h: "Classification", c: (r) => KIND_LABEL[r.kind] ?? r.kind },
            ...(m.canSeeCosts ? [{ h: "Agreement", c: (r: any) => <Badge tone={r.agreement_status === "signed" ? "good" : r.agreement_status === "not_applicable" ? "neutral" : "warn"}>{r.agreement_status.replace(/_/g, " ")}</Badge> }] : []),
            { h: "Open tasks", num: true, c: (r) => r.open_tasks },
            { h: "Assigned remaining", num: true, c: (r) => `${formatHours(r.assigned_remaining_ch)} h` },
            { h: "Logged", num: true, c: (r) => `${formatHours(r.week_logged_ch)} / ${formatHours(r.weekly_capacity_ch)} h` },
            { h: "Utilization", num: true, c: (r) => <span className={r.utilization_ppm > 1_000_000 ? "text-alert" : ""}>{pct(r.utilization_ppm)}</span> },
            ...(m.canSeeCosts
              ? [
                  { h: "Loaded cost / h", num: true, c: (r: any) => (r.compensation?.[0] ? money(r.compensation[0].loaded_cost_cents) : <span className="text-alert">not set</span>) },
                  { h: "", c: (r: any) => <button className="btn-ghost" onClick={() => setComp(r)}>Compensation…</button> },
                ]
              : []),
          ]}
        />
      </Section>
      {m.canSeeCosts && <CompSummary />}
      {edit && <MemberModal member={edit} isOwner={m.isOwner} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), team.reload())} />}
      {comp && <CompModal member={comp} onClose={() => setComp(null)} onSaved={() => (setComp(null), team.reload())} />}
    </>
  );
}

function MemberModal({ member, isOwner, onClose, onSaved }: { member: any; isOwner: boolean; onClose: () => void; onSaved: () => void }) {
  const session = useLoad<any>(() => api("/api/session"), []);
  const [f, setF] = useState({
    name: member.name ?? "", kind: member.kind ?? "employee", roleCode: member.role_code ?? "", skills: (member.skills ?? []).join(", "), capacity: formatHours(member.weekly_capacity_ch ?? 4000),
    agreementStatus: member.agreement_status ?? "not_started", email: member.email ?? "", notes: member.notes ?? "", availability: member.availability ?? "", active: member.active ?? true, userId: member.user_id ?? "",
  });
  const { busy, run } = useAction();
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title={member.id ? `Edit ${member.name}` : "Add a person"} onClose={onClose} wide>
      <form
        className="grid grid-cols-2 gap-3 md:grid-cols-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const body = {
            userId: f.userId || null, name: f.name, kind: f.kind, roleCode: f.roleCode || null, skills: f.skills.split(",").map((s: string) => s.trim()).filter(Boolean),
            weeklyCapacityCh: chOf(f.capacity) ?? 0, agreementStatus: f.agreementStatus, email: f.email, notes: f.notes, availability: f.availability, active: f.active,
          };
          if (await run(() => (member.id ? api(`/api/team/${member.id}`, { method: "PUT", body }) : api("/api/team", { body })))) (toast("Saved"), onSaved());
        }}
      >
        <Field label="Name"><input className="field" required value={f.name} onChange={set("name")} /></Field>
        <Field label="Classification (owner records)">
          <select className="field" value={f.kind} onChange={set("kind")} disabled={!isOwner}>
            {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        <Field label="Role"><select className="field" value={f.roleCode} onChange={set("roleCode")}><option value="">—</option>{ROLE_CODES.map((r) => <option key={r}>{r}</option>)}</select></Field>
        <Field label="Sign-in account">
          <select className="field" value={f.userId} onChange={set("userId")}>
            <option value="">None</option>
            {(session.data?.sandboxUsers ?? []).filter((u: any) => u.role !== "client").map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </Field>
        <Field label="Weekly capacity (hours)"><input className="field num" value={f.capacity} onChange={set("capacity")} /></Field>
        <Field label="Agreement">
          <select className="field" value={f.agreementStatus} onChange={set("agreementStatus")}>
            {["not_applicable", "not_started", "pending_review", "signed", "expired"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
          </select>
        </Field>
        <Field label="Email"><input className="field" value={f.email} onChange={set("email")} /></Field>
        <Field label="Skills (comma separated)"><input className="field" value={f.skills} onChange={set("skills")} /></Field>
        <Field label="Availability"><input className="field" value={f.availability} onChange={set("availability")} /></Field>
        <div className="col-span-full"><Field label="Internal notes"><textarea className="field" rows={2} value={f.notes} onChange={set("notes")} /></Field></div>
        {member.id && <label className="col-span-full flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>}
        <div className="col-span-full flex justify-end gap-2"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function CompModal({ member, onClose, onSaved }: { member: any; onClose: () => void; onSaved: () => void }) {
  const contractor = member.kind === "independent_business";
  const [f, setF] = useState({ basis: contractor ? "contractor" : member.kind === "owner" ? "owner_imputed" : "employee", hourly: "", burden: "20", clientRate: "", effectiveFrom: today(), reason: "" });
  const { busy, run } = useAction();
  const hourly = centsOf(f.hourly);
  const costBasis =
    f.basis === "employee" ? { kind: "employee", baseHourlyCents: hourly, burdenPpm: Math.round(Number(f.burden || 0) * 10_000) }
    : f.basis === "contractor" ? { kind: "contractor", contractorHourlyCents: hourly }
    : f.basis === "owner_imputed" ? { kind: "owner_imputed", imputedHourlyCents: hourly }
    : { kind: "assumption", hourlyCents: hourly };
  return (
    <Modal title={`Compensation — ${member.name}`} onClose={onClose}>
      <p className="mb-3 text-xs text-ink-2">Internal cost rates are visible only to the owner and financial administrator. Changes create a new dated record; history is kept. Rates are used for costing and margin, not to calculate pay.</p>
      {member.compensation?.length > 0 && (
        <ul className="mb-3 space-y-1 text-xs">
          {member.compensation.map((c: any) => <li key={c.id} className="flex justify-between"><span>From {String(c.effective_from).slice(0, 10)} · {c.cost_basis.kind.replace("_", " ")}</span><span className="num">{money(c.loaded_cost_cents)}/h loaded{c.client_rate_cents !== null ? ` · bills ${money(c.client_rate_cents)}/h` : ""}</span></li>)}
        </ul>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Cost basis">
          <select className="field" value={f.basis} onChange={(e) => setF({ ...f, basis: e.target.value })}>
            {!contractor && <option value="employee">Employee wage + burden</option>}
            <option value="contractor">Contractor hourly</option>
            <option value="owner_imputed">Owner imputed</option>
            <option value="assumption">Assumption</option>
          </select>
        </Field>
        <Field label="Hourly $"><input className="field num" value={f.hourly} onChange={(e) => setF({ ...f, hourly: e.target.value })} /></Field>
        {f.basis === "employee" && <Field label="Burden %"><input className="field num" value={f.burden} onChange={(e) => setF({ ...f, burden: e.target.value })} /></Field>}
        <Field label="Client billing rate $ (optional)"><input className="field num" value={f.clientRate} onChange={(e) => setF({ ...f, clientRate: e.target.value })} /></Field>
        <Field label="Effective from"><input type="date" className="field" value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></Field>
        <Field label="Reason (required)" wide><input className="field" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        <div className="col-span-2 flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || hourly === null || f.reason.trim().length < 3} onClick={async () => (await run(() => api(`/api/team/${member.id}/compensation`, { body: { effectiveFrom: f.effectiveFrom, costBasis, clientRateCents: centsOf(f.clientRate), reason: f.reason } }))) && (toast("Saved"), onSaved())}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function CompSummary() {
  const start = `${today().slice(0, 7)}-01`;
  const [range, setRange] = useState({ from: start, to: today() });
  const s = useLoad<any>(() => api(`/api/team/compensation-summary?from=${range.from}&to=${range.to}`), [range.from, range.to]);
  return (
    <Section
      title="Approved time vs. contractor invoices"
      note={s.data?.note}
      actions={<><input type="date" className="field-sm" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" /><input type="date" className="field-sm" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" /></>}
    >
      {s.error ? <ErrorBanner error={s.error} retry={s.reload} /> : !s.data ? <Loading /> : (
        <Table
          rows={s.data.members}
          rowKey={(r: any) => r.id}
          empty="No approved time in this period."
          cols={[
            { h: "Name", c: (r: any) => <>{r.name}<span className="block text-xs text-ink-2">{KIND_LABEL[r.kind]}</span></> },
            { h: "Approved h", num: true, c: (r: any) => formatHours(r.approved_ch) },
            { h: "Billable h", num: true, c: (r: any) => formatHours(r.billable_ch) },
            { h: "Cost of approved time", num: true, c: (r: any) => money(r.approved_cost_cents) },
            { h: "Invoiced to studio", num: true, c: (r: any) => (r.kind === "independent_business" ? money(r.invoiced_cents) : "—") },
            { h: "Difference", num: true, c: (r: any) => (r.difference_cents === null ? "—" : <span className={r.difference_cents > 0 ? "text-alert" : ""}>{money(r.difference_cents)}</span>) },
          ]}
        />
      )}
    </Section>
  );
}
