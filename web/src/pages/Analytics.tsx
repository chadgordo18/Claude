import { useState } from "react";
import { formatHours } from "@domain/money";
import { api, getSandboxUser } from "../api";
import type { Session } from "../App";
import { PdfButtons, ProjectSelect, Section, Table, Tabs, money, today } from "../kit";
import { Badge, ErrorBanner, Loading, PageHeader, toastError, useLoad, useQuery } from "../ui";

const pct = (ppm: number | null | undefined) => (ppm === null || ppm === undefined ? "—" : `${Math.round(ppm / 10_000)}%`);

export function Metric({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: "bad" }) {
  return (
    <div className="card p-4">
      <div className="text-[11px] font-semibold tracking-wider text-sage uppercase">{label}</div>
      <div className={`h-serif num mt-1 text-2xl ${tone === "bad" ? "text-alert" : ""}`}>{value}</div>
      {note && <div className="mt-0.5 text-xs text-ink-2">{note}</div>}
    </div>
  );
}

export function AnalyticsPage({ session }: { session: Session }) {
  const q = useQuery();
  const fin = session.membership!.canSeeCosts;
  const tab = q.get("tab") ?? "dashboard";
  return (
    <>
      <PageHeader eyebrow="Insight" title="Financial Analytics" />
      <Tabs
        base="analytics"
        active={tab}
        tabs={[
          { key: "dashboard", label: "Dashboard" },
          { key: "actuals", label: "Estimated vs. actual" },
          { key: "templates", label: "Template accuracy" },
          { key: "exports", label: "Exports & tax", hidden: !fin },
        ]}
      />
      {tab === "dashboard" && <Dashboard fin={fin} />}
      {tab === "actuals" && <Actuals fin={fin} initialProject={q.get("project") ?? ""} />}
      {tab === "templates" && <Templates />}
      {tab === "exports" && fin && <Exports />}
    </>
  );
}

function Dashboard({ fin }: { fin: boolean }) {
  const d = useLoad<any>(() => api("/api/dashboard"), []);
  if (d.error) return <ErrorBanner error={d.error} retry={d.reload} />;
  if (!d.data) return <Loading />;
  const m = d.data.metrics;
  return (
    <>
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Metric label="Active projects" value={String(m.activeProjects)} />
        <Metric label="Pipeline" value={money(m.pipelineCents, false)} note={`${m.pipelineProjects} projects in intake, estimating or proposed`} />
        <Metric label="Hours this week" value={`${formatHours(m.weekLoggedCh)} h`} note={`${formatHours(m.weekBillableCh)} h billable of ${formatHours(m.weekCapacityCh)} h capacity`} />
        <Metric label="Billable utilization" value={pct(m.utilizationPpm)} />
        {fin && (
          <>
            <Metric label="Invoiced (month / year)" value={money(m.invoicedMtdCents, false)} note={`${money(m.invoicedYtdCents, false)} year to date, before tax`} />
            <Metric label="Collected (month / year)" value={money(m.collectedMtdCents, false)} note={`${money(m.collectedYtdCents, false)} year to date, net of refunds`} />
            <Metric label="Receivables" value={money(m.receivablesCents, false)} note={`${money(m.overdueCents, false)} overdue`} tone={m.overdueCents > 0 ? "bad" : undefined} />
            <Metric label="Ready to bill" value={money(m.unbilledCents, false)} note={`Time ${money(m.unbilledBreakdown.timeCents, false)} · milestones ${money(m.unbilledBreakdown.milestonesCents, false)} · expenses ${money(m.unbilledBreakdown.expensesCents, false)}`} />
            <Metric label="Active contract value" value={money(m.activeContractCents, false)} />
            <Metric label="Deposits held" value={money(m.depositsHeldCents, false)} note="Unapplied, owed as service or refund" />
            <Metric label="Payables" value={money(m.payablesCents, false)} note="Open and approved supplier and contractor bills" />
          </>
        )}
      </div>
      <Section title="Project health" note="Hours used against approved hours. Over 100% means the estimate was exceeded.">
        <Table
          rows={d.data.projects}
          rowKey={(r: any) => r.id}
          empty="No active projects."
          cols={[
            { h: "Project", c: (r: any) => <a className="font-medium hover:underline" href={`#/analytics?tab=actuals&project=${r.id}`}>{r.name}<span className="block text-xs font-normal text-ink-2">{r.client_name}</span></a> },
            { h: "Hours", num: true, c: (r: any) => `${formatHours(r.actual_ch)} / ${formatHours(r.est_ch)}` },
            { h: "Used", num: true, c: (r: any) => <span className={r.hours_used_ppm > 1_000_000 ? "text-alert" : r.hours_used_ppm > 850_000 ? "text-amber" : ""}>{pct(r.hours_used_ppm)}</span> },
            ...(fin
              ? [
                  { h: "Contract", num: true, c: (r: any) => money(r.contract_cents, false) },
                  { h: "Billed", num: true, c: (r: any) => `${money(r.billed_cents, false)} (${pct(r.billed_ppm)})` },
                  { h: "Collected", num: true, c: (r: any) => money(r.collected_cents, false) },
                ]
              : []),
          ]}
        />
      </Section>
    </>
  );
}

