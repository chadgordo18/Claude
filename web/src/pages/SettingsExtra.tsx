import { useState } from "react";
import { formatHours } from "@domain/money";
import { api } from "../api";
import type { Session } from "../App";
import { Field, Section, Table, centsOf, chOf, day, useAction } from "../kit";
import { Badge, ErrorBanner, Loading, toast, useLoad } from "../ui";

/* Billing rules, automations and the service-agreement review flag. */

export function BillingSettings({ finance }: { finance: boolean }) {
  const s = useLoad<any>(() => api("/api/settings/billing"), []);
  const [f, setF] = useState<any | null>(null);
  const { busy, run } = useAction();
  if (s.error) return <ErrorBanner error={s.error} retry={s.reload} />;
  if (!s.data) return <Loading />;
  const v = f ?? { increment: formatHours(s.data.incrementCh), rounding: s.data.rounding, thresholds: s.data.thresholdsPpm.map((p: number) => p / 10_000).join(", "), dueDays: String(s.data.dueDays), receipt: (s.data.receiptRequiredOverCents / 100).toFixed(2) };
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...v, [k]: e.target.value });
  return (
    <Section title="Time and billing" note="Rounding applies to billable hours on client invoices only. Recorded (paid) time is never rounded down.">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Field label="Billing increment (hours)"><input className="field num" disabled={!finance} value={v.increment} onChange={set("increment")} /></Field>
        <Field label="Rounding">
          <select className="field" disabled={!finance} value={v.rounding} onChange={set("rounding")}>
            <option value="none">None</option><option value="nearest">Nearest increment</option><option value="up">Up to increment</option>
          </select>
        </Field>
        <Field label="Budget alerts at (% of hours)"><input className="field" disabled={!finance} value={v.thresholds} onChange={set("thresholds")} /></Field>
        <Field label="Invoice due (days)"><input className="field num" disabled={!finance} value={v.dueDays} onChange={set("dueDays")} /></Field>
        <Field label="Receipt required over $"><input className="field num" disabled={!finance} value={v.receipt} onChange={set("receipt")} /></Field>
      </div>
      {finance && f && (
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn" onClick={() => setF(null)}>Cancel</button>
          <button
            className="btn-primary"
            disabled={busy}
            onClick={async () => {
              const body = {
                incrementCh: chOf(v.increment) ?? 0, rounding: v.rounding, dueDays: Number(v.dueDays), receiptRequiredOverCents: centsOf(v.receipt) ?? 0,
                thresholdsPpm: String(v.thresholds).split(",").map((x) => Math.round(Number(x.trim()) * 10_000)).filter((x) => x > 0),
              };
              if (await run(() => api("/api/settings/billing", { method: "PUT", body }))) (toast("Billing settings saved"), setF(null), s.reload());
            }}
          >
            Save
          </button>
        </div>
      )}
    </Section>
  );
}

