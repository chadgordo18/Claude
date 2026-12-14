import { useState } from "react";
import type { ClientLine } from "@domain/clientView";
import { formatCents, formatHours, formatPpm } from "@domain/money";
import { api, openPdf } from "../api";
import { ErrorBanner, Loading, toastError, useLoad } from "../ui";

interface PortalData {
  versionId: string;
  versionNumber: number;
  status: string;
  validUntil: string | null;
  sha256: string;
  estimate: any; // ProposalDocument (client-safe projection only)
}

/**
 * Client-facing proposal. Served by a security-definer function from a hashed, expiring token;
 * it only ever receives the client projection — no costs, margins, compensation or vendor data.
 */
export function PortalPage({ token }: { token: string }) {
  const { data, error, reload } = useLoad<PortalData>(() => api(`/api/portal/${token}`), [token]);
  const [decision, setDecision] = useState<null | "accept" | "reject">(null);
  const [done, setDone] = useState<null | "accept" | "reject">(null);
  if (error) {
    return (
      <Shell>
        <div className="card p-8 text-center">
          <h1 className="h-serif text-2xl">This link isn't available</h1>
          <p className="mt-2 text-sm text-ink-2">It may have expired, been replaced by a newer revision, or been withdrawn. Please contact Otherwell Studio for a current link.</p>
        </div>
      </Shell>
    );
  }
  if (!data) return <Shell><Loading label="Loading your proposal…" /></Shell>;
  const doc = data.estimate;
  const est = doc.estimate;
  const t = est.totals;
  const expired = data.validUntil ? data.validUntil.slice(0, 10) < new Date().toISOString().slice(0, 10) : false;
  const open = data.status === "submitted" && !expired && !done;
  const roomName = new Map<string, string>(est.rooms.map((r: any) => [r.id, r.name]));
  const projectLines = est.lines.filter((l: ClientLine) => !l.roomId && l.category === "professional");
  const roomLines = (id: string) => est.lines.filter((l: ClientLine) => l.roomId === id && l.category === "professional");
  const goods = est.lines.filter((l: ClientLine) => l.category === "merchandise" || l.category === "fabrication" || l.category === "procurement");
  const other = est.lines.filter((l: ClientLine) => l.category === "reimbursable" || l.category === "allowance");

  return (
    <Shell>
      <header className="mb-6">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-sage uppercase">{doc.kind === "preliminary" ? "Preliminary estimate" : "Proposal"} · {doc.number} · Revision {data.versionNumber}</p>
        <h1 className="h-serif mt-1 text-4xl leading-tight">{doc.project.name}</h1>
        <p className="mt-1 text-ink-2">Prepared for {doc.client.businessName || doc.client.name}{doc.project.location ? ` · ${doc.project.location}` : ""}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <StatusPill status={done === "accept" ? "accepted" : done === "reject" ? "rejected" : expired && data.status === "submitted" ? "expired" : data.status} />
          {data.validUntil && <span className="text-ink-2">Valid until {data.validUntil.slice(0, 10)}</span>}
          <button className="btn" onClick={() => openPdf(`/api/portal/${token}/pdf`, false).catch(toastError)}>View PDF</button>
          <button className="btn" onClick={() => openPdf(`/api/portal/${token}/pdf`, true).catch(toastError)}>Download PDF</button>
        </div>
      </header>

      <section className="card mb-5 grid gap-4 p-5 sm:grid-cols-3">
        <Big k="Professional services" v={formatCents(t.servicesCents)} />
        <Big k="Investment (before tax)" v={formatCents(t.contractCents)} />
        <Big k="Total with estimated tax" v={formatCents(t.totalWithTaxCents)} />
      </section>

      {doc.proposal.objectives && (
        <Block title="Objectives">
          <p className="text-sm whitespace-pre-line text-ink-2">{doc.proposal.objectives}</p>
        </Block>
      )}

      <Block title="Scope of services">
        {projectLines.length > 0 && <LineGroup title="Project-wide" lines={projectLines} />}
        {est.rooms.map((r: any) => {
          const ls = roomLines(r.id);
          if (!ls.length) return null;
          return <LineGroup key={r.id} title={`${r.name}${r.sqft ? ` · ${r.sqft.toLocaleString("en-US")} sq ft` : ""}${r.repeatsRoomName ? ` · same layout as ${r.repeatsRoomName}` : ""}`} lines={ls} />;
        })}
      </Block>

      {goods.length > 0 && (
        <Block title="Furniture, fabrication and procurement">
          <LineGroup lines={goods} roomName={roomName} />
        </Block>
      )}
      {est.clientDirectLines.length > 0 && (
        <Block title="Furniture you purchase directly (budget only)">
          <p className="mb-2 text-xs text-ink-2">Shown for planning. These are paid by you to the vendor and are not part of Otherwell's fee.</p>
          <LineGroup lines={est.clientDirectLines} roomName={roomName} />
        </Block>
      )}
      {other.length > 0 && (
        <Block title="Reimbursables and allowances">
          <LineGroup lines={other} roomName={roomName} />
        </Block>
      )}
      {est.optionalLines.length > 0 && (
        <Block title="Optional additions (not included in the total)">
          <LineGroup lines={est.optionalLines} roomName={roomName} />
        </Block>
      )}

      <Block title="Investment summary">
        <dl className="text-sm">
          <Sum k="Subtotal" v={formatCents(t.grossCents)} />
          {t.discountCents > 0 && <Sum k="Discounts" v={`−${formatCents(t.discountCents)}`} />}
          <Sum k="Investment before tax" v={formatCents(t.contractCents)} strong />
          <Sum k={doc.taxProfile ? `Estimated tax (${doc.taxProfile.jurisdiction})` : "Estimated tax"} v={formatCents(t.taxCents)} />
          <Sum k="Total" v={formatCents(t.totalWithTaxCents)} strong />
        </dl>
        {doc.tiers && (
          <div className="mt-4">
            <h3 className="label">Scope options</h3>
            <div className="grid grid-cols-3 gap-2 text-sm">
              {doc.tiers.map((x: any) => (
                <div key={x.tier} className="rounded-md bg-ivory p-2">
                  <div className="capitalize">{x.tier}</div>
                  <div className="num font-medium">{formatCents(x.contractCents, { cents: false })}</div>
                </div>
              ))}
            </div>
            <p className="mt-1 text-[11px] text-ink-2">The proposal above reflects the selected scope. Ask us if you'd like a different option.</p>
          </div>
        )}
      </Block>

      {est.schedule.length > 0 && (
        <Block title="Payment schedule">
          <dl className="text-sm">
            {est.schedule.map((s: any, k: number) => (
              <Sum key={k} k={<>{s.label} <span className="text-ink-2">· {formatPpm(s.sharePpm, 0)} of {s.basis}{s.trigger ? ` · ${s.trigger}` : ""}</span></>} v={formatCents(s.amountCents)} />
            ))}
          </dl>
        </Block>
      )}

      <Block title="Terms">
        {([
          ["Client responsibilities", doc.proposal.clientResponsibilities],
          ["Exclusions", doc.proposal.exclusions],
          ["Revisions", doc.proposal.revisionPolicy],
          ["Additional work", doc.proposal.additionalWorkPolicy],
          ["Billing", doc.proposal.billingIncrementNote],
        ] as const).filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="mb-2 text-sm">
            <h3 className="label">{k}</h3>
            <p className="whitespace-pre-line text-ink-2">{v}</p>
          </div>
        ))}
      </Block>

      <section className="card p-5">
        {done ? (
          <p className="text-sm">
            {done === "accept" ? "Thank you — your acceptance has been recorded. Otherwell Studio will be in touch about next steps." : "Your response has been recorded. Thank you for letting us know."}
          </p>
        ) : open ? (
          <>
            <h2 className="h-serif text-2xl">Your decision</h2>
            <p className="mt-1 text-sm text-ink-2">Questions first? Reply to the person who sent this link. Accepting confirms the scope, investment and terms above.</p>
            <div className="mt-3 flex gap-2">
              <button className="btn-primary" onClick={() => setDecision("accept")}>Accept proposal</button>
              <button className="btn" onClick={() => setDecision("reject")}>Decline</button>
            </div>
            {decision && <DecisionForm token={token} decision={decision} total={formatCents(t.totalWithTaxCents)} onCancel={() => setDecision(null)} onDone={() => (setDone(decision), reload())} />}
          </>
        ) : (
          <p className="text-sm text-ink-2">
            {data.status === "accepted" ? "This proposal has been accepted." : expired ? "This proposal has expired. Please contact Otherwell Studio for an updated proposal." : `This proposal is ${data.status}.`}
          </p>
        )}
      </section>
      <p className="mt-6 text-center text-[11px] text-ink-2">
        Please do not send protected patient information through this page. · Document fingerprint {data.sha256.slice(0, 16)}…
      </p>
    </Shell>
  );
}