function Actuals({ fin, initialProject }: { fin: boolean; initialProject: string }) {
  const [projectId, setProjectId] = useState(initialProject);
  return (
    <>
      <Section title="Project" note={fin ? "Contribution is revenue less direct costs (labor at loaded cost, goods, expenses, bills). It is not net profit: overhead and owner pay are excluded." : "Hours by line. Financial detail is visible to the owner and financial administrator."}>
        <div className="max-w-md"><ProjectSelect value={projectId} onChange={setProjectId} /></div>
      </Section>
      {projectId && <ActualsTable projectId={projectId} fin={fin} key={projectId} />}
    </>
  );
}

function ActualsTable({ projectId, fin }: { projectId: string; fin: boolean }) {
  const a = useLoad<any>(() => api(`/api/projects/${projectId}/actuals`), [projectId]);
  if (a.error) return <ErrorBanner error={a.error} retry={a.reload} />;
  if (!a.data) return <Loading />;
  const t = a.data.totals;
  return (
    <>
      {fin && (
        <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Metric label="Contract" value={money(t.contractCents, false)} note={`Original ${money(t.originalContractCents, false)} + change orders ${money(t.changeOrderCents, false)}`} />
          <Metric label="Billed / collected" value={money(t.billedCents, false)} note={`${money(t.collectedCents, false)} collected · ${money(t.outstandingCents, false)} outstanding`} />
          <Metric label="Estimated contribution" value={money(t.estContributionCents, false)} />
          <Metric label="Contribution to date" value={money(t.contributionToDateCents, false)} note={`${pct(t.contributionToDatePpm)} of revenue to date. Not net profit.`} tone={t.contributionToDateCents < 0 ? "bad" : undefined} />
          <Metric label="Hours" value={`${formatHours(t.actualHoursCh)} / ${formatHours(t.estHoursCh)}`} note={t.untrackedHoursCh ? `${formatHours(t.untrackedHoursCh)} h not linked to a contract line` : "Approved hours vs. estimate"} />
          <Metric label="Labor cost" value={money(t.actualLaborCostCents, false)} note={`Estimated ${money(t.estLaborCostCents, false)}`} />
          <Metric label="Goods, expenses, bills" value={money(t.actualGoodsCostCents + t.expensesCents + t.otherBillsCents, false)} note={`Estimated vendor cost ${money(t.estVendorCostCents, false)}`} />
          <Metric label="Effective hourly" value={t.effectiveHourlyCents === null ? "—" : money(t.effectiveHourlyCents)} note="Services billed per actual hour" />
        </div>
      )}
      <Section
        title="By contract line"
        actions={fin && <><PdfButtons path={`/api/projects/${projectId}/profitability/pdf`} label="Profitability (internal)" />{a.data.project.status === "completed" && <PdfButtons path={`/api/projects/${projectId}/reconciliation/pdf`} label="Reconciliation" />}</>}
      >
        <Table
          rows={a.data.lines}
          rowKey={(l: any) => l.id}
          empty="No approved scope yet. Lines appear once a proposal is accepted."
          cols={[
            { h: "Line", c: (l: any) => <>{l.label}<span className="block text-xs text-ink-2">{[l.room_name, l.method?.replace(/_/g, " "), l.role_code].filter(Boolean).join(" · ")}</span></> },
            { h: "Est. h", num: true, c: (l: any) => formatHours(Number(l.approved_hours_ch ?? 0)) },
            { h: "Actual h", num: true, c: (l: any) => formatHours(Number(l.actual_ch ?? 0)) },
            { h: "Pending h", num: true, c: (l: any) => (l.pending_ch ? formatHours(l.pending_ch) : "") },
            { h: "Used", num: true, c: (l: any) => <span className={l.used_ppm > 1_000_000 ? "text-alert" : ""}>{pct(l.used_ppm)}</span> },
            ...(fin
              ? [
                  { h: "Contract", num: true, c: (l: any) => money(l.contract_cents, false) },
                  { h: "Labor cost", num: true, c: (l: any) => money(l.actual_labor_cost_cents, false) },
                  { h: "Billed", num: true, c: (l: any) => money(l.billed_cents, false) },
                ]
              : []),
          ]}
        />
      </Section>
      <Section title="By room">
        <Table
          rows={a.data.byRoom}
          rowKey={(r: any) => r.room}
          empty="—"
          cols={[
            { h: "Room", c: (r: any) => r.room },
            { h: "Est. h", num: true, c: (r: any) => formatHours(r.estCh) },
            { h: "Actual h", num: true, c: (r: any) => formatHours(r.actualCh) },
            ...(fin ? [{ h: "Contract", num: true, c: (r: any) => money(r.contractCents, false) }] : []),
          ]}
        />
      </Section>
    </>
  );
}