export function Automations({ session }: { session: Session }) {
  const a = useLoad<any>(() => api("/api/automations"), []);
  const { busy, run } = useAction();
  if (a.error) return <ErrorBanner error={a.error} retry={a.reload} />;
  if (!a.data) return <Loading />;
  const isOwner = session.membership!.isOwner;
  const toggle = async (r: any) => {
    if (!r.enabled && !confirm(`Turn on "${r.label}"?\n\n${r.description}`)) return;
    if ((await run(() => api(`/api/automations/${r.rule}`, { method: "PUT", body: { enabled: !r.enabled, config: r.config } }))) !== undefined) (toast(r.enabled ? "Turned off" : "Turned on"), a.reload());
  };
  return (
    <Section title="Automations" note="All automations are off until the owner turns them on. They create drafts and reminders only: nothing is sent to clients, ordered, paid or issued automatically.">
      <ul className="divide-y divide-sage-light">
        {a.data.rules.map((r: any) => (
          <li key={r.rule} className="flex flex-wrap items-start justify-between gap-3 py-3">
            <div className="max-w-2xl">
              <div className="font-medium">{r.label} {r.enabled && <Badge tone="good">on</Badge>}</div>
              <p className="text-xs text-ink-2">{r.description}</p>
              {r.rule === "ai_api_review" && !a.data.aiApiConfigured && <p className="mt-1 text-xs text-amber">Requires a paid AI API key configured on the server (ANTHROPIC_API_KEY). Not configured.</p>}
            </div>
            <button className={r.enabled ? "btn" : "btn-primary"} disabled={!isOwner || busy} onClick={() => toggle(r)} title={isOwner ? undefined : "Only the owner can change automations"}>
              {r.enabled ? "Turn off" : "Turn on"}
            </button>
          </li>
        ))}
      </ul>
      {a.data.runs?.length > 0 && (
        <>
          <h3 className="label mt-4">Recent runs</h3>
          <Table
            rows={a.data.runs.slice(0, 15)}
            rowKey={(r: any) => `${r.rule}-${r.event_key}`}
            empty=""
            cols={[
              { h: "When", c: (r: any) => new Date(r.updated_at).toLocaleString() },
              { h: "Automation", c: (r: any) => r.rule.replace(/_/g, " ") },
              { h: "Status", c: (r: any) => <Badge tone={r.status === "succeeded" ? "good" : r.status === "failed" ? "bad" : "neutral"}>{r.status}</Badge> },
              { h: "Detail", c: (r: any) => <span className="text-xs text-ink-2">{r.last_error || ""}</span> },
            ]}
          />
        </>
      )}
    </Section>
  );
}

export function AgreementReview({ session }: { session: Session }) {
  const s = useLoad<any>(() => api("/api/settings/billing"), []);
  const [name, setName] = useState("");
  const { busy, run } = useAction();
  if (!s.data) return null;
  const reviewed = !!s.data.agreementReviewedBy;
  const save = async (reviewedBy: string) => ((await run(() => api("/api/settings/agreement-review", { method: "PUT", body: { reviewedBy } }))) !== undefined ? (toast(reviewedBy ? "Recorded" : "Cleared"), setName(""), s.reload()) : null);
  return (
    <Section title="Service agreement template" note="The service agreement PDF carries a 'legal review required' watermark until the owner records that an attorney reviewed the template.">
      {reviewed ? (
        <p className="text-sm">Reviewed by <strong>{s.data.agreementReviewedBy}</strong> on {day(s.data.agreementReviewedOn)}. {session.membership!.isOwner && <button className="btn-ghost" disabled={busy} onClick={() => save("")}>Clear</button>}</p>
      ) : (
        <>
          <p className="mb-3 text-sm text-amber">Not yet reviewed. Have an attorney licensed in your state review the template before using it with clients.</p>
          {session.membership!.isOwner && (
            <div className="flex max-w-lg gap-2">
              <input className="field" placeholder="Reviewing attorney / firm" value={name} onChange={(e) => setName(e.target.value)} aria-label="Reviewing attorney" />
              <button className="btn-primary" disabled={busy || !name.trim()} onClick={() => save(name.trim())}>Record review</button>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

/** Private Mac app only: wipe test data and start with an empty studio. */
export function StartFresh({ session }: { session: Session }) {
  const [text, setText] = useState("");
  const { busy, run } = useAction();
  if (!session.local || !session.membership?.isOwner) return null;
  const erase = () =>
    run(async () => {
      await api("/api/local/erase-everything", { body: { confirm: text } });
      toast("Everything was erased. Your studio is empty and ready.");
      window.location.hash = "#/";
      window.location.reload();
    });
  return (
    <Section
      title="Start fresh"
      note="Erases every client, project, estimate, invoice and setting you've entered, and gives you an empty studio. Use it to clear out test data before real use. A backup was saved when you opened the app today, so this can be undone with Restore a backup."
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Type ERASE to confirm">
          <input className="field w-40" value={text} onChange={(e) => setText(e.target.value)} aria-label="Type ERASE to confirm" />
        </Field>
        <button className="btn text-alert" disabled={busy || text !== "ERASE"} onClick={erase}>
          Erase everything
        </button>
      </div>
    </Section>
  );
}
