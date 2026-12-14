import { useState } from "react";
import { api } from "../api";
import { useAction } from "../kit";
import { Badge, Modal, toast, useLoad } from "../ui";

/**
 * Estimate review panel. Built-in checks run locally with no AI. An optional, owner-enabled API review and a
 * manual export/import path are offered. Recommendations never change the estimate: a person applies them.
 */
export function AiReviewPanel({ versionId }: { versionId: string }) {
  const r = useLoad<any>(() => api(`/api/estimate-versions/${versionId}/review`), [versionId]);
  const [importing, setImporting] = useState(false);
  const [showPkg, setShowPkg] = useState<string | null>(null);
  const { busy, run } = useAction();
  if (r.error || !r.data) return null;
  const d = r.data;
  const open = d.items.filter((i: any) => i.status === "suggested");
  const done = d.items.filter((i: any) => i.status !== "suggested");
  const decide = async (id: string, decision: "accepted" | "dismissed") => {
    const note = decision === "dismissed" ? prompt("Why dismiss? (optional)") ?? "" : "";
    if ((await run(() => api(`/api/recommendations/${id}/decide`, { body: { decision, note } }))) !== undefined) (toast(decision === "accepted" ? "Marked accepted. Apply the change yourself in the estimate." : "Dismissed"), r.reload());
  };
  return (
    <section className="card p-4" aria-labelledby="review-h">
      <h2 id="review-h" className="h-serif text-lg">Pricing review</h2>
      <p className="mt-0.5 text-[11px] leading-snug text-ink-2">{d.disclaimer}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <button className="btn" disabled={busy} onClick={async () => (await run(() => api(`/api/estimate-versions/${versionId}/review/built-in`, { body: {} }))) !== undefined && (toast("Checks complete"), r.reload())}>Run checks</button>
        {d.api.configured && d.api.enabled && (
          <button className="btn" disabled={busy} title="Sends a de-identified package (no names, locations or notes) to the AI API" onClick={async () => (await run(() => api(`/api/estimate-versions/${versionId}/review/api`, { body: {} }))) !== undefined && (toast("AI review complete"), r.reload())}>
            AI review
          </button>
        )}
        <button
          className="btn-ghost"
          disabled={busy}
          onClick={async () => {
            const pkg = await run(() => api(`/api/estimate-versions/${versionId}/review/package`));
            if (pkg) setShowPkg(JSON.stringify(pkg, null, 2));
          }}
        >
          Export package
        </button>
        <button className="btn-ghost" onClick={() => setImporting(true)}>Import</button>
      </div>
      {!d.api.configured && <p className="mt-2 text-[11px] text-ink-2">AI API review is optional and needs a paid API key on the server. Built-in checks work without it.</p>}
      {d.api.configured && !d.api.enabled && <p className="mt-2 text-[11px] text-ink-2">AI API review is configured but turned off. The owner can enable it under Settings → Automations.</p>}
      <ul className="mt-3 space-y-2">
        {open.length === 0 && <li className="text-xs text-ink-2">No open suggestions.</li>}
        {open.map((i: any) => (
          <li key={i.id} className="rounded-md border border-sage-light p-2 text-sm">
            <div className="flex items-start justify-between gap-2">
              <span className="font-medium">{i.title}</span>
              <Badge tone={i.source === "built_in" ? "neutral" : "info"}>{i.source === "built_in" ? "check" : "AI"}</Badge>
            </div>
            {i.payload?.rationale && <p className="mt-1 text-xs text-ink-2">{i.payload.rationale}</p>}
            {i.payload?.suggestedChange && <p className="mt-1 text-xs">Suggest: {i.payload.suggestedChange.field} {i.payload.suggestedChange.from ? `${i.payload.suggestedChange.from} → ` : ""}{i.payload.suggestedChange.to}</p>}
            <div className="mt-1.5 flex gap-1">
              <button className="btn-ghost" disabled={busy} onClick={() => decide(i.id, "accepted")}>Accept</button>
              <button className="btn-ghost" disabled={busy} onClick={() => decide(i.id, "dismissed")}>Dismiss</button>
            </div>
          </li>
        ))}
      </ul>
      {done.length > 0 && <p className="mt-2 text-[11px] text-ink-2">{done.length} reviewed suggestion(s) kept in the audit trail.</p>}
      {showPkg && (
        <Modal title="De-identified review package" onClose={() => setShowPkg(null)} wide>
          <p className="mb-2 text-xs text-ink-2">Contains no client names, locations, notes or patient information. Paste it into an AI assistant you trust, then import its JSON reply.</p>
          <textarea readOnly className="field h-80 font-mono text-xs" value={showPkg} aria-label="Review package" />
          <div className="mt-2 flex justify-end"><button className="btn" onClick={() => navigator.clipboard?.writeText(showPkg).then(() => toast("Copied"))}>Copy</button></div>
        </Modal>
      )}
      {importing && <ImportModal versionId={versionId} onClose={() => setImporting(false)} onDone={() => (setImporting(false), r.reload())} />}
    </section>
  );
}

function ImportModal({ versionId, onClose, onDone }: { versionId: string; onClose: () => void; onDone: () => void }) {
  const [json, setJson] = useState("");
  const { busy, run } = useAction();
  return (
    <Modal title="Import recommendations" onClose={onClose} wide>
      <p className="mb-2 text-xs text-ink-2">Paste JSON with a "recommendations" array. Each needs kind, title and rationale. Imported items are suggestions only.</p>
      <textarea className="field h-64 font-mono text-xs" value={json} onChange={(e) => setJson(e.target.value)} aria-label="Recommendations JSON" />
      <div className="mt-2 flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={busy || !json.trim()} onClick={async () => (await run(() => api(`/api/estimate-versions/${versionId}/review/import`, { body: { json } }))) !== undefined && (toast("Imported"), onDone())}>Import</button>
      </div>
    </Modal>
  );
}
