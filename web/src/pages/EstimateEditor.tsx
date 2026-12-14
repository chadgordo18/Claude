import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { randomId, repeatRoom, roomFromTemplate, selectionsForRoom, projectSelections } from "@domain/builders";
import { formatCents, formatHours, formatPpm, PPM_ONE } from "@domain/money";
import type { DraftInputs } from "@domain/schemas";
import {
  COMPLEXITY_LEVELS, CONDITIONS, CUSTOM_LINE_KINDS, DISCOUNT_REASONS, PURCHASING_MODELS, SERVICE_BILLING_METHODS, TAX_CLASSES, TIERS,
  type BillingMethod, type CustomLine, type CustomLineKind, type Discount, type EstimateLine, type EstimateResult, type Issue,
  type RateCard, type Room, type RoomTemplate, type ServiceSelection, type ServiceTemplate, type TaxProfile, type Tier,
} from "@domain/types";
import { api, ApiError, openPdf } from "../api";
import type { Session } from "../App";
import {
  Badge, ErrorBanner, go, HoursInput, IntInput, Loading, Modal, MoneyInput, PageHeader, PercentInput, STATUS_TONE, toast, toastError, useLoad,
} from "../ui";

/* ───────── Types from the API ───────── */

interface Catalog {
  services: ServiceTemplate[];
  roomTemplates: RoomTemplate[];
  rateCard: RateCard;
  settings: { targetMarginPpm: number; restrictedMarginPpm: number; proposalValidDays: number };
  taxProfiles: TaxProfile[];
  packages: { id: string; name: string; description: string; service_codes: string[] }[];
}
interface Scenario { tier: Tier; contractCents: number; servicesRevenueCents: number; totalHoursCh: number; servicesMarginPpm?: number | null; lineCount: number; requiresOwnerApproval: boolean }
interface VersionData {
  version: {
    id: string; estimateId: string; number: string; title: string; kind: string; versionNumber: number; status: string; projectId: string;
    rateCardVersionId: string; validUntil: string | null; submittedAt: string | null; decidedAt: string | null;
    ownerApproval: { actor_name: string; note: string; created_at: string } | null;
  };
  inputs: DraftInputs;
  result: EstimateResult;
  scenarios: Scenario[] | null;
}
type SaveState = "saved" | "pending" | "saving" | "error";

const label = (s: string) => s.replace(/_/g, " ");
const TIER_LABEL: Record<Tier, string> = { essential: "Essential", enhanced: "Enhanced", comprehensive: "Comprehensive" };
const KIND_LABEL: Record<CustomLineKind, string> = {
  merchandise: "Furniture / merchandise", fabrication: "Custom fabrication", procurement_fee: "Procurement fee",
  reimbursable: "Reimbursable expense", allowance: "Allowance", custom_fee: "Custom fee",
};
const KIND_TAX: Record<CustomLineKind, (typeof TAX_CLASSES)[number]> = {
  merchandise: "merchandise", fabrication: "fabrication", procurement_fee: "professional_service",
  reimbursable: "reimbursable", allowance: "unclassified", custom_fee: "professional_service",
};

/* ───────── Editor ───────── */

