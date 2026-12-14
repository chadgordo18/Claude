import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { Session } from "./App";
import { go, toastError } from "./ui";

/* Global search, quick-create and notifications, shown at the top of every workspace page. */

const KIND_LABEL: Record<string, string> = {
  project: "Project", client: "Client", estimate: "Estimate", change_order: "Change order", task: "Task", vendor: "Vendor", product: "Furniture",
  team_member: "Team", invoice: "Invoice", purchase_order: "Purchase order",
};

const hashOf = (link: string) => link.replace(/^\//, "");

export function TopBar({ session }: { session: Session }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-end gap-2">
      {session.membership!.isStaff && (
        <>
          <Search />
          <QuickCreate session={session} />
        </>
      )}
      <Bell />
    </div>
  );
}

/** Closes a popover on an outside click or when the page changes. */
function useOutside(ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const on = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && close();
    document.addEventListener("mousedown", on);
    window.addEventListener("hashchange", close);
    return () => {
      document.removeEventListener("mousedown", on);
      window.removeEventListener("hashchange", close);
    };
  }, [ref, close]);
}

function Search() {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<{ kind: string; id: string; title: string; subtitle: string; link: string }[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, () => setOpen(false));
  useEffect(() => {
    if (q.trim().length < 2) return setHits([]);
    const t = setTimeout(() => {
      api<{ results: any[] }>(`/api/search?q=${encodeURIComponent(q.trim())}`)
        .then((r) => (setHits(r.results), setActive(0), setOpen(true)))
        .catch(() => setHits([]));
    }, 200);
    return () => clearTimeout(t);
  }, [q]);
  const pick = (link: string) => {
    setOpen(false);
    setQ("");
    go(hashOf(link));
  };
  return (
    <div ref={box} className="relative min-w-0 flex-1">
      <input
        type="search"
        role="combobox"
        aria-expanded={open && hits.length > 0}
        aria-controls="search-results"
        aria-label="Search projects, clients, invoices, vendors…"
        placeholder="Search projects, clients, invoices, vendors…"
        className="field max-w-xl"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => hits.length && setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(a + 1, hits.length - 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(a - 1, 0)));
          if (e.key === "Enter" && hits[active]) pick(hits[active]!.link);
          if (e.key === "Escape") setOpen(false);
        }}
      />
      {open && q.trim().length >= 2 && (
        <ul id="search-results" role="listbox" className="card absolute z-30 mt-1 max-h-96 w-full max-w-xl overflow-auto p-1 shadow-lg">
          {hits.length === 0 ? (
            <li className="px-3 py-2 text-sm text-ink-2">No matches.</li>
          ) : (
            hits.map((h, i) => (
              <li key={`${h.kind}-${h.id}`} role="option" aria-selected={i === active}>
                <button className={`flex w-full items-center justify-between gap-3 rounded px-3 py-1.5 text-left text-sm ${i === active ? "bg-sage-light" : ""}`} onMouseEnter={() => setActive(i)} onClick={() => pick(h.link)}>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{h.title}</span>
                    <span className="block truncate text-xs text-ink-2">{h.subtitle}</span>
                  </span>
                  <span className="shrink-0 text-[10px] tracking-wider text-sage uppercase">{KIND_LABEL[h.kind] ?? h.kind}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

function QuickCreate({ session }: { session: Session }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, () => setOpen(false));
  const m = session.membership!;
  const items: [string, string, boolean][] = [
    ["Client", "clients", true],
    ["Project", "projects", true],
    ["Log time", "time?tab=mine", true],
    ["Expense", "time?tab=expenses", true],
    ["Invoice", "invoices?tab=new", m.canSeeCosts],
    ["Payment", "invoices?tab=payments", m.canSeeCosts],
    ["Library item", "procurement?tab=library", true],
    ["Vendor", "procurement?tab=vendors", true],
    ["Supplier bill", "procurement?tab=bills", m.canSeeCosts],
  ];
  return (
    <div ref={box} className="relative">
      <button className="btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>+ New</button>
      {open && (
        <div role="menu" className="card absolute right-0 z-30 mt-1 w-48 p-1 shadow-lg">
          {items.filter(([, , ok]) => ok).map(([label, path]) => (
            <button key={label} role="menuitem" className="block w-full rounded px-3 py-1.5 text-left text-sm hover:bg-sage-light" onClick={() => (setOpen(false), go(path))}>{label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Bell() {
  const [data, setData] = useState<{ items: any[]; unread: number } | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, () => setOpen(false));
  const load = () => api<{ items: any[]; unread: number }>("/api/notifications").then(setData).catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  const mark = async (body: unknown) => {
    try {
      await api("/api/notifications/read", { body });
      load();
    } catch (e) {
      toastError(e);
    }
  };
  const unread = data?.unread ?? 0;
  return (
    <div ref={box} className="relative">
      <button className="btn relative" aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        Alerts
        {unread > 0 && <span className="num rounded-full bg-alert px-1.5 text-[11px] text-ivory">{unread}</span>}
      </button>
      {open && (
        <div className="card absolute right-0 z-30 mt-1 w-96 max-w-[90vw] p-2 shadow-lg">
          <div className="mb-1 flex items-center justify-between px-2">
            <span className="text-sm font-medium">Notifications</span>
            {unread > 0 && <button className="btn-ghost" onClick={() => mark({ all: true })}>Mark all read</button>}
          </div>
          {!data?.items.length ? (
            <p className="px-2 py-3 text-sm text-ink-2">Nothing yet. Approvals, overdue invoices, budget alerts and automation results appear here.</p>
          ) : (
            <ul className="max-h-96 divide-y divide-sage-light overflow-auto">
              {data.items.map((n) => (
                <li key={n.id} className={`flex items-start gap-2 px-2 py-2 ${n.read_at ? "opacity-60" : ""}`}>
                  <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read_at ? "bg-transparent" : n.urgency <= 1 ? "bg-alert" : n.urgency <= 2 ? "bg-amber" : "bg-sage"}`} aria-hidden />
                  <button
                    className="min-w-0 flex-1 text-left"
                    onClick={() => {
                      if (!n.read_at) mark({ ids: [n.id] });
                      setOpen(false);
                      if (n.link) go(hashOf(n.link));
                    }}
                  >
                    <span className="block text-sm">{n.title}</span>
                    {n.body && <span className="block text-xs text-ink-2">{n.body}</span>}
                    <span className="block text-[11px] text-sage">{new Date(n.created_at).toLocaleString()}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
