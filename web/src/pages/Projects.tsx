import { useEffect, useState } from "react";
import { formatCents, parseCents } from "@domain/money";
import { api } from "../api";
import { ProjectZip } from "./SalesTax";
import type { Session } from "../App";
import { Tabs } from "../kit";
import { Badge, Empty, ErrorBanner, go, Loading, Modal, PageHeader, STATUS_TONE, toast, toastError, useLoad, useQuery } from "../ui";
import { NewClient } from "./Clients";
import { ChangeOrdersTab, CompletionTab, MilestonesTab, ScopeTab, TasksTab } from "./ProjectTabs";

/** Tabs that live in another workspace jump there with the project preselected. */
function RedirectTo({ path }: { path: string }) {
  useEffect(() => void go(path), [path]);
  return null;
}

export function ProjectsPage() {
  const { data: all, error, reload } = useLoad<any[]>(() => api("/api/projects"), []);
  const [open, setOpen] = useState(false);
  const [showCancelled, setShowCancelled] = useState(false);
  if (error) return <ErrorBanner error={error} retry={reload} />;
  const cancelled = (all ?? []).filter((p) => p.status === "cancelled").length;
  const data = all && (showCancelled ? all : all.filter((p) => p.status !== "cancelled"));
  return (
    <>
      <PageHeader eyebrow="Work" title="Projects">
        {cancelled > 0 && (
          <label className="flex items-center gap-2 text-sm text-ink-2">
            <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} /> Show cancelled ({cancelled})
          </label>
        )}
        <button className="btn-primary" onClick={() => setOpen(true)}>New project</button>
      </PageHeader>
      {!data ? (
        <Loading />
      ) : data.length === 0 ? (
        <Empty title="No projects yet">Start with a project intake; estimates live inside projects.</Empty>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {data.map((p) => (
            <a key={p.id} href={`#/projects/${p.id}`} className="card block p-4 transition hover:border-sage">
              <div className="flex items-start justify-between gap-2">
                <div className="h-serif text-lg leading-snug">{p.name}</div>
                <Badge tone={STATUS_TONE[p.status]}>{p.status}</Badge>
              </div>
              <div className="mt-1 text-sm text-ink-2">{p.client_name}</div>
              <div className="mt-3 flex gap-4 text-xs text-ink-2">
                <span>{p.location || "No location"}</span>
                <span>{p.estimate_count} estimate{p.estimate_count === 1 ? "" : "s"}</span>
                {p.budget_cents && <span>Budget {formatCents(Number(p.budget_cents), { cents: false })}</span>}
              </div>
            </a>
          ))}
        </div>
      )}
      {open && <NewProject onClose={() => setOpen(false)} />}
    </>
  );
}

const EMPTY_INTAKE = {
  existingVsNew: "renovation", squareFootage: "", roomCount: "", budget: "", targetOpening: "", desiredCompletion: "",
  operationalChallenges: "", experienceObjectives: "", designPreferences: "", furnitureRequirements: "", specialistDependencies: "",
  implementationSupport: "", discoveryNotes: "",
};