export function EstimateEditor({ versionId, session }: { versionId: string; session: Session }) {
  const m = session.membership!;
  const catalog = useLoad<Catalog>(() => api("/api/catalog"), []);
  const [data, setData] = useState<VersionData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftInputs | null>(null);
  const [past, setPast] = useState<DraftInputs[]>([]);
  const [future, setFuture] = useState<DraftInputs[]>([]);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [modal, setModal] = useState<null | "submit" | "accept" | "reject" | "approve" | { link: string }>(null);

  const load = useCallback(async () => {
    try {
      const d = await api<VersionData>(`/api/versions/${versionId}`);
      setData(d);
      setDraft(d.inputs);
      setPast([]);
      setFuture([]);
      setSaveState("saved");
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [versionId]);
  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  /* Autosave: debounce, one request in flight, always send the latest draft. */
  const latest = useRef<DraftInputs | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const dirty = useRef(false);
  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    while (inFlight.current) await inFlight.current;
    if (!dirty.current || !latest.current) return saveStateRef.current !== "error";
    dirty.current = false;
    const body = latest.current;
    setSaveState("saving");
    let ok = true;
    inFlight.current = (async () => {
      try {
        const r = await api<{ result: EstimateResult; scenarios: Scenario[] }>(`/api/versions/${versionId}/inputs`, { method: "PUT", body });
        setData((d) => (d ? { ...d, result: r.result, scenarios: r.scenarios } : d));
        setSaveError(null);
        setSaveState(dirty.current ? "pending" : "saved");
      } catch (e) {
        ok = false;
        const details = e instanceof ApiError && Array.isArray(e.details) ? ` ${e.details.map((x: any) => x.message ?? x).slice(0, 3).join("; ")}` : "";
        setSaveError(`${e instanceof Error ? e.message : String(e)}${details}`);
        setSaveState("error");
      }
    })();
    await inFlight.current;
    inFlight.current = null;
    if (dirty.current) return flush();
    return ok;
  }, [versionId]);
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;

  const editable = data?.version.status === "draft";
  const update = useCallback(
    (fn: (d: DraftInputs) => DraftInputs) => {
      if (!editable) return;
      setDraft((cur) => {
        if (!cur) return cur;
        const next = fn(cur);
        if (next === cur) return cur;
        setPast((p) => [...p.slice(-99), cur]);
        setFuture([]);
        latest.current = next;
        dirty.current = true;
        return next;
      });
      // Any edit invalidates an owner approval bound to the previous content.
      setData((d) => (d && d.version.ownerApproval ? { ...d, version: { ...d.version, ownerApproval: null } } : d));
      setSaveState("pending");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), 450);
    },
    [editable, flush],
  );
  const travel = useCallback(
    (dir: "undo" | "redo") => {
      if (!draft || !editable) return;
      const from = dir === "undo" ? past : future;
      const to = from[from.length - 1];
      if (!to) return;
      if (dir === "undo") (setPast(past.slice(0, -1)), setFuture([...future, draft]));
      else (setFuture(future.slice(0, -1)), setPast([...past, draft]));
      setDraft(to);
      latest.current = to;
      dirty.current = true;
      setSaveState("pending");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), 450);
    },
    [draft, editable, past, future, flush],
  );
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest("input, textarea, select")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        travel(e.shiftKey ? "redo" : "undo");
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [travel]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty.current || inFlight.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      void flush();
    };
  }, [flush]);

  if (loadError) return <ErrorBanner error={loadError} retry={load} />;
  if (catalog.error) return <ErrorBanner error={catalog.error} retry={catalog.reload} />;
  if (!data || !draft || !catalog.data) return <Loading label="Loading estimate…" />;

  const cat = catalog.data;
  const { version, result } = data;
  const lineById = new Map<string, EstimateLine>([...result.lines, ...result.optionalLines, ...result.clientDirectLines].map((l) => [l.id, l]));
  const issuesByRef = new Map<string, Issue[]>();
  for (const i of result.issues) if (i.ref) issuesByRef.set(i.ref, [...(issuesByRef.get(i.ref) ?? []), i]);
  const svcById = new Map(cat.services.map((s) => [s.id, s]));
  const ctx: EditorCtx = { draft, update, editable, lineById, issuesByRef, svcById, cat, canSeeCosts: m.canSeeCosts };
  const rateOutdated = version.rateCardVersionId !== cat.rateCard.versionId;

  const act = async (fn: () => Promise<unknown>, okMsg?: string) => {
    try {
      await fn();
      if (okMsg) toast(okMsg);
    } catch (e) {
      toastError(e);
    }
  };
  const revise = () =>
    act(async () => {
      const r = await api<{ versionId: string }>(`/api/estimates/${version.estimateId}/revise`, { body: {} });
      toast(`Revision ${(r as any).versionNumber ?? ""} created`);
      go(`version/${r.versionId}`);
    });
  const pdf = (type: "proposal" | "internal", download: boolean) =>
    act(async () => {
      if (!(await flush())) throw new Error("Save failed — fix the highlighted problem first.");
      await openPdf(`/api/versions/${versionId}/pdf?type=${type}`, download);
    });

  return (
    <>
      <PageHeader
        eyebrow={`${version.number} · Revision ${version.versionNumber} · ${version.kind === "preliminary" ? "Preliminary estimate" : "Proposal"}`}
        title={version.title}
      >
        <Badge tone={STATUS_TONE[version.status]}>{version.status}</Badge>
        {editable && <SaveIndicator state={saveState} />}
        {editable && (
          <>
            <button className="btn-ghost" disabled={!past.length} onClick={() => travel("undo")} title="Undo (Ctrl/Cmd+Z)">↶ Undo</button>
            <button className="btn-ghost" disabled={!future.length} onClick={() => travel("redo")} title="Redo (Ctrl/Cmd+Shift+Z)">↷ Redo</button>
          </>
        )}
        <button className="btn" onClick={() => pdf("proposal", false)}>Preview PDF</button>
        <button className="btn" onClick={() => pdf("proposal", true)}>Download</button>
        {m.canSeeCosts && <button className="btn" onClick={() => pdf("internal", false)} title="Confidential: costs and margins">Internal report</button>}
        {editable && <button className="btn-primary" onClick={() => setModal("submit")}>Issue proposal…</button>}
        {version.status === "submitted" && (
          <>
            <button
              className="btn"
              onClick={() =>
                act(async () => {
                  const r = await api<{ portalToken: string }>(`/api/versions/${versionId}/share-link`, { body: {} });
                  setModal({ link: portalUrl(r.portalToken) });
                })
              }
            >
              New client link
            </button>
            {(m.isOwner || m.role === "design_manager") && <button className="btn-primary" onClick={() => setModal("accept")}>Record acceptance…</button>}
            <button className="btn" onClick={() => setModal("reject")}>Record decline…</button>
            <button className="btn-ghost" onClick={() => act(async () => (await api(`/api/versions/${versionId}/withdraw`, { body: {} }), load()), "Proposal withdrawn; client links revoked")}>
              Withdraw
            </button>
          </>
        )}
        {!editable && <button className="btn" onClick={revise}>Create revision</button>}
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-2">
        <a href={`#/projects/${version.projectId}`} className="underline-offset-2 hover:underline">← Project</a>
        <span>
          Rate card v{cat.rateCard.versionId === version.rateCardVersionId ? cat.rateCard.versionNumber : "(earlier)"}
          {rateOutdated && " — a newer rate card exists"}
        </span>
        {rateOutdated && editable && (
          <button className="btn-ghost text-amber" onClick={() => act(async () => (await flush(), await api(`/api/versions/${versionId}/apply-current-rates`, { body: {} }), load()), "Current rates applied (audited)")}>
            Apply current rates
          </button>
        )}
        {version.validUntil && <span>Valid until {version.validUntil.slice(0, 10)}</span>}
        {!editable && <span className="text-amber">This revision is {version.status} and locked. Changes require a new revision{version.status === "accepted" ? " or a change order" : ""}.</span>}
      </div>
      {saveError && <ErrorBanner error={`Not saved: ${saveError}`} retry={() => ((dirty.current = true), void flush())} />}

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_330px]">
        <div className="min-w-0 space-y-6">
          <SetupCard ctx={ctx} />
          <RoomsSection ctx={ctx} />
          <ProjectServices ctx={ctx} />
          <CustomLines ctx={ctx} />
          <Discounts ctx={ctx} result={result} />
          <Schedule ctx={ctx} result={result} />
          <ProposalText ctx={ctx} />
        </div>
        <aside className="space-y-4 xl:sticky xl:top-4">
          <Totals result={result} canSeeCosts={m.canSeeCosts} settings={cat.settings} />
          <Approval
            result={result}
            version={version}
            isOwner={m.isOwner}
            editable={editable}
            onApprove={() => setModal("approve")}
          />
          <Issues issues={result.issues} />
          {data.scenarios && <Scenarios scenarios={data.scenarios} canSeeCosts={m.canSeeCosts} />}
          {editable && <Simulator ctx={ctx} result={result} settings={cat.settings} versionId={versionId} saved={saveState === "saved"} />}
        </aside>
      </div>

      {modal === "submit" && (
        <SubmitModal
          result={result}
          validDays={cat.settings.proposalValidDays}
          onClose={() => setModal(null)}
          onSubmit={async () => {
            if (!(await flush())) throw new Error("The latest changes could not be saved.");
            const r = await api<{ portalToken: string }>(`/api/versions/${versionId}/submit`, { body: {} });
            await load();
            setModal({ link: portalUrl(r.portalToken) });
          }}
        />
      )}
      {typeof modal === "object" && modal && "link" in modal && <LinkModal link={modal.link} onClose={() => setModal(null)} />}
      {(modal === "accept" || modal === "reject") && (
        <DecisionModal
          kind={modal}
          onClose={() => setModal(null)}
          onSubmit={async (b) => {
            await api(`/api/versions/${versionId}/${modal}`, { body: b });
            toast(modal === "accept" ? "Acceptance recorded — contract lines created and rates locked" : "Decline recorded");
            setModal(null);
            load();
          }}
        />
      )}
      {modal === "approve" && (
        <ApproveModal
          reasons={result.approvalReasons}
          onClose={() => setModal(null)}
          onSubmit={async (note) => {
            if (!(await flush())) throw new Error("The latest changes could not be saved.");
            await api(`/api/versions/${versionId}/owner-approval`, { body: { note } });
            toast("Pricing approved for this exact content");
            setModal(null);
            load();
          }}
        />
      )}
    </>
  );
}

const portalUrl = (token: string) => `${window.location.origin}${window.location.pathname}#/portal/${token}`;

function SaveIndicator({ state }: { state: SaveState }) {
  const map: Record<SaveState, [string, string]> = {
    saved: ["Saved", "text-sage"],
    pending: ["Editing…", "text-ink-2"],
    saving: ["Saving…", "text-ink-2"],
    error: ["Not saved", "text-alert font-semibold"],
  };
  const [text, cls] = map[state];
  return <span className={`text-xs ${cls}`} aria-live="polite">{text}</span>;
}

/* ───────── Shared editor context ───────── */

interface EditorCtx {
  draft: DraftInputs;
  update: (fn: (d: DraftInputs) => DraftInputs) => void;
  editable: boolean;
  lineById: Map<string, EstimateLine>;
  issuesByRef: Map<string, Issue[]>;
  svcById: Map<string, ServiceTemplate>;
  cat: Catalog;
  canSeeCosts: boolean;
}

