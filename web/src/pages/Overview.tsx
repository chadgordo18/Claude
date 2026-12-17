import { formatCents } from "@domain/money";
import { api } from "../api";
import { SalesTaxReminder } from "./SalesTax";
import type { Session } from "../App";
import { Badge, ErrorBanner, Loading, PageHeader, useLoad } from "../ui";

interface Overview {
  metrics: {
    activeProjects: number;
    pipelineProjects: number;
    outstandingProposals: number;
    pipelineCents: number;
    signedCents: number;
    drafts: number;
    acceptedContributionCents: number | null;
  };
  actions: { urgency: number; kind: string; version_id: string; number: string; project_name: string; label: string }[];
}

function Metric({ label, value, href, note }: { label: string; value: string; href: string; note?: string }) {
  return (
    <a href={href} className="card block p-4 transition hover:border-sage">
      <div className="text-[11px] font-semibold tracking-wider text-sage uppercase">{label}</div>
      <div className="h-serif num mt-1 text-2xl">{value}</div>
      {note && <div className="mt-0.5 text-xs text-ink-2">{note}</div>}
    </a>
  );
}


export function OverviewPage({ session }: { session: Session }) {
  const { data, error, reload } = useLoad<Overview>(() => api("/api/overview"), []);
  const dash = useLoad<any>(() => api("/api/dashboard"), []);
  const fin = session.membership?.canSeeCosts;
  if (error) return <ErrorBanner error={error} retry={reload} />;
  if (!data) return <Loading />;
  const m = data.metrics;
  return (
    <>
      <PageHeader eyebrow={`Good to see you, ${session.membership?.displayName ?? ""}`} title="Overview">
        <a className="btn" href="#/clients">New client</a>
        <a className="btn-primary" href="#/projects">New project</a>
      </PageHeader>
      {fin && <SalesTaxReminder />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Metric label="Active projects" value={String(m.activeProjects)} href="#/projects" />
        <Metric label="In pipeline" value={String(m.pipelineProjects)} href="#/projects" note="Intake, estimating or proposed" />
        <Metric label="Outstanding proposals" value={String(m.outstandingProposals)} href="#/estimates" />
        <Metric label="Pipeline value" value={formatCents(m.pipelineCents, { cents: false })} href="#/estimates" note="Issued, unexpired, before tax" />
        <Metric label="Signed contract value" value={formatCents(m.signedCents, { cents: false })} href="#/estimates" note="Accepted versions, before tax" />
        {m.acceptedContributionCents !== null && (
          <Metric label="Projected contribution" value={formatCents(m.acceptedContributionCents, { cents: false })} href="#/estimates" note="Signed work. Not net profit." />
        )}
      </div>

      <div className="mt-8 grid gap-6 xl:grid-cols-[1fr_320px]">
        <section className="card p-5">
          <h2 className="h-serif mb-3 text-xl">Action queue</h2>
          {data.actions.length === 0 ? (
            <p className="text-sm text-ink-2">Nothing needs your attention. Drafts with problems, approvals and expiring proposals will appear here, most urgent first.</p>
          ) : (
            <ul className="divide-y divide-sage-light">
              {data.actions.map((a) => (
                <li key={`${a.kind}-${a.version_id}`}>
                  <a href={`#/version/${a.version_id}`} className="flex items-center justify-between gap-4 py-2.5 hover:text-forest-2">
                    <span>
                      <span className="text-sm font-medium">{a.label}</span>
                      <span className="block text-xs text-ink-2">
                        {a.number} · {a.project_name}
                      </span>
                    </span>
                    <Badge tone={a.urgency <= 1 ? "bad" : a.urgency <= 3 ? "warn" : "neutral"}>{a.kind.replace("_", " ")}</Badge>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="card p-5">
          <h2 className="h-serif mb-3 text-xl">{fin ? "Billing" : "This week"}</h2>
          {!dash.data ? <p className="text-sm text-ink-2">{dash.error ?? "Loading…"}</p> : (
            <ul className="space-y-1.5 text-sm">
              {(fin
                ? [
                    ["Invoiced this month", formatCents(dash.data.metrics.invoicedMtdCents, { cents: false }), "#/invoices"],
                    ["Collected this month", formatCents(dash.data.metrics.collectedMtdCents, { cents: false }), "#/invoices?tab=payments"],
                    ["Outstanding receivables", formatCents(dash.data.metrics.receivablesCents, { cents: false }), "#/invoices?tab=receivables"],
                    ["Overdue", formatCents(dash.data.metrics.overdueCents, { cents: false }), "#/invoices?tab=receivables"],
                    ["Ready to bill", formatCents(dash.data.metrics.unbilledCents, { cents: false }), "#/invoices?tab=new"],
                    ["Open payables", formatCents(dash.data.metrics.payablesCents, { cents: false }), "#/procurement?tab=bills"],
                  ]
                : [
                    ["Hours logged", `${(dash.data.metrics.weekLoggedCh / 100).toFixed(1)} h`, "#/time"],
                    ["Billable hours", `${(dash.data.metrics.weekBillableCh / 100).toFixed(1)} h`, "#/time"],
                    ["Team capacity", `${(dash.data.metrics.weekCapacityCh / 100).toFixed(0)} h`, "#/team"],
                  ]
              ).map(([k, v, href]) => (
                <li key={k}><a href={href} className="flex justify-between hover:text-forest-2"><span className="text-ink-2">{k}</span><span className="num">{v}</span></a></li>
              ))}
            </ul>
          )}
          {dash.data?.actions?.length > 0 && (
            <>
              <h3 className="label mt-5">Operations</h3>
              <ul className="divide-y divide-sage-light">
                {dash.data.actions.slice(0, 12).map((a: any, i: number) => (
                  <li key={`${a.kind}-${a.entityId ?? i}`}>
                    <a href={`#${a.link}`} className="flex items-start justify-between gap-2 py-2 text-sm hover:text-forest-2">
                      <span>{a.label}</span>
                      <Badge tone={a.urgency <= 1 ? "bad" : a.urgency <= 2 ? "warn" : "neutral"}>{a.kind.replace(/_/g, " ")}</Badge>
                    </a>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>
    </>
  );
}