function NewProject({ onClose }: { onClose: () => void }) {
  const clients = useLoad<any[]>(() => api("/api/clients"), []);
  const [clientId, setClientId] = useState("");
  const [addClient, setAddClient] = useState(false);
  const [f, setF] = useState({ name: "", location: "", siteZip: "", facilityType: "", complexity: "standard" });
  const [i, setI] = useState(EMPTY_INTAKE);
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const num = (s: string) => (s.trim() ? Number(s.replace(/,/g, "")) : null);
      const r = await api<{ id: string }>("/api/projects", {
        body: {
          clientId, ...f, siteZip: f.siteZip || null,
          intake: {
            existingVsNew: i.existingVsNew, squareFootage: num(i.squareFootage), roomCount: num(i.roomCount),
            budgetCents: i.budget.trim() ? parseCents(i.budget) : null, targetOpening: i.targetOpening || null, desiredCompletion: i.desiredCompletion || null,
            operationalChallenges: i.operationalChallenges, experienceObjectives: i.experienceObjectives, designPreferences: i.designPreferences,
            furnitureRequirements: i.furnitureRequirements, specialistDependencies: i.specialistDependencies, implementationSupport: i.implementationSupport,
            discoveryNotes: i.discoveryNotes,
          },
        },
      });
      toast("Project created");
      go(`projects/${r.id}`);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  const t = (k: keyof typeof EMPTY_INTAKE, label: string, rows = 2) => (
    <div className="col-span-2">
      <label className="label" htmlFor={`i-${k}`}>{label}</label>
      <textarea id={`i-${k}`} className="field" rows={rows} value={i[k]} onChange={(e) => setI({ ...i, [k]: e.target.value })} />
    </div>
  );
  if (addClient) return <NewClient onClose={() => setAddClient(false)} onSaved={(id) => (setAddClient(false), clients.reload(), setClientId(id))} />;
  return (
    <Modal title="New project" onClose={onClose} wide>
      <form onSubmit={save} className="grid grid-cols-2 gap-3">
        <div className="col-span-2 flex items-end gap-2">
          <div className="flex-1">
            <label className="label" htmlFor="p-client">Client *</label>
            <select id="p-client" className="field" required value={clientId} onChange={(e) => setClientId(e.target.value)}>
              <option value="">Choose a client…</option>
              {(clients.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <button type="button" className="btn" onClick={() => setAddClient(true)}>New client</button>
        </div>
        <div className="col-span-2"><label className="label" htmlFor="p-name">Project name *</label><input id="p-name" className="field" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
        <div><label className="label" htmlFor="p-loc">Location</label><input id="p-loc" className="field" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} placeholder="City, State" /></div>
        <div>
          <label className="label" htmlFor="p-zip">Site ZIP code</label>
          <input id="p-zip" className="field num" inputMode="numeric" maxLength={5} pattern="\d{5}" title="5-digit ZIP code" value={f.siteZip} onChange={(e) => setF({ ...f, siteZip: e.target.value.replace(/\D/g, "") })} placeholder="Used for sales tax" />
        </div>
        <div><label className="label" htmlFor="p-fac">Facility type</label><input id="p-fac" className="field" value={f.facilityType} onChange={(e) => setF({ ...f, facilityType: e.target.value })} /></div>
        <div>
          <label className="label" htmlFor="p-cond">Existing or new</label>
          <select id="p-cond" className="field" value={i.existingVsNew} onChange={(e) => setI({ ...i, existingVsNew: e.target.value })}>
            <option value="renovation">Existing — renovation</option>
            <option value="refresh">Existing — refresh</option>
            <option value="new_construction">New construction</option>
          </select>
        </div>
        <div>
          <label className="label" htmlFor="p-cx">Overall complexity</label>
          <select id="p-cx" className="field" value={f.complexity} onChange={(e) => setF({ ...f, complexity: e.target.value })}>
            {["standard", "elevated", "complex", "specialized"].map((x) => <option key={x}>{x}</option>)}
          </select>
        </div>
        <div><label className="label" htmlFor="p-sqft">Square footage</label><input id="p-sqft" className="field num" inputMode="numeric" value={i.squareFootage} onChange={(e) => setI({ ...i, squareFootage: e.target.value })} /></div>
        <div><label className="label" htmlFor="p-rooms">Number of rooms</label><input id="p-rooms" className="field num" inputMode="numeric" value={i.roomCount} onChange={(e) => setI({ ...i, roomCount: e.target.value })} /></div>
        <div><label className="label" htmlFor="p-budget">Project budget</label><input id="p-budget" className="field num" inputMode="decimal" placeholder="$" value={i.budget} onChange={(e) => setI({ ...i, budget: e.target.value })} /></div>
        <div><label className="label" htmlFor="p-open">Target opening</label><input id="p-open" type="date" className="field" value={i.targetOpening} onChange={(e) => setI({ ...i, targetOpening: e.target.value })} /></div>
        <details className="col-span-2">
          <summary className="cursor-pointer text-sm text-ink-2">Discovery details (optional)</summary>
          <div className="mt-3 grid grid-cols-2 gap-3">
            {t("operationalChallenges", "Operational challenges")}
            {t("experienceObjectives", "Patient / customer experience objectives")}
            {t("designPreferences", "Design preferences")}
            {t("furnitureRequirements", "Furniture requirements")}
            {t("specialistDependencies", "Regulatory or specialist dependencies")}
            {t("implementationSupport", "Desired implementation support", 1)}
            {t("discoveryNotes", "Discovery call notes or transcript", 4)}
          </div>
        </details>
        <p className="col-span-2 rounded-md bg-[#f3e6c8] px-3 py-2 text-xs text-amber" role="note">
          Do not enter or upload protected patient information (names, records, diagnoses or anything that identifies a patient). Describe facility needs only.
        </p>
        <div className="col-span-2 mt-1 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !clientId}>{busy ? "Creating…" : "Create project"}</button>
        </div>
      </form>
    </Modal>
  );
}

export function ProjectPage({ id, session }: { id: string; session: Session }) {
  const q = useQuery();
  const tab = q.get("tab") ?? "overview";
  const { data, error, reload } = useLoad<any>(() => api(`/api/projects/${id}`), [id]);
  const projects = useLoad<any[]>(() => api("/api/projects"), []);
  const [busy, setBusy] = useState(false);
  const [dup, setDup] = useState<string | null>(null);
  if (error) return <ErrorBanner error={error} retry={reload} />;
  if (!data) return <Loading />;
  const p = data.project;
  const intake = p.intake ?? {};
  const isOwner = !!session.membership?.isOwner;
  const canDeleteEstimates = !!(session.membership?.canManageDesign || session.membership?.canSeeCosts);
  const setStatus = async (status: string, msg: string) => {
    try {
      await api(`/api/projects/${id}`, { method: "PATCH", body: { status } });
      toast(msg);
      reload();
    } catch (e) {
      toastError(e);
    }
  };
  const cancelProject = () => {
    if (window.confirm(`Cancel "${p.name}"? It moves out of your project list. Everything recorded is kept, and you can reopen it later.`)) void setStatus("cancelled", "Project cancelled");
  };
  const deleteProject = async () => {
    try {
      const d = await api<{ canDelete: boolean; keep: string[] }>(`/api/projects/${id}/deletable`);
      if (!d.canDelete) {
        if (window.confirm(`"${p.name}" can't be deleted because it has ${d.keep.join(", ")}, which must be kept for your records.\n\nCancel the project instead? It moves out of the way and nothing is lost.`)) {
          await setStatus("cancelled", "Project cancelled");
        }
        return;
      }
      if (!window.confirm(`Delete "${p.name}" and its draft estimates? This can't be undone (except by restoring a backup).`)) return;
      await api(`/api/projects/${id}`, { method: "DELETE" });
      toast("Project deleted");
      go("projects");
    } catch (e) {
      toastError(e);
    }
  };
  const deleteEstimate = async (e: any) => {
    if (!window.confirm(`Delete the estimate "${e.title}" (${e.number})? This can't be undone (except by restoring a backup).`)) return;
    try {
      await api(`/api/estimates/${e.id}`, { method: "DELETE" });
      toast("Estimate deleted");
      reload();
    } catch (err) {
      toastError(err);
    }
  };
  const create = async (kind: "proposal" | "preliminary") => {
    setBusy(true);
    try {
      const r = await api<{ versionId: string }>(`/api/projects/${id}/estimates`, { body: { title: "", kind } });
      go(`version/${r.versionId}`);
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  };
  return (
    <>
      <PageHeader eyebrow={p.client_name} title={p.name}>
        <Badge tone={STATUS_TONE[p.status]}>{p.status}</Badge>
        {p.status === "cancelled" ? (
          isOwner && <button className="btn" onClick={() => void setStatus(data.approvedScope.length ? "active" : "estimating", "Project reopened")}>Reopen project</button>
        ) : (
          <>
            <button className="btn" disabled={busy} onClick={() => create("preliminary")}>Preliminary estimate</button>
            <button className="btn-primary" disabled={busy} onClick={() => create("proposal")}>New proposal</button>
          </>
        )}
        {isOwner && p.status !== "cancelled" && <button className="btn-ghost" onClick={cancelProject}>Cancel project</button>}
        {isOwner && <button className="btn-ghost text-alert" onClick={() => void deleteProject()}>Delete project</button>}
      </PageHeader>
      {p.status === "cancelled" && (
        <p className="mb-4 rounded-md bg-sage-light/60 p-3 text-sm text-ink-2">This project is cancelled. Its records are kept; reopen it to work on it again.</p>
      )}
      <Tabs
        base={`projects/${id}`}
        active={tab}
        tabs={[
          { key: "overview", label: "Overview" },
          { key: "scope", label: "Approved scope" },
          { key: "tasks", label: "Tasks" },
          { key: "milestones", label: "Milestones" },
          { key: "change-orders", label: "Change orders" },
          { key: "furniture", label: "Furniture" },
          { key: "actuals", label: "Estimated vs. actual" },
          { key: "completion", label: "Completion", hidden: !session.membership?.canSeeCosts },
        ]}
      />
      {tab === "scope" && <ScopeTab projectId={id} session={session} />}
      {tab === "tasks" && <TasksTab projectId={id} />}
      {tab === "milestones" && <MilestonesTab projectId={id} session={session} />}
      {tab === "change-orders" && <ChangeOrdersTab projectId={id} session={session} />}
      {tab === "furniture" && <RedirectTo path={`procurement?tab=selections&project=${id}`} />}
      {tab === "actuals" && <RedirectTo path={`analytics?tab=actuals&project=${id}`} />}
      {tab === "completion" && <CompletionTab projectId={id} session={session} status={p.status} />}
      {tab === "overview" && (
      <div className="grid gap-6 xl:grid-cols-[1fr_340px]">
        <section>
          <h2 className="h-serif mb-3 text-xl">Estimates and proposals</h2>
          {data.estimates.length === 0 ? (
            <Empty title="No estimates yet">Create a proposal. Room templates and the service library fill in suggested scope, hours and pricing for you.</Empty>
          ) : (
            <div className="space-y-3">
              {data.estimates.map((e: any) => (
                <div key={e.id} className="card p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-medium">{e.title}</div>
                      <div className="text-xs text-ink-2">{e.number} · {e.kind}</div>
                    </div>
                    <span className="flex items-center gap-1">
                      <button className="btn-ghost" onClick={() => setDup(e.id)}>Duplicate to project…</button>
                      {canDeleteEstimates && (e.versions ?? []).every((v: any) => v.status === "draft") && (
                        <button className="btn-ghost text-alert" onClick={() => void deleteEstimate(e)}>Delete</button>
                      )}
                    </span>
                  </div>
                  <ul className="mt-3 divide-y divide-sage-light text-sm">
                    {(e.versions ?? []).map((v: any) => (
                      <li key={v.id}>
                        <a href={`#/version/${v.id}`} className="flex items-center justify-between py-2 hover:text-forest-2">
                          <span>Revision {v.versionNumber} {v.requiresOwnerApproval && v.status === "draft" && <Badge tone="warn">needs approval</Badge>}</span>
                          <span className="flex items-center gap-3">
                            <span className="num">{formatCents(Number(v.contractCents))}</span>
                            <Badge tone={STATUS_TONE[v.status]}>{v.status}</Badge>
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
          {data.approvedScope.length > 0 && (
            <div className="card mt-6 p-4">
              <h3 className="h-serif text-lg">Approved scope</h3>
              <p className="text-xs text-ink-2">Contract lines created from the accepted proposal. Changes require a change order.</p>
              <ul className="mt-2 text-sm">
                {data.approvedScope.map((s: any) => (
                  <li key={s.bucket} className="flex justify-between py-1">
                    <span className="capitalize">{s.bucket.replace("_", " ")}</span>
                    <span className="num">{formatCents(Number(s.cents))}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-ink-2">{data.approvedRooms.length} approved rooms</p>
            </div>
          )}
        </section>
        <aside className="card h-fit p-4 text-sm">
          <h3 className="h-serif mb-2 text-lg">Intake</h3>
          <dl className="space-y-2">
            {[
              ["Location", p.location],
              ["Facility", p.facility_type],
              ["Construction", p.construction_type?.replace("_", " ")],
              ["Square footage", intake.squareFootage?.toLocaleString?.("en-US")],
              ["Rooms", intake.roomCount],
              ["Budget", p.budget_cents ? formatCents(Number(p.budget_cents), { cents: false }) : null],
              ["Target opening", p.target_opening?.slice?.(0, 10)],
              ["Objectives", intake.experienceObjectives],
              ["Challenges", intake.operationalChallenges],
              ["Preferences", intake.designPreferences],
              ["Specialists", intake.specialistDependencies],
            ]
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k as string}>
                  <dt className="text-[11px] font-semibold tracking-wider text-sage uppercase">{k}</dt>
                  <dd className="text-ink-2">{v}</dd>
                </div>
              ))}
            <ProjectZip projectId={p.id} zip={p.site_zip ?? null} onSaved={reload} />
          </dl>
          {session.membership?.canSeeCosts && <p className="mt-3 text-xs text-ink-2">Intake answers are labelled as client-provided, not verified.</p>}
        </aside>
      </div>
      )}
      {dup && (
        <Modal title="Duplicate estimate" onClose={() => setDup(null)}>
          <p className="mb-3 text-sm text-ink-2">Copies rooms, services, overrides, discounts and terms into a new draft using the current rate card. Fast path for returning clients and similar projects.</p>
          <div className="space-y-1">
            {(projects.data ?? []).map((x) => (
              <button
                key={x.id}
                className="btn w-full justify-between"
                onClick={async () => {
                  try {
                    const r = await api<{ versionId: string }>(`/api/estimates/${dup}/duplicate`, { body: { projectId: x.id } });
                    toast("Duplicated");
                    go(`version/${r.versionId}`);
                  } catch (e) {
                    toastError(e);
                  }
                }}
              >
                {x.name} <span className="text-xs text-ink-2">{x.client_name}</span>
              </button>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
