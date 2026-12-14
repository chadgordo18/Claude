import { formatCents } from "@domain/money";
import { api } from "../api";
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

const PHASE2 = ["Invoiced this month", "Collected this month", "Outstanding receivables", "Overdue invoices", "Approved unbilled hours", "Purchasing commitments"];

export function OverviewPage({ session }: { session: Session }) {
  const { data, error, reload } = useLoad<Overview>(() => api("/api/overview"), []);
  if (error) return <ErrorBanner error={error} retry={reload} />;
  if (!data) return <Loading />;
  const m = data.metrics;
  return (
    <>
      <PageHeader eyebrow={`Good to see you, ${session.membership?.displayName ?? ""}`} title="Overview">
        <a className="btn" href="#/clients">New client</a>
        <a className="btn-primary" href="#/projects">New project</a>
      </PageHeader>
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
          <h2 className="h-serif mb-1 text-xl">Billing metrics</h2>
          <p className="mb-3 text-xs text-ink-2">Arrive with Phase 2 (time, invoices, payments). Shown as unavailable rather than as zeros so no total misleads.</p>
          <ul className="space-y-1.5 text-sm text-ink-2">
            {PHASE2.map((x) => (
              <li key={x} className="flex justify-between">
                {x} <span className="text-sage">—</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