function Section({ title, hint, actions, children }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card p-4 sm:p-5">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="h-serif text-xl">{title}</h2>
          {hint && <p className="text-xs text-ink-2">{hint}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

const nextRoomNumber = (rooms: Room[]) => rooms.reduce((n, r) => Math.max(n, Number(r.code.replace(/\D/g, "")) || 0), 0) + 1;

/* ───────── Setup ───────── */

function SetupCard({ ctx }: { ctx: EditorCtx }) {
  const { draft, update, editable, cat } = ctx;
  const hasProjectSvcs = draft.selections.some((s) => s.roomId === null);
  const fillProject = (tier: Tier) =>
    update((d) => {
      const have = new Set(d.selections.filter((s) => s.roomId === null).map((s) => s.serviceId));
      const add = projectSelections(cat.services, tier).filter((s) => !have.has(s.serviceId));
      return add.length ? { ...d, selections: [...d.selections, ...add] } : d;
    });
  return (
    <Section title="Setup" hint="Project-level drivers. Room-level settings override these where set.">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label className="label" htmlFor="s-cx">Project complexity</label>
          <select id="s-cx" className="field" disabled={!editable} value={draft.projectComplexity} onChange={(e) => update((d) => ({ ...d, projectComplexity: e.target.value as any }))}>
            {COMPLEXITY_LEVELS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div>
          <label className="label">Default revision rounds</label>
          <IntInput className="field" ariaLabel="Default revision rounds" disabled={!editable} value={draft.defaultRevisionRounds} onCommit={(v) => update((d) => ({ ...d, defaultRevisionRounds: v ?? 0 }))} />
        </div>
        <div className="sm:col-span-2">
          <label className="label" htmlFor="s-tax">Tax profile</label>
          <select id="s-tax" className="field" disabled={!editable} value={draft.taxProfileId ?? ""} onChange={(e) => update((d) => ({ ...d, taxProfileId: e.target.value || null }))}>
            <option value="">None selected — tax not calculated</option>
            {cat.taxProfiles.map((t) => <option key={t.id} value={t.id}>{t.name} ({formatPpm(t.ratePpm, 3)})</option>)}
          </select>
          <p className="mt-1 text-[11px] text-ink-2">Rates and taxability must be verified for the project location by a qualified tax professional.</p>
        </div>
      </div>
      {editable && (
        <div className="mt-4 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-2">{hasProjectSvcs ? "Add missing project-wide services up to:" : "Start with project-wide services up to:"}</span>
          {TIERS.map((t) => <button key={t} className="btn" onClick={() => fillProject(t)}>{TIER_LABEL[t]}</button>)}
        </div>
      )}
    </Section>
  );
}

/* ───────── Rooms ───────── */

function RoomsSection({ ctx }: { ctx: EditorCtx }) {
  const { draft, update, editable, cat } = ctx;
  const [tplKey, setTplKey] = useState(cat.roomTemplates[0]?.key ?? "");
  const [count, setCount] = useState(1);
  const totalSqft = draft.rooms.reduce((a, r) => a + r.sqft, 0);
  const addRooms = () => {
    const tpl = cat.roomTemplates.find((t) => t.key === tplKey);
    if (!tpl) return;
    update((d) => {
      let n = nextRoomNumber(d.rooms);
      const first = roomFromTemplate(tpl, n++);
      first.revisionRounds = d.defaultRevisionRounds;
      if (count > 1) first.name = `${tpl.name} 1`;
      const rooms = [...d.rooms, first];
      let selections = [...d.selections, ...selectionsForRoom(first, tpl, cat.services)];
      for (let i = 1; i < count; i++) {
        const rep = repeatRoom(first, selections, n++, randomId, rooms);
        rooms.push(rep.room);
        selections = [...selections, ...rep.selections];
      }
      return { ...d, rooms, selections };
    });
  };
  return (
    <Section
      title={`Rooms (${draft.rooms.length})`}
      hint={`${totalSqft.toLocaleString("en-US")} sq ft. Repeated rooms reuse the original's design work at each service's reuse rate.`}
      actions={
        editable && (
          <>
            <select className="field w-56" aria-label="Room template" value={tplKey} onChange={(e) => setTplKey(e.target.value)}>
              {cat.roomTemplates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
            </select>
            <span className="w-16"><IntInput className="field" ariaLabel="How many" value={count} onCommit={(v) => setCount(Math.max(1, Math.min(50, v ?? 1)))} /></span>
            <button className="btn-primary" onClick={addRooms}>Add {count > 1 ? `${count} rooms` : "room"}</button>
          </>
        )
      }
    >
      {draft.rooms.length === 0 ? (
        <p className="rounded-lg border border-dashed border-sage-2 p-6 text-center text-sm text-ink-2">
          Add rooms from templates. Each template suggests services, deliverables and hours; every suggestion is editable.
        </p>
      ) : (
        <div className="space-y-3">
          {draft.rooms.map((r) => <RoomCard key={r.id} room={r} ctx={ctx} />)}
        </div>
      )}
    </Section>
  );
}

function RoomCard({ room, ctx }: { room: Room; ctx: EditorCtx }) {
  const { draft, update, editable, cat, lineById, issuesByRef } = ctx;
  const [open, setOpen] = useState(draft.rooms.length <= 6);
  const sels = draft.selections.filter((s) => s.roomId === room.id);
  const lines = sels.map((s) => lineById.get(s.id)).filter((l): l is EstimateLine => !!l && !l.optional);
  const roomTotal = lines.reduce((a, l) => a + l.netCents, 0);
  const roomHours = lines.reduce((a, l) => a + l.hoursCh, 0);
  const source = room.repeatOfRoomId ? draft.rooms.find((r) => r.id === room.repeatOfRoomId) : null;
  const tplName = cat.roomTemplates.find((t) => t.key === room.templateKey)?.name ?? room.templateKey;
  const roomIssues = issuesByRef.get(room.id) ?? [];
  const set = (patch: Partial<Room>) => update((d) => ({ ...d, rooms: d.rooms.map((r) => (r.id === room.id ? { ...r, ...patch } : r)) }));
  const remove = () => {
    const dependents = draft.rooms.filter((r) => r.repeatOfRoomId === room.id);
    if (!confirm(`Remove ${room.name}${dependents.length ? ` and unlink ${dependents.length} repeated room(s)` : ""}? You can undo this.`)) return;
    update((d) => ({
      ...d,
      rooms: d.rooms.filter((r) => r.id !== room.id).map((r) => (r.repeatOfRoomId === room.id ? { ...r, repeatOfRoomId: null } : r)),
      selections: d.selections.filter((s) => s.roomId !== room.id),
      customLines: d.customLines.map((c) => (c.roomId === room.id ? { ...c, roomId: null } : c)),
      discounts: d.discounts.filter((x) => !(x.scope === "room" && x.targetId === room.id)),
    }));
  };
  const duplicate = () =>
    update((d) => {
      const rep = repeatRoom(room, d.selections, nextRoomNumber(d.rooms), randomId, d.rooms);
      const idx = d.rooms.findIndex((r) => r.id === room.id);
      const rooms = [...d.rooms];
      rooms.splice(idx + 1, 0, rep.room);
      return { ...d, rooms, selections: [...d.selections, ...rep.selections] };
    });
  const used = new Set(sels.map((s) => s.serviceId));
  const addable = cat.services.filter((s) => !s.archived && s.scope === "room" && !used.has(s.id));
  return (
    <div className={`rounded-lg border ${roomIssues.some((i) => i.level === "error") ? "border-alert" : "border-sage-light"} bg-ivory/60`}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button className="btn-ghost" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? "Collapse room" : "Expand room"}>{open ? "▾" : "▸"}</button>
        <span className="num text-xs text-ink-2">{room.code}</span>
        <input className="field-sm min-w-[12rem] flex-1 font-medium" aria-label="Room name" disabled={!editable} value={room.name} onChange={(e) => set({ name: e.target.value })} />
        <span className="w-24"><IntInput ariaLabel={`${room.name} square feet`} disabled={!editable} value={room.sqft} onCommit={(v) => set({ sqft: v ?? 0 })} /></span>
        <span className="text-xs text-ink-2">sq ft</span>
        {source && <span title={`Same layout as ${source.name}: reuse-eligible design work is discounted`}><Badge tone="info">repeat</Badge></span>}
        <span className="num ml-auto text-sm font-medium">{formatCents(roomTotal)}</span>
        <span className="num w-16 text-right text-xs text-ink-2">{formatHours(roomHours)} h</span>
        {editable && (
          <>
            <button className="btn-ghost" onClick={duplicate} title="Add another room with the same layout (reuses design work)">Duplicate</button>
            <button className="btn-ghost text-alert" onClick={remove} aria-label={`Remove ${room.name}`}>Remove</button>
          </>
        )}
      </div>
      {open && (
        <div className="border-t border-sage-light px-3 pt-2 pb-3">
          <div className="mb-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
            <label>
              <span className="label">Type</span>
              <span className="block py-1 text-ink-2">{tplName}</span>
            </label>
            <label>
              <span className="label">Complexity</span>
              <select className="field-sm w-full" disabled={!editable} value={room.complexity} onChange={(e) => set({ complexity: e.target.value as any })}>
                {COMPLEXITY_LEVELS.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
            <label>
              <span className="label">Condition</span>
              <select className="field-sm w-full" disabled={!editable} value={room.condition} onChange={(e) => set({ condition: e.target.value as any })}>
                {CONDITIONS.map((c) => <option key={c} value={c}>{label(c)}</option>)}
              </select>
            </label>
            <label>
              <span className="label">Revisions</span>
              <IntInput ariaLabel={`${room.name} revision rounds`} disabled={!editable} value={room.revisionRounds} onCommit={(v) => set({ revisionRounds: v ?? 0 })} />
            </label>
            <label>
              <span className="label">Repeat of</span>
              <select className="field-sm w-full" disabled={!editable} value={room.repeatOfRoomId ?? ""} onChange={(e) => set({ repeatOfRoomId: e.target.value || null })}>
                <option value="">— original design —</option>
                {draft.rooms.filter((r) => r.id !== room.id && !r.repeatOfRoomId).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </label>
          </div>
          {roomIssues.map((i, k) => <IssueLine key={k} issue={i} />)}
          <ServiceTable sels={sels} ctx={ctx} />
          {editable && addable.length > 0 && (
            <AddService services={addable} onAdd={(s) => update((d) => ({ ...d, selections: [...d.selections, newSelection(s, room.id)] }))} />
          )}
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-ink-2">Notes, exclusions and dependencies</summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-3">
              {(["notes", "exclusions", "dependencies"] as const).map((k) => (
                <label key={k} className="text-xs">
                  <span className="label">{k}</span>
                  <textarea className="field" rows={3} disabled={!editable} value={room[k]} onChange={(e) => set({ [k]: e.target.value })} />
                </label>
              ))}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}

const newSelection = (s: ServiceTemplate, roomId: string | null): ServiceSelection => ({
  id: randomId(), serviceId: s.id, roomId, billing: { method: s.defaultBilling }, tier: s.tier, optional: false,
});

function AddService({ services, onAdd }: { services: ServiceTemplate[]; onAdd: (s: ServiceTemplate) => void }) {
  return (
    <select
      className="field-sm mt-2 w-full max-w-sm text-ink-2"
      aria-label="Add a service"
      value=""
      onChange={(e) => {
        const s = services.find((x) => x.id === e.target.value);
        if (s) onAdd(s);
      }}
    >
      <option value="">+ Add a service…</option>
      {services.map((s) => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
    </select>
  );
}

/* ───────── Service lines ───────── */

function ServiceTable({ sels, ctx }: { sels: ServiceSelection[]; ctx: EditorCtx }) {
  if (!sels.length) return <p className="py-2 text-xs text-ink-2">No services selected.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[660px] table-fixed text-[13px]">
        <thead className="text-left text-[10px] tracking-wider text-sage uppercase">
          <tr>
            <th className="py-1 pr-2 font-semibold">Service</th>
            <th className="w-[6.5rem] py-1 pr-2 font-semibold">Hours</th>
            <th className="w-32 py-1 pr-2 font-semibold">Billing</th>
            <th className="w-[6.5rem] py-1 pr-2 font-semibold">Price basis</th>
            <th className="w-[6.5rem] py-1 pr-2 font-semibold">Tier</th>
            <th className="w-[5.5rem] py-1 pr-1 text-right font-semibold">Amount</th>
            <th className="w-7" />
          </tr>
        </thead>
        <tbody>
          {sels.map((s) => <ServiceRow key={s.id} sel={s} ctx={ctx} />)}
        </tbody>
      </table>
    </div>
  );
}

function ServiceRow({ sel, ctx }: { sel: ServiceSelection; ctx: EditorCtx }) {
  const { update, editable, lineById, issuesByRef, svcById } = ctx;
  const [why, setWhy] = useState(false);
  const svc = svcById.get(sel.serviceId);
  const line = lineById.get(sel.id);
  const issues = issuesByRef.get(sel.id) ?? [];
  const set = (patch: Partial<ServiceSelection>) => update((d) => ({ ...d, selections: d.selections.map((x) => (x.id === sel.id ? { ...x, ...patch } : x)) }));
  const setBilling = (patch: Partial<ServiceSelection["billing"]>) => set({ billing: { ...sel.billing, ...patch } });
  const overridden = sel.hoursOverrideCh !== undefined;
  const b = sel.billing;
  return (
    <>
      <tr className={`border-t border-sage-light align-top ${sel.optional ? "text-ink-2" : ""}`}>
        <td className="py-1.5 pr-2">
          <div className="font-medium">{svc?.name ?? "Unknown service"}</div>
          <div className="text-[11px] text-ink-2">
            {svc?.code} · {line?.role ?? svc?.role}
            {line?.qualifiedProfessional && <span className="ml-1 text-amber" title={line.qualifiedProfessional}>· qualified professional</span>}
          </div>
        </td>
        <td className="py-1.5 pr-2">
          <HoursInput
            ariaLabel={`${svc?.name} hours`}
            disabled={!editable}
            value={sel.hoursOverrideCh}
            placeholder={line ? formatHours(line.suggestedCh) : ""}
            onCommit={(v) => set({ hoursOverrideCh: v, overrideReason: v === undefined ? undefined : sel.overrideReason })}
          />
          <button className="mt-0.5 text-[11px] text-sage underline-offset-2 hover:underline" onClick={() => setWhy(!why)} aria-expanded={why}>
            {overridden && line ? `suggested ${formatHours(line.suggestedCh)} h · ` : ""}why?
          </button>
        </td>
        <td className="py-1.5 pr-2">
          <select className="field-sm w-full" aria-label={`${svc?.name} billing method`} disabled={!editable} value={b.method} onChange={(e) => set({ billing: { method: e.target.value as BillingMethod } })}>
            {SERVICE_BILLING_METHODS.map((x) => <option key={x} value={x}>{label(x)}</option>)}
          </select>
          {line?.capCents != null && <div className="mt-0.5 text-[11px] text-ink-2">NTE {formatCents(line.capCents)}</div>}
        </td>
        <td className="py-1.5 pr-2">
          {b.method === "fixed_fee" && <MoneyInput ariaLabel="Fixed fee" disabled={!editable} value={b.fixedFeeCents} placeholder={line ? (line.grossCents / 100).toFixed(2) : ""} onCommit={(v) => setBilling({ fixedFeeCents: v })} />}
          {b.method === "capped_hourly" && <HoursInput ariaLabel="Cap hours" disabled={!editable} value={b.capCh} placeholder={line ? `cap ${formatHours(line.hoursCh)}` : "cap"} onCommit={(v) => setBilling({ capCh: v })} />}
          {(b.method === "per_room" || b.method === "per_sqft" || b.method === "per_deliverable" || b.method === "retainer") && (
            <MoneyInput ariaLabel="Unit price" disabled={!editable} value={b.unitPriceCents} placeholder={line ? (line.unitPriceCents / 100).toFixed(2) : ""} onCommit={(v) => setBilling({ unitPriceCents: v })} />
          )}
          {b.method === "retainer" && <IntInput ariaLabel="Months" disabled={!editable} value={b.months} placeholder="months" onCommit={(v) => setBilling({ months: v && v > 0 ? v : undefined })} />}
          {b.method === "per_deliverable" && (
            <IntInput ariaLabel={svc?.deliverableLabel || "Deliverables"} disabled={!editable} value={sel.deliverables} placeholder={`${svc?.defaultDeliverables ?? 0} ${svc?.deliverableLabel ?? ""}`} onCommit={(v) => set({ deliverables: v })} />
          )}
          {(b.method === "hourly_estimated" || b.method === "actual_hourly" || b.method === "capped_hourly") && line && (
            <div className="mt-0.5 text-[11px] text-ink-2">{formatCents(line.clientRateCents)}/h</div>
          )}
        </td>
        <td className="py-1.5 pr-2">
          <select className="field-sm w-full" aria-label="Tier" disabled={!editable} value={sel.tier} onChange={(e) => set({ tier: e.target.value as Tier })}>
            {TIERS.map((t) => <option key={t} value={t}>{TIER_LABEL[t]}</option>)}
          </select>
          <label className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-2">
            <input type="checkbox" disabled={!editable} checked={sel.optional} onChange={(e) => set({ optional: e.target.checked })} /> optional
          </label>
        </td>
        <td className="num py-1.5 pr-2 text-right">
          {line ? formatCents(line.netCents) : "—"}
          {line && line.netCents !== line.grossCents && <div className="text-[11px] text-ink-2 line-through">{formatCents(line.grossCents)}</div>}
          {ctx.canSeeCosts && line && line.laborCostCents > 0 && <div className="text-[11px] text-ink-2" title="Labor cost (internal)">cost {formatCents(line.laborCostCents + line.overheadCents)}</div>}
        </td>
        <td className="py-1.5 text-right">
          {editable && (
            <button className="btn-ghost" aria-label={`Remove ${svc?.name}`} onClick={() => update((d) => ({ ...d, selections: d.selections.filter((x) => x.id !== sel.id), discounts: d.discounts.filter((x) => !(x.scope === "line" && x.targetId === sel.id)) }))}>✕</button>
          )}
        </td>
      </tr>
      {overridden && (
        <tr>
          <td />
          <td colSpan={5} className="pb-1.5">
            <input
              className={`field-sm w-full ${!sel.overrideReason?.trim() ? "border-amber" : ""}`}
              aria-label="Reason for hours override"
              placeholder="Reason for changing the suggested hours (required)"
              disabled={!editable}
              value={sel.overrideReason ?? ""}
              onChange={(e) => set({ overrideReason: e.target.value })}
            />
          </td>
        </tr>
      )}
      {(why || issues.length > 0) && (
        <tr>
          <td />
          <td colSpan={5} className="pb-2">
            {issues.map((i, k) => <IssueLine key={k} issue={i} />)}
            {why && line && (
              <div className="rounded-md bg-sage-light/50 p-2 text-[11px] text-ink-2">
                <div className="grid grid-cols-[1fr_auto] gap-x-4">
                  {line.breakdown.map((x, k) => (
                    <div key={k} className="contents">
                      <span>{x.label}</span>
                      <span className="num text-right">{formatHours(x.ch)} h</span>
                    </div>
                  ))}
                </div>
                {line.reasons.length > 0 && <ul className="mt-1 list-disc pl-4">{line.reasons.map((r, k) => <li key={k}>{r}</li>)}</ul>}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function ProjectServices({ ctx }: { ctx: EditorCtx }) {
  const { draft, update, editable, cat, lineById } = ctx;
  const sels = draft.selections.filter((s) => s.roomId === null);
  const used = new Set(sels.map((s) => s.serviceId));
  const addable = cat.services.filter((s) => !s.archived && s.scope === "project" && !used.has(s.id));
  const total = sels.reduce((a, s) => {
    const l = lineById.get(s.id);
    return a + (l && !l.optional ? l.netCents : 0);
  }, 0);
  return (
    <Section title="Project-wide services" hint={`Discovery, programming, coordination and implementation charged once per project · ${formatCents(total)}`}>
      <ServiceTable sels={sels} ctx={ctx} />
      {editable && addable.length > 0 && <AddService services={addable} onAdd={(s) => update((d) => ({ ...d, selections: [...d.selections, newSelection(s, null)] }))} />}
    </Section>
  );
}

/* ───────── Custom lines: furniture, fabrication, reimbursables ───────── */

function CustomLines({ ctx }: { ctx: EditorCtx }) {
  const { draft, update, editable, lineById, issuesByRef, canSeeCosts } = ctx;
  const add = (kind: CustomLineKind) =>
    update((d) => ({
      ...d,
      customLines: [
        ...d.customLines,
        {
          id: randomId(), kind, label: KIND_LABEL[kind], description: "", roomId: null, quantity: 1, unitCostCents: 0,
          ...(kind === "merchandise" ? { purchasingModel: "studio_resale" as const } : {}),
          taxClass: KIND_TAX[kind], tier: "essential", optional: false,
        },
      ],
    }));
  const set = (id: string, patch: Partial<CustomLine>) => update((d) => ({ ...d, customLines: d.customLines.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  return (
    <Section
      title="Furniture, fabrication and other lines"
      hint={canSeeCosts ? "Client-direct purchases appear as a budget only — never Otherwell revenue." : "Costs and markups are visible to the owner and financial administrator only."}
      actions={editable && (
        <select className="field w-56" aria-label="Add a line" value="" onChange={(e) => e.target.value && add(e.target.value as CustomLineKind)}>
          <option value="">+ Add a line…</option>
          {CUSTOM_LINE_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
        </select>
      )}
    >
      {draft.customLines.length === 0 ? (
        <p className="text-xs text-ink-2">No furniture, fabrication, reimbursable or allowance lines.</p>
      ) : (
        <div className="space-y-2">
          {draft.customLines.map((c) => {
            const line = lineById.get(c.id);
            const goods = c.kind === "merchandise" || c.kind === "fabrication";
            return (
              <div key={c.id} className="rounded-lg border border-sage-light bg-ivory/60 p-2.5 text-[13px]">
                <div className="grid gap-2 sm:grid-cols-[1.4fr_1fr_1fr_auto]">
                  <label>
                    <span className="label">{KIND_LABEL[c.kind]}</span>
                    <input className="field-sm w-full" aria-label="Line label" disabled={!editable} value={c.label} onChange={(e) => set(c.id, { label: e.target.value })} />
                  </label>
                  <label>
                    <span className="label">Room</span>
                    <select className="field-sm w-full" disabled={!editable} value={c.roomId ?? ""} onChange={(e) => set(c.id, { roomId: e.target.value || null })}>
                      <option value="">Project-wide</option>
                      {draft.rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </label>
                  <label>
                    <span className="label">Tax class</span>
                    <select className={`field-sm w-full ${c.taxClass === "unclassified" ? "border-alert" : ""}`} disabled={!editable} value={c.taxClass} onChange={(e) => set(c.id, { taxClass: e.target.value as any })}>
                      {TAX_CLASSES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
                    </select>
                  </label>
                  <div className="text-right">
                    <span className="label">Amount</span>
                    <div className="num py-1 font-medium">{line ? formatCents(line.clientDirect ? line.grossCents : line.netCents) : "—"}</div>
                    {line?.clientDirect && <div className="text-[11px] text-ink-2">client budget</div>}
                  </div>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-6">
                  <label>
                    <span className="label">Qty</span>
                    <IntInput ariaLabel="Quantity" disabled={!editable} value={c.quantity} onCommit={(v) => set(c.id, { quantity: v ?? 0 })} />
                  </label>
                  {canSeeCosts && (
                    <label>
                      <span className="label">Unit cost</span>
                      <MoneyInput ariaLabel="Unit cost" disabled={!editable} value={c.unitCostCents} onCommit={(v) => set(c.id, { unitCostCents: v ?? 0 })} />
                    </label>
                  )}
                  {canSeeCosts && c.kind !== "reimbursable" && c.kind !== "allowance" && (
                    <label>
                      <span className="label">Markup</span>
                      <PercentInput ariaLabel="Markup" disabled={!editable} value={c.markupPpm} onCommit={(v) => set(c.id, { markupPpm: v })} />
                    </label>
                  )}
                  <label>
                    <span className="label">Unit price</span>
                    <MoneyInput ariaLabel="Unit price" disabled={!editable} value={c.unitPriceCents} placeholder={line ? (line.unitPriceCents / 100).toFixed(2) : ""} onCommit={(v) => set(c.id, { unitPriceCents: v })} />
                  </label>
                  {c.kind === "merchandise" && (
                    <label className="col-span-2 sm:col-span-1">
                      <span className="label">Purchasing</span>
                      <select className="field-sm w-full" disabled={!editable} value={c.purchasingModel ?? "studio_resale"} onChange={(e) => set(c.id, { purchasingModel: e.target.value as any })}>
                        {PURCHASING_MODELS.map((p) => <option key={p} value={p}>{label(p)}</option>)}
                      </select>
                    </label>
                  )}
                  <label>
                    <span className="label">Tier</span>
                    <select className="field-sm w-full" disabled={!editable} value={c.tier} onChange={(e) => set(c.id, { tier: e.target.value as Tier })}>
                      {TIERS.map((t) => <option key={t} value={t}>{TIER_LABEL[t]}</option>)}
                    </select>
                  </label>
                  <div className="flex items-end justify-between gap-2">
                    <label className="flex items-center gap-1 pb-1 text-[11px] text-ink-2">
                      <input type="checkbox" disabled={!editable} checked={c.optional} onChange={(e) => set(c.id, { optional: e.target.checked })} /> optional
                    </label>
                    {editable && <button className="btn-ghost text-alert" aria-label={`Remove ${c.label}`} onClick={() => update((d) => ({ ...d, customLines: d.customLines.filter((x) => x.id !== c.id), discounts: d.discounts.filter((x) => !(x.scope === "line" && x.targetId === c.id)) }))}>✕</button>}
                  </div>
                </div>
                {goods && !canSeeCosts && <p className="mt-1 text-[11px] text-ink-2">Pricing for goods is set by the owner or financial administrator.</p>}
                {(issuesByRef.get(c.id) ?? []).map((i, k) => <IssueLine key={k} issue={i} />)}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

/* ───────── Discounts ───────── */

function Discounts({ ctx, result }: { ctx: EditorCtx; result: EstimateResult }) {
  const { draft, update, editable, issuesByRef } = ctx;
  const applied = new Map<string, number>();
  for (const l of [...result.lines, ...result.optionalLines]) for (const d of l.discounts) applied.set(d.discountId, (applied.get(d.discountId) ?? 0) + d.cents);
  const targets = (d: Discount) =>
    d.scope === "room"
      ? draft.rooms.map((r) => ({ id: r.id, name: r.name }))
      : d.scope === "line"
        ? [
            ...draft.selections.map((s) => ({ id: s.id, name: `${ctx.svcById.get(s.serviceId)?.name ?? "Service"}${s.roomId ? ` — ${draft.rooms.find((r) => r.id === s.roomId)?.name ?? ""}` : ""}` })),
            ...draft.customLines.map((c) => ({ id: c.id, name: c.label })),
          ]
        : [];
  const set = (id: string, patch: Partial<Discount>) => update((d) => ({ ...d, discounts: d.discounts.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  return (
    <Section
      title="Discounts"
      hint="Founding, returning, portfolio, multi-location and promotional discounts never stack — the larger applies. Manual adjustments need owner approval. Goods are excluded unless chosen."
      actions={editable && (
        <button className="btn" onClick={() => update((d) => ({ ...d, discounts: [...d.discounts, { id: randomId(), reason: "founding", scope: "project", targetId: null, kind: "percent", valuePpm: 100_000, note: "", appliesToGoods: false }] }))}>
          + Add discount
        </button>
      )}
    >
      {draft.discounts.length === 0 ? (
        <p className="text-xs text-ink-2">No discounts.</p>
      ) : (
        <div className="space-y-2">
          {draft.discounts.map((d) => (
            <div key={d.id} className="rounded-lg border border-sage-light bg-ivory/60 p-2.5 text-[13px]">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                <label>
                  <span className="label">Reason</span>
                  <select className="field-sm w-full" disabled={!editable} value={d.reason} onChange={(e) => set(d.id, { reason: e.target.value as any })}>
                    {DISCOUNT_REASONS.map((r) => <option key={r} value={r}>{label(r)}</option>)}
                  </select>
                </label>
                <label>
                  <span className="label">Applies to</span>
                  <select className="field-sm w-full" disabled={!editable} value={d.scope} onChange={(e) => set(d.id, { scope: e.target.value as any, targetId: null })}>
                    <option value="project">Whole project</option>
                    <option value="room">One room</option>
                    <option value="line">One line</option>
                  </select>
                </label>
                {d.scope !== "project" && (
                  <label className="col-span-2">
                    <span className="label">Target</span>
                    <select className={`field-sm w-full ${!d.targetId ? "border-amber" : ""}`} disabled={!editable} value={d.targetId ?? ""} onChange={(e) => set(d.id, { targetId: e.target.value || null })}>
                      <option value="">Choose…</option>
                      {targets(d).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </label>
                )}
                <label>
                  <span className="label">Type</span>
                  <select className="field-sm w-full" disabled={!editable} value={d.kind} onChange={(e) => set(d.id, e.target.value === "percent" ? { kind: "percent", amountCents: undefined, valuePpm: 100_000 } : { kind: "amount", valuePpm: undefined, amountCents: 0 })}>
                    <option value="percent">Percent</option>
                    <option value="amount">Fixed amount</option>
                  </select>
                </label>
                <label>
                  <span className="label">Value</span>
                  {d.kind === "percent" ? (
                    <PercentInput ariaLabel="Discount percent" disabled={!editable} value={d.valuePpm} onCommit={(v) => set(d.id, { valuePpm: v ?? 0 })} />
                  ) : (
                    <MoneyInput ariaLabel="Discount amount" disabled={!editable} value={d.amountCents} onCommit={(v) => set(d.id, { amountCents: v ?? 0 })} />
                  )}
                </label>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <input
                  className={`field-sm min-w-0 flex-1 ${(d.reason === "manual" || d.reason === "scope_reduction") && !d.note.trim() ? "border-amber" : ""}`}
                  aria-label="Discount note"
                  placeholder={d.reason === "manual" || d.reason === "scope_reduction" ? "Note (required)" : "Note"}
                  disabled={!editable}
                  value={d.note}
                  onChange={(e) => set(d.id, { note: e.target.value })}
                />
                <label className="flex items-center gap-1 text-[11px] text-ink-2">
                  <input type="checkbox" disabled={!editable} checked={d.appliesToGoods} onChange={(e) => set(d.id, { appliesToGoods: e.target.checked })} /> include goods
                </label>
                <span className="num text-sm font-medium">−{formatCents(applied.get(d.id) ?? 0)}</span>
                {editable && <button className="btn-ghost text-alert" aria-label="Remove discount" onClick={() => update((x) => ({ ...x, discounts: x.discounts.filter((y) => y.id !== d.id) }))}>✕</button>}
              </div>
              {(issuesByRef.get(d.id) ?? []).map((i, k) => <IssueLine key={k} issue={i} />)}
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

/* ───────── Payment schedule ───────── */

function Schedule({ ctx, result }: { ctx: EditorCtx; result: EstimateResult }) {
  const { draft, update, editable } = ctx;
  const amount = new Map(result.schedule.map((s) => [s.milestoneId, s.amountCents]));
  const sums = { services: 0, goods: 0 };
  for (const ms of draft.milestones) sums[ms.basis] += ms.sharePpm;
  const set = (id: string, patch: Partial<DraftInputs["milestones"][number]>) => update((d) => ({ ...d, milestones: d.milestones.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
  return (
    <Section
      title="Payment schedule"
      hint={
        <>
          Shares must total exactly 100% for each basis. Services: <b className={sums.services === PPM_ONE ? "" : "text-alert"}>{formatPpm(sums.services)}</b> · Goods:{" "}
          <b className={sums.goods === PPM_ONE || sums.goods === 0 ? "" : "text-alert"}>{formatPpm(sums.goods)}</b>
        </>
      }
      actions={editable && (
        <button className="btn" onClick={() => update((d) => ({ ...d, milestones: [...d.milestones, { id: randomId(), label: "Milestone", basis: "services", sharePpm: 0, trigger: "" }] }))}>
          + Milestone
        </button>
      )}
    >
      <div className="space-y-1.5">
        {draft.milestones.map((ms) => (
          <div key={ms.id} className="grid grid-cols-[1.4fr_7rem_6rem_1.4fr_6.5rem_auto] items-center gap-2 text-[13px]">
            <input className="field-sm" aria-label="Milestone label" disabled={!editable} value={ms.label} onChange={(e) => set(ms.id, { label: e.target.value })} />
            <select className="field-sm" aria-label="Basis" disabled={!editable} value={ms.basis} onChange={(e) => set(ms.id, { basis: e.target.value as any })}>
              <option value="services">services</option>
              <option value="goods">goods</option>
            </select>
            <PercentInput ariaLabel="Share" disabled={!editable} value={ms.sharePpm} onCommit={(v) => set(ms.id, { sharePpm: v ?? 0 })} />
            <input className="field-sm" aria-label="Trigger" placeholder="Due when…" disabled={!editable} value={ms.trigger} onChange={(e) => set(ms.id, { trigger: e.target.value })} />
            <span className="num text-right">{formatCents(amount.get(ms.id) ?? 0)}</span>
            {editable ? <button className="btn-ghost" aria-label="Remove milestone" onClick={() => update((d) => ({ ...d, milestones: d.milestones.filter((x) => x.id !== ms.id) }))}>✕</button> : <span />}
          </div>
        ))}
      </div>
    </Section>
  );
}

/* ───────── Proposal text ───────── */

function ProposalText({ ctx }: { ctx: EditorCtx }) {
  const { draft, update, editable } = ctx;
  const fields: [keyof DraftInputs["proposal"], string][] = [
    ["objectives", "Project objectives"],
    ["clientResponsibilities", "Client responsibilities"],
    ["exclusions", "Exclusions"],
    ["revisionPolicy", "Revision policy"],
    ["additionalWorkPolicy", "Additional work"],
    ["billingIncrementNote", "Billing increments"],
  ];
  return (
    <Section title="Proposal text" hint="Appears in the client proposal. Default terms are a starting point and should be reviewed by counsel.">
      <div className="grid gap-3 md:grid-cols-2">
        {fields.map(([k, l]) => (
          <label key={k} className={k === "objectives" ? "md:col-span-2" : ""}>
            <span className="label">{l}</span>
            <textarea className="field" rows={k === "objectives" ? 3 : 4} disabled={!editable} value={draft.proposal[k]} onChange={(e) => update((d) => ({ ...d, proposal: { ...d.proposal, [k]: e.target.value } }))} />
          </label>
        ))}
      </div>
    </Section>
  );
}

/* ───────── Sidebar ───────── */

function Row({ k, v, strong, muted, tone }: { k: ReactNode; v: ReactNode; strong?: boolean; muted?: boolean; tone?: string }) {
  return (
    <div className={`flex justify-between gap-3 py-0.5 ${strong ? "font-semibold" : ""} ${muted ? "text-ink-2" : ""} ${tone ?? ""}`}>
      <span>{k}</span>
      <span className="num text-right">{v}</span>
    </div>
  );
}

function marginTone(p: number | null | undefined, s: { targetMarginPpm: number; restrictedMarginPpm: number }) {
  if (p == null) return "";
  return p < s.restrictedMarginPpm ? "text-alert" : p < s.targetMarginPpm ? "text-amber" : "text-forest";
}

function Totals({ result, canSeeCosts, settings }: { result: EstimateResult; canSeeCosts: boolean; settings: Catalog["settings"] }) {
  const t = result.totals;
  return (
    <div className="card p-4 text-sm">
      <h3 className="h-serif mb-2 text-lg">Totals</h3>
      <Row k="Professional services" v={formatCents(t.servicesRevenueCents)} />
      {t.merchandiseRevenueCents > 0 && <Row k="Furniture & merchandise" v={formatCents(t.merchandiseRevenueCents)} />}
      {t.fabricationRevenueCents > 0 && <Row k="Fabrication" v={formatCents(t.fabricationRevenueCents)} />}
      {t.procurementRevenueCents > 0 && <Row k="Procurement" v={formatCents(t.procurementRevenueCents)} />}
      {t.reimbursableCents > 0 && <Row k="Reimbursables" v={formatCents(t.reimbursableCents)} />}
      {t.allowanceCents > 0 && <Row k="Allowances" v={formatCents(t.allowanceCents)} />}
      {t.discountCents > 0 && <Row k="Discounts (included above)" v={`−${formatCents(t.discountCents)}`} muted />}
      <div className="my-1.5 border-t border-sage-light" />
      <Row k="Contract value (pre-tax)" v={formatCents(t.contractCents)} strong />
      <Row k="Estimated tax" v={formatCents(t.taxCents)} muted />
      <Row k="Total with tax" v={formatCents(t.totalWithTaxCents)} strong />
      <div className="my-1.5 border-t border-sage-light" />
      {t.optionalAddOnsCents > 0 && <Row k="Optional add-ons (not included)" v={formatCents(t.optionalAddOnsCents)} muted />}
      {t.clientDirectBudgetCents > 0 && <Row k="Client-direct furniture budget" v={formatCents(t.clientDirectBudgetCents)} muted />}
      <Row k="Estimated hours" v={`${formatHours(t.totalHoursCh)} h`} muted />
      {t.effectiveHourlyCents != null && <Row k="Effective hourly (services)" v={formatCents(t.effectiveHourlyCents)} muted />}
      {t.feePerSqftCents != null && <Row k={`Fee per sq ft (${t.totalSqft.toLocaleString("en-US")})`} v={formatCents(t.feePerSqftCents)} muted />}
      {canSeeCosts && t.services && (
        <>
          <div className="mt-3 mb-1 flex items-center justify-between">
            <h4 className="label mb-0">Internal — margins</h4>
            <span className="text-[10px] text-ink-2">target {formatPpm(settings.targetMarginPpm, 0)} · floor {formatPpm(settings.restrictedMarginPpm, 0)}</span>
          </div>
          <Row k="Services margin" v={formatPpm(t.services.marginPpm)} tone={marginTone(t.services.marginPpm, settings)} strong />
          <Row k="Services contribution" v={formatCents(t.services.contributionCents)} muted />
          {t.goods.revenueCents > 0 && <Row k="Goods margin" v={formatPpm(t.goods.marginPpm)} tone={marginTone(t.goods.marginPpm, settings)} />}
          <Row k="Blended margin (services + goods)" v={formatPpm(t.blended.marginPpm)} muted />
          <Row k="Projected contribution" v={formatCents(t.blended.contributionCents)} muted />
          <Row k="Break-even (services)" v={formatCents(t.breakEvenServicesCents)} muted />
          <Row k="Minimum sustainable price" v={formatCents(t.minimumSustainableCents)} muted />
          <Row k="Target price" v={formatCents(t.targetPriceCents)} muted />
          <Row k="Discount headroom at target" v={formatCents(t.discountHeadroomCents)} muted />
          <p className="mt-1 text-[10px] text-ink-2">Projected contribution before taxes and unallocated overhead — not net profit.</p>
        </>
      )}
    </div>
  );
}

function Approval({ result, version, isOwner, editable, onApprove }: { result: EstimateResult; version: VersionData["version"]; isOwner: boolean; editable: boolean; onApprove: () => void }) {
  if (!result.requiresOwnerApproval && !version.ownerApproval) return null;
  const approved = !!version.ownerApproval;
  return (
    <div className={`card p-4 text-sm ${approved ? "" : "border-amber"}`}>
      <h3 className="h-serif mb-1 text-lg">Owner approval</h3>
      {approved ? (
        <p className="text-ink-2">
          Approved by {version.ownerApproval!.actor_name} on {version.ownerApproval!.created_at.slice(0, 10)}. Any change to the estimate clears this approval.
        </p>
      ) : (
        <>
          <ul className="mb-2 list-disc pl-4 text-ink-2">{result.approvalReasons.map((r, k) => <li key={k}>{r}</li>)}</ul>
          {editable && isOwner && <button className="btn-primary" onClick={onApprove}>Review and approve…</button>}
          {editable && !isOwner && <p className="text-xs text-ink-2">The owner must approve before this can be issued.</p>}
        </>
      )}
    </div>
  );
}

function IssueLine({ issue }: { issue: Issue }) {
  const tone = issue.level === "error" ? "text-alert" : issue.level === "warning" ? "text-amber" : "text-ink-2";
  const icon = issue.level === "error" ? "●" : issue.level === "warning" ? "▲" : "i";
  return (
    <p className={`my-0.5 flex gap-1.5 text-[12px] ${tone}`}>
      <span aria-hidden>{icon}</span>
      <span>
        <span className="sr-only">{issue.level}: </span>
        {issue.message}
      </span>
    </p>
  );
}

function Issues({ issues }: { issues: Issue[] }) {
  const errors = issues.filter((i) => i.level === "error").length;
  if (!issues.length) return <div className="card p-4 text-sm text-ink-2">No issues found.</div>;
  return (
    <div className="card p-4">
      <h3 className="h-serif mb-1 text-lg">
        Checks {errors > 0 && <Badge tone="bad">{errors} blocking</Badge>}
      </h3>
      <div className="max-h-72 overflow-y-auto">{[...issues].sort((a, b) => rank(a) - rank(b)).map((i, k) => <IssueLine key={k} issue={i} />)}</div>
    </div>
  );
}
const rank = (i: Issue) => (i.level === "error" ? 0 : i.level === "warning" ? 1 : 2);

function Scenarios({ scenarios, canSeeCosts }: { scenarios: Scenario[]; canSeeCosts: boolean }) {
  return (
    <div className="card p-4 text-sm">
      <h3 className="h-serif mb-1 text-lg">Good · Better · Best</h3>
      <p className="mb-2 text-[11px] text-ink-2">The same scope filtered by deliverable tier — never inflated. Set each line's tier to shape the options.</p>
      <div className="grid grid-cols-3 gap-2">
        {scenarios.map((s) => (
          <div key={s.tier} className="rounded-md bg-ivory p-2">
            <div className="text-[11px] font-semibold tracking-wider text-sage uppercase">{TIER_LABEL[s.tier]}</div>
            <div className="num font-medium">{formatCents(s.contractCents, { cents: false })}</div>
            <div className="num text-[11px] text-ink-2">{formatHours(s.totalHoursCh)} h · {s.lineCount} lines</div>
            {canSeeCosts && s.servicesMarginPpm !== undefined && <div className="num text-[11px] text-ink-2">margin {formatPpm(s.servicesMarginPpm ?? null)}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Negotiation simulator: exact server-computed effect of one more discount. Nothing changes until "Apply". */
function Simulator({ ctx, result, settings, versionId, saved }: { ctx: EditorCtx; result: EstimateResult; settings: Catalog["settings"]; versionId: string; saved: boolean }) {
  const [pct, setPct] = useState<number | undefined>(100_000);
  const [reason, setReason] = useState<(typeof DISCOUNT_REASONS)[number]>("promotional");
  const [sim, setSim] = useState<null | { totals: EstimateResult["totals"]; requiresOwnerApproval: boolean; discountIssues: Issue[] }>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const discount = useMemo<Discount>(
    () => ({ id: "simulated", reason, scope: "project", targetId: null, kind: "percent", valuePpm: pct ?? 0, note: reason === "manual" || reason === "scope_reduction" ? "Negotiated adjustment" : "", appliesToGoods: false }),
    [pct, reason],
  );
  useEffect(() => {
    if (!saved || !pct) return setSim(null);
    let live = true;
    const h = setTimeout(() => {
      api<NonNullable<typeof sim>>(`/api/versions/${versionId}/simulate`, { body: discount })
        .then((r) => live && (setSim(r), setFailed(null)))
        .catch((e) => live && setFailed(e instanceof Error ? e.message : String(e)));
    }, 250);
    return () => {
      live = false;
      clearTimeout(h);
    };
  }, [discount, saved, versionId, result, pct]);
  const t = result.totals;
  return (
    <div className="card p-4 text-sm">
      <h3 className="h-serif mb-1 text-lg">Negotiation simulator</h3>
      <p className="mb-2 text-[11px] text-ink-2">Try one more project discount on professional services. Exact figures from the pricing engine; nothing changes until you apply it.</p>
      <div className="mb-2 grid grid-cols-2 gap-2">
        <PercentInput ariaLabel="Simulated discount" value={pct} onCommit={setPct} />
        <select className="field-sm" aria-label="Discount reason" value={reason} onChange={(e) => setReason(e.target.value as any)}>
          {DISCOUNT_REASONS.map((r) => <option key={r} value={r}>{label(r)}</option>)}
        </select>
      </div>
      {failed && <p className="text-[11px] text-alert">{failed}</p>}
      {!saved ? (
        <p className="text-[11px] text-ink-2">Waiting for changes to save…</p>
      ) : sim ? (
        <>
          <Row k="Contract now (pre-tax)" v={formatCents(t.contractCents)} muted />
          <Row k="Additional discount" v={`−${formatCents(Math.max(0, t.contractCents - sim.totals.contractCents))}`} muted />
          <Row k="Contract after (pre-tax)" v={formatCents(sim.totals.contractCents)} strong />
          {ctx.canSeeCosts && sim.totals.services && (
            <Row k="Services margin" v={`${formatPpm(t.services?.marginPpm ?? null)} → ${formatPpm(sim.totals.services.marginPpm)}`} tone={marginTone(sim.totals.services.marginPpm, settings)} strong />
          )}
          {sim.requiresOwnerApproval && <p className="mt-1 text-[11px] text-alert">Owner approval would be required.</p>}
          {sim.discountIssues.filter((i) => i.code.startsWith("DISCOUNT_")).map((i, k) => <IssueLine key={k} issue={i} />)}
        </>
      ) : (
        <p className="text-[11px] text-ink-2">Enter a percentage to see its effect.</p>
      )}
      <button
        className="btn mt-2 w-full justify-center"
        disabled={!pct}
        onClick={() => ctx.update((d) => ({ ...d, discounts: [...d.discounts, { ...discount, id: randomId() }] }))}
      >
        Apply as a discount
      </button>
    </div>
  );
}

/* ───────── Modals ───────── */

function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return [busy, run] as const;
}

function SubmitModal({ result, validDays, onClose, onSubmit }: { result: EstimateResult; validDays: number; onClose: () => void; onSubmit: () => Promise<void> }) {
  const [busy, run] = useBusy();
  const errors = result.issues.filter((i) => i.level === "error");
  return (
    <Modal title="Issue proposal" onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p>
          Issuing freezes this revision as an immutable snapshot (with a SHA-256 fingerprint), sets it valid for {validDays} days and creates a secure client link. Any later change requires a new revision.
        </p>
        <p className="rounded-md bg-sage-light/60 p-2 text-xs">
          Contract value {formatCents(result.totals.contractCents)} pre-tax · {formatCents(result.totals.totalWithTaxCents)} with estimated tax. Nothing is emailed — you share the link yourself.
        </p>
        {errors.length > 0 && (
          <div className="rounded-md border border-alert p-2">
            <p className="mb-1 font-medium text-alert">Resolve these first:</p>
            {errors.map((i, k) => <IssueLine key={k} issue={i} />)}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || errors.length > 0} onClick={() => run(onSubmit)}>{busy ? "Issuing…" : "Issue proposal"}</button>
        </div>
      </div>
    </Modal>
  );
}

function LinkModal({ link, onClose }: { link: string; onClose: () => void }) {
  return (
    <Modal title="Client link" onClose={onClose}>
      <p className="mb-2 text-sm">Share this link with the client. It is shown only once — the server stores only a hash. Anyone with the link can view the proposal until it expires or is revoked.</p>
      <div className="flex gap-2">
        <input className="field num text-xs" readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Client link" />
        <button className="btn" onClick={() => navigator.clipboard.writeText(link).then(() => toast("Copied"), () => toast("Select and copy the link", "error"))}>Copy</button>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <a className="btn" href={link} target="_blank" rel="noreferrer">Open client view</a>
        <button className="btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

function DecisionModal({ kind, onClose, onSubmit }: { kind: "accept" | "reject"; onClose: () => void; onSubmit: (b: { name: string; email: string; note: string }) => Promise<void> }) {
  const [f, setF] = useState({ name: "", email: "", note: "" });
  const [busy, run] = useBusy();
  return (
    <Modal title={kind === "accept" ? "Record client acceptance" : "Record client decline"} onClose={onClose}>
      <form className="space-y-3 text-sm" onSubmit={(e) => (e.preventDefault(), run(() => onSubmit(f)))}>
        <p className="text-ink-2">
          {kind === "accept"
            ? "Use this when the client accepted outside the portal (e.g. a signed PDF). Acceptance locks the rate card, creates approved contract lines and activates the project."
            : "Record that the client declined this revision. You can create a new revision afterwards."}
        </p>
        <label className="block"><span className="label">Client signer name *</span><input className="field" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label className="block"><span className="label">Email</span><input className="field" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label className="block"><span className="label">Note</span><textarea className="field" rows={2} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder={kind === "accept" ? "e.g. Signed PDF received by email on…" : "Reason given"} /></label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !f.name.trim()}>{kind === "accept" ? "Record acceptance" : "Record decline"}</button>
        </div>
      </form>
    </Modal>
  );
}

function ApproveModal({ reasons, onClose, onSubmit }: { reasons: string[]; onClose: () => void; onSubmit: (note: string) => Promise<void> }) {
  const [note, setNote] = useState("");
  const [busy, run] = useBusy();
  return (
    <Modal title="Approve pricing" onClose={onClose}>
      <form className="space-y-3 text-sm" onSubmit={(e) => (e.preventDefault(), run(() => onSubmit(note)))}>
        <ul className="list-disc pl-4 text-ink-2">{reasons.map((r, k) => <li key={k}>{r}</li>)}</ul>
        <p className="text-xs text-ink-2">Your approval is bound to the exact current content. Any later edit clears it.</p>
        <label className="block"><span className="label">Why is this price acceptable? *</span><textarea className="field" rows={3} required value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !note.trim()}>Approve</button>
        </div>
      </form>
    </Modal>
  );
}