function Templates() {
  const r = useLoad<any[]>(() => api("/api/analytics/template-recommendations"), []);
  if (r.error) return <ErrorBanner error={r.error} retry={r.reload} />;
  if (!r.data) return <Loading />;
  return (
    <Section title="Service template accuracy" note="Actual hours against estimated hours across completed projects. These are suggestions only: the rate card and templates never change automatically.">
      <Table
        rows={r.data}
        rowKey={(x: any) => x.serviceId}
        empty="Recommendations appear after projects are completed."
        cols={[
          { h: "Service", c: (x: any) => <>{x.name}<span className="block text-xs text-ink-2">{x.code}</span></> },
          { h: "Projects", num: true, c: (x: any) => x.samples },
          { h: "Actual / estimate", num: true, c: (x: any) => `${pct(x.avgActualToEstimatePpm)} (${pct(x.minRatioPpm)}–${pct(x.maxRatioPpm)})` },
          { h: "Suggestion", c: (x: any) => <>{x.actionable && <Badge tone="warn">review</Badge>} <span className="text-ink-2">{x.suggestion}</span></> },
        ]}
      />
    </Section>
  );
}

const EXPORTS: [string, string][] = [
  ["invoices", "Invoices"], ["invoice_lines", "Invoice lines"], ["payments", "Payments"], ["allocations", "Payment allocations"], ["credit_notes", "Credit notes"],
  ["refunds", "Refunds"], ["expenses", "Expenses"], ["supplier_bills", "Supplier bills"], ["time", "Time entries"], ["contractors", "Contractor payments (1099 prep)"],
];

async function downloadCsv(kind: string, from: string, to: string) {
  try {
    const u = getSandboxUser();
    const res = await fetch(`/api/exports/${kind}?from=${from}&to=${to}`, { headers: u ? { "x-ow-user": u } : {} });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Export failed");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `${kind}.csv`;
    a.click();
  } catch (e) {
    toastError(e);
  }
}

function Exports() {
  const [range, setRange] = useState({ from: `${today().slice(0, 4)}-01-01`, to: today() });
  const tax = useLoad<any>(() => api(`/api/reports/tax?from=${range.from}&to=${range.to}`), [range.from, range.to]);
  return (
    <>
      <Section
        title="Accounting exports"
        note="CSV files for your bookkeeper or accounting software. Each export is logged. Cells that look like formulas are neutralized."
        actions={<><input type="date" className="field-sm" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" /><input type="date" className="field-sm" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" /></>}
      >
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {EXPORTS.map(([k, l]) => <button key={k} className="btn justify-center" onClick={() => downloadCsv(k, range.from, range.to)}>{l}</button>)}
        </div>
      </Section>
      <Section title="Sales tax summary" note={tax.data?.disclaimer}>
        {tax.error ? <ErrorBanner error={tax.error} retry={tax.reload} /> : !tax.data ? <Loading /> : (
          <>
            <Table
              rows={tax.data.rows}
              rowKey={(r: any) => `${r.jurisdiction}-${r.taxClass}-${r.taxRatePpm}-${r.exemptSalesCents}`}
              empty="No issued invoices in this period."
              cols={[
                { h: "Jurisdiction", c: (r: any) => r.jurisdiction },
                { h: "Rate", num: true, c: (r: any) => `${(r.taxRatePpm / 10_000).toFixed(3)}%` },
                { h: "Class", c: (r: any) => r.taxClass.replace(/_/g, " ") },
                { h: "Sales", num: true, c: (r: any) => money(r.salesCents) },
                { h: "Taxable", num: true, c: (r: any) => money(r.taxableSalesCents) },
                { h: "Exempt", num: true, c: (r: any) => money(r.exemptSalesCents) },
                { h: "Tax", num: true, c: (r: any) => money(r.taxCents) },
              ]}
            />
            <dl className="mt-4 grid max-w-md grid-cols-2 gap-y-1 text-sm">
              <dt className="text-ink-2">Tax on invoices</dt><dd className="num text-right">{money(tax.data.totals.taxCents)}</dd>
              <dt className="text-ink-2">Less tax on credit notes</dt><dd className="num text-right">{money(tax.data.totals.creditTaxCents)}</dd>
              <dt className="font-medium">Net tax</dt><dd className="num text-right font-medium">{money(tax.data.totals.netTaxCents)}</dd>
            </dl>
          </>
        )}
      </Section>
    </>
  );
}
