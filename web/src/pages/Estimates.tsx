import { useState } from "react";
import { formatCents } from "@domain/money";
import { api } from "../api";
import { Badge, Empty, ErrorBanner, Loading, PageHeader, STATUS_TONE, useLoad } from "../ui";

export function EstimatesPage() {
  const { data, error, reload } = useLoad<any[]>(() => api("/api/estimates"), []);
  const [filter, setFilter] = useState("all");
  if (error) return <ErrorBanner error={error} retry={reload} />;
  const rows = (data ?? []).filter((r) => filter === "all" || r.status === filter);
  const total = rows.reduce((a, r) => a + Number(r.contract_cents), 0);
  return (
    <>
      <PageHeader eyebrow="Pricing" title="Estimates">
        <select className="field w-44" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter by status">
          {["all", "draft", "submitted", "accepted", "rejected", "withdrawn"].map((s) => <option key={s} value={s}>{s === "all" ? "All statuses" : s}</option>)}
        </select>
        <a className="btn-primary" href="#/projects">New from a project</a>
      </PageHeader>
      {!data ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty title="No estimates here">Estimates are created inside a project.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-[11px] tracking-wider text-sage uppercase">
              <tr>
                <th className="px-4 py-2.5">Estimate</th>
                <th className="px-4 py-2.5">Client / project</th>
                <th className="px-4 py-2.5">Rev</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5 text-right">Contract (pre-tax)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-sage-light">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-ivory">
                  <td className="px-4 py-2.5"><a className="font-medium underline-offset-2 hover:underline" href={`#/version/${r.version_id}`}>{r.number}</a><div className="text-xs text-ink-2">{r.title}</div></td>
                  <td className="px-4 py-2.5 text-ink-2">{r.client_name}<div className="text-xs">{r.project_name}</div></td>
                  <td className="num px-4 py-2.5">{r.version_number}</td>
                  <td className="px-4 py-2.5">
                    <Badge tone={STATUS_TONE[r.status]}>{r.status}</Badge>{" "}
                    {r.status === "draft" && r.requires_owner_approval && !r.owner_approved && <Badge tone="warn">needs approval</Badge>}{" "}
                    {r.status === "draft" && r.has_blocking_issues && <Badge tone="bad">issues</Badge>}
                  </td>
                  <td className="num px-4 py-2.5 text-right">{formatCents(Number(r.contract_cents))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-forest font-semibold">
                <td className="px-4 py-2.5" colSpan={4}>Total of rows shown</td>
                <td className="num px-4 py-2.5 text-right">{formatCents(total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </>
  );
}