function DecisionForm({ token, decision, total, onCancel, onDone }: { token: string; decision: "accept" | "reject"; total: string; onCancel: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: "", email: "", note: "", confirm: false });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/portal/${token}/respond`, { body: { decision, name: f.name, email: f.email, note: f.note, confirm: true } });
      onDone();
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="mt-4 grid gap-3 border-t border-sage-light pt-4 sm:grid-cols-2">
      <label><span className="label">Full name *</span><input className="field" required autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label><span className="label">Email *</span><input className="field" required type="email" autoComplete="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
      <label className="sm:col-span-2"><span className="label">{decision === "accept" ? "Note (optional)" : "Anything we should know? (optional)"}</span><textarea className="field" rows={2} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      <label className="flex items-start gap-2 text-sm sm:col-span-2">
        <input type="checkbox" className="mt-1" required checked={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.checked })} />
        <span>
          {decision === "accept"
            ? `I am authorized to accept on behalf of the client, and I accept this proposal, its scope, terms and the total of ${total} (including estimated tax).`
            : "I want to decline this proposal."}
        </span>
      </label>
      {decision === "accept" && (
        <p className="text-[11px] text-ink-2 sm:col-span-2">
          Your typed name, email, the time, your IP address and browser, and a fingerprint of this exact document are recorded as your acceptance. This is a basic electronic acceptance record, not a certified e-signature service.
        </p>
      )}
      {err && <p className="text-sm text-alert sm:col-span-2">{err}</p>}
      <div className="flex gap-2 sm:col-span-2">
        <button className="btn-primary" disabled={busy || !f.confirm}>{busy ? "Recording…" : decision === "accept" ? "Accept proposal" : "Decline proposal"}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-ivory">
      <div className="border-b border-sage-light bg-forest px-6 py-3 text-[12px] font-semibold tracking-[0.25em] text-ivory">OTHERWELL STUDIO</div>
      <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">{children}</main>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const tone = status === "accepted" ? "bg-sage-light text-forest" : status === "submitted" ? "bg-[#e6ecf2] text-forest" : "bg-[#f3e6c8] text-amber";
  const text = status === "submitted" ? "Awaiting your decision" : status;
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${tone}`}>{text}</span>;
}

