import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatHours, parseCents, parseHours, parsePercentToPpm } from "@domain/money";
import { ApiError } from "./api";

/* ───────── Routing (hash based, no dependency) ───────── */

export function useRoute(): string[] {
  const read = () => (window.location.hash.replace(/^#\/?/, "").split("?")[0] || "overview").split("/");
  const [r, setR] = useState(read);
  useEffect(() => {
    const on = () => setR(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return r;
}
export const go = (path: string) => (window.location.hash = `#/${path}`);

/** Query parameters after the hash path, e.g. #/time?tab=approvals. */
export function useQuery(): URLSearchParams {
  const read = () => new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [q, setQ] = useState(read);
  useEffect(() => {
    const on = () => setQ(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return q;
}

/* ───────── Data loading ───────── */

export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);
  const reload = useCallback(() => {
    const n = ++seq.current;
    setLoading(true);
    fn()
      .then((d) => n === seq.current && (setData(d), setError(null)))
      .catch((e) => n === seq.current && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => n === seq.current && setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, loading, reload, setData };
}

/* ───────── Toasts ───────── */

type Toast = { id: number; text: string; tone: "ok" | "error" };
let pushToast: (t: Omit<Toast, "id">) => void = () => {};
export const toast = (text: string, tone: Toast["tone"] = "ok") => pushToast({ text, tone });
export function toastError(e: unknown) {
  if (e instanceof ApiError && Array.isArray(e.details) && e.details.length) {
    const first = e.details.map((d: any) => d.message ?? d).slice(0, 3).join(" · ");
    toast(`${e.message} ${first}`, "error");
  } else toast(e instanceof Error ? e.message : String(e), "error");
}
export function Toasts() {
  const [items, setItems] = useState<Toast[]>([]);
  pushToast = (t) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { ...t, id }]);
    setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), t.tone === "error" ? 7000 : 3200);
  };
  return (
    <div className="fixed right-4 bottom-4 z-50 flex max-w-md flex-col gap-2" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`rounded-lg px-4 py-2.5 text-sm shadow-lg ${t.tone === "error" ? "bg-alert text-white" : "bg-forest text-ivory"}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

/* ───────── Primitives ───────── */

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "good" | "warn" | "bad" | "info" }) {
  const cls = {
    neutral: "bg-sage-light text-forest",
    good: "bg-forest text-ivory",
    warn: "bg-[#f3e6c8] text-amber",
    bad: "bg-[#f3d9d3] text-alert",
    info: "bg-[#e3ebf0] text-[#2b4a5c]",
  }[tone];
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide uppercase ${cls}`}>{children}</span>;
}

export const STATUS_TONE: Record<string, "neutral" | "good" | "warn" | "bad" | "info"> = {
  draft: "neutral",
  submitted: "info",
  accepted: "good",
  rejected: "bad",
  superseded: "neutral",
  withdrawn: "neutral",
  intake: "neutral",
  estimating: "neutral",
  proposed: "info",
  active: "good",
  on_hold: "warn",
  completed: "good",
  cancelled: "bad",
};

export function PageHeader({ eyebrow, title, children }: { eyebrow?: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        {eyebrow && <div className="text-[11px] font-semibold tracking-[0.14em] text-sage uppercase">{eyebrow}</div>}
        <h1 className="h-serif text-3xl leading-tight">{title}</h1>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-10 text-sm text-ink-2" role="status">
      <span className="h-3 w-3 animate-pulse rounded-full bg-sage" /> {label}
    </div>
  );
}

export function ErrorBanner({ error, retry }: { error: string; retry?: () => void }) {
  return (
    <div className="card flex items-center justify-between border-[#e7c2b9] bg-[#fbefec] px-4 py-3 text-sm text-alert" role="alert">
      <span>{error}</span>
      {retry && (
        <button className="btn" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="card flex flex-col items-center gap-2 px-6 py-12 text-center">
      <div className="h-serif text-xl">{title}</div>
      <div className="max-w-md text-sm text-ink-2">{children}</div>
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-forest/30 p-4 pt-[8vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`card w-full ${wide ? "max-w-3xl" : "max-w-lg"} bg-ivory p-6 shadow-2xl`}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="h-serif text-2xl">{title}</h2>
          <button className="btn-ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ───────── Typed inputs: edit as text, commit integers ───────── */

function CommitInput<T>({
  value, format, parse, onCommit, className, placeholder, ariaLabel, disabled, prefix, suffix,
}: {
  value: T | undefined;
  format: (v: T) => string;
  parse: (s: string) => T;
  onCommit: (v: T | undefined) => void;
  className?: string;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  prefix?: string;
  suffix?: string;
}) {
  const [text, setText] = useState(value === undefined ? "" : format(value));
  const [bad, setBad] = useState(false);
  useEffect(() => setText(value === undefined ? "" : format(value)), [value, format]);
  const commit = () => {
    if (text.trim() === "") {
      setBad(false);
      onCommit(undefined);
      return;
    }
    try {
      const v = parse(text);
      setBad(false);
      onCommit(v);
    } catch {
      setBad(true);
    }
  };
  return (
    <span className="relative inline-flex w-full items-center">
      {prefix && <span className="pointer-events-none absolute left-2 text-[13px] text-ink-2">{prefix}</span>}
      <input
        aria-label={ariaLabel}
        aria-invalid={bad}
        disabled={disabled}
        className={`${className ?? "field-sm"} num w-full ${prefix ? "pl-5" : ""} ${suffix ? "pr-6" : ""} ${bad ? "border-alert ring-2 ring-[#f3d9d3]" : ""}`}
        value={text}
        placeholder={placeholder}
        inputMode="decimal"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
      />
      {suffix && <span className="pointer-events-none absolute right-2 text-[13px] text-ink-2">{suffix}</span>}
    </span>
  );
}

const fmtMoney = (c: number) => (c / 100).toFixed(2);
const fmtPct = (p: number) => String(p / 10_000);

export const MoneyInput = (p: { value: number | undefined; onCommit: (v: number | undefined) => void; ariaLabel: string; placeholder?: string; className?: string; disabled?: boolean }) => (
  <CommitInput {...p} prefix="$" format={fmtMoney} parse={parseCents} />
);
export const HoursInput = (p: { value: number | undefined; onCommit: (v: number | undefined) => void; ariaLabel: string; placeholder?: string; className?: string; disabled?: boolean }) => (
  <CommitInput {...p} suffix="h" format={formatHours} parse={parseHours} />
);
export const PercentInput = (p: { value: number | undefined; onCommit: (v: number | undefined) => void; ariaLabel: string; placeholder?: string; className?: string; disabled?: boolean }) => (
  <CommitInput {...p} suffix="%" format={fmtPct} parse={parsePercentToPpm} />
);
const fmtInt = (v: number) => String(v);
const parseInt0 = (s: string) => {
  const n = Number(s.replace(/,/g, ""));
  if (!Number.isInteger(n) || n < 0) throw new Error("whole number");
  return n;
};
export const IntInput = (p: { value: number | undefined; onCommit: (v: number | undefined) => void; ariaLabel: string; placeholder?: string; className?: string; disabled?: boolean; suffix?: string }) => (
  <CommitInput {...p} format={fmtInt} parse={parseInt0} />
);