const Big = ({ k, v }: { k: string; v: string }) => (
  <div>
    <div className="text-[11px] font-semibold tracking-wider text-sage uppercase">{k}</div>
    <div className="num h-serif text-2xl">{v}</div>
  </div>
);
const Sum = ({ k, v, strong }: { k: React.ReactNode; v: string; strong?: boolean }) => (
  <div className={`flex justify-between gap-3 border-b border-sage-light/60 py-1 ${strong ? "font-semibold" : ""}`}>
    <dt>{k}</dt>
    <dd className="num">{v}</dd>
  </div>
);
function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="card mb-5 p-5">
      <h2 className="h-serif mb-3 text-xl">{title}</h2>
      {children}
    </section>
  );
}
function LineGroup({ title, lines, roomName }: { title?: string; lines: ClientLine[]; roomName?: Map<string, string> }) {
  const total = lines.reduce((a, l) => a + l.netCents, 0);
  return (
    <div className="mb-4 last:mb-0">
      {title && <h3 className="mb-1 text-sm font-semibold">{title}</h3>}
      <ul className="divide-y divide-sage-light/70 text-sm">
        {lines.map((l) => (
          <li key={l.id} className="flex justify-between gap-4 py-1.5">
            <div>
              <div>{l.label}{roomName && l.roomId ? <span className="text-ink-2"> · {roomName.get(l.roomId)}</span> : null}</div>
              {l.description && <div className="text-xs text-ink-2">{l.description}</div>}
              <div className="text-[11px] text-ink-2">
                {l.hoursCh !== null && l.rateCents !== null ? `${formatHours(l.hoursCh)} h at ${formatCents(l.rateCents)}/h` : l.quantity > 1 ? `${l.quantity} × ${formatCents(l.unitPriceCents)}` : ""}
                {l.capCents !== null ? ` · not to exceed ${formatCents(l.capCents)}` : ""}
                {l.qualifiedProfessional ? ` · ${l.qualifiedProfessional}` : ""}
              </div>
            </div>
            <div className="num shrink-0 text-right">
              {formatCents(l.netCents)}
              {l.discountCents > 0 && <div className="text-[11px] text-ink-2 line-through">{formatCents(l.grossCents)}</div>}
            </div>
          </li>
        ))}
      </ul>
      {title && lines.length > 1 && <div className="num mt-1 text-right text-xs text-ink-2">Subtotal {formatCents(total)}</div>}
    </div>
  );
}
