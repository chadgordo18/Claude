import { useEffect, useState } from "react";
import { api, getSandboxUser, setSandboxUser } from "./api";
import { ClientsPage } from "./pages/Clients";
import { EstimateEditor } from "./pages/EstimateEditor";
import { EstimatesPage } from "./pages/Estimates";
import { OverviewPage } from "./pages/Overview";
import { PortalPage } from "./pages/Portal";
import { ProjectPage, ProjectsPage } from "./pages/Projects";
import { ServiceLibraryPage } from "./pages/ServiceLibrary";
import { SettingsPage } from "./pages/Settings";
import { ErrorBanner, go, Loading, Toasts, useLoad, useRoute } from "./ui";

export interface Session {
  userId: string | null;
  membership: { orgId: string; role: string; displayName: string; canSeeCosts: boolean; isOwner: boolean; isStaff: boolean; canManageDesign: boolean } | null;
  sandbox: boolean;
  sandboxUsers: { id: string; name: string; role: string }[];
}

const NAV: { key: string; label: string; phase?: number }[] = [
  { key: "overview", label: "Overview" },
  { key: "clients", label: "Clients" },
  { key: "projects", label: "Projects" },
  { key: "estimates", label: "Estimates" },
  { key: "time", label: "Time & Expenses", phase: 2 },
  { key: "procurement", label: "Furniture & Procurement", phase: 3 },
  { key: "invoices", label: "Invoices & Payments", phase: 2 },
  { key: "team", label: "Team & Contractors", phase: 2 },
  { key: "services", label: "Service Library" },
  { key: "analytics", label: "Financial Analytics", phase: 5 },
  { key: "settings", label: "Settings" },
];

export function App() {
  const route = useRoute();
  const [userKey, setUserKey] = useState(getSandboxUser() ?? "");
  const session = useLoad<Session>(() => api("/api/session"), [userKey]);

  // First visit in sandbox: act as the owner.
  useEffect(() => {
    if (session.data?.sandbox && !session.data.userId && session.data.sandboxUsers[0]) {
      setSandboxUser(session.data.sandboxUsers[0].id);
      setUserKey(session.data.sandboxUsers[0].id);
    }
  }, [session.data]);

  if (route[0] === "portal") return (
    <>
      <PortalPage token={route[1] ?? ""} />
      <Toasts />
    </>
  );
  if (session.error) return <div className="p-8"><ErrorBanner error={session.error} retry={session.reload} /></div>;
  if (!session.data) return <div className="p-8"><Loading /></div>;
  const s = session.data;

  const page = (() => {
    if (!s.membership?.isStaff) {
      return (
        <div className="card p-8">
          <h1 className="h-serif text-2xl">No staff access</h1>
          <p className="mt-2 text-sm text-ink-2">
            {s.membership?.role === "client"
              ? "Client accounts cannot open the studio workspace or any internal records. Clients use the secure proposal link the studio sends them."
              : "Sign in with a studio account."}
          </p>
        </div>
      );
    }
    switch (route[0]) {
      case "overview": return <OverviewPage session={s} />;
      case "clients": return <ClientsPage />;
      case "projects": return route[1] ? <ProjectPage id={route[1]} session={s} /> : <ProjectsPage />;
      case "estimates": return <EstimatesPage />;
      case "version": return <EstimateEditor versionId={route[1] ?? ""} session={s} key={route[1]} />;
      case "services": return <ServiceLibraryPage session={s} />;
      case "settings": return <SettingsPage session={s} />;
      default: {
        const n = NAV.find((x) => x.key === route[0]);
        return (
          <div className="card p-8">
            <div className="text-[11px] font-semibold tracking-[0.14em] text-sage uppercase">Phase {n?.phase ?? "?"}</div>
            <h1 className="h-serif mt-1 text-3xl">{n?.label ?? "Not found"}</h1>
            <p className="mt-3 max-w-xl text-sm text-ink-2">
              This workspace is built in Phase {n?.phase}. Its database tables and integrity rules already exist and are tested; the screens follow once Phase 1 pricing is
              approved, per the implementation plan.
            </p>
          </div>
        );
      }
    }
  })();

  const active = route[0] === "version" ? "estimates" : route[0];
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[232px_1fr]">
      <aside className="border-sage-light bg-paper lg:sticky lg:top-0 lg:h-screen lg:border-r">
        <div className="flex items-center justify-between px-5 py-5 lg:block">
          <a href="#/overview" className="block">
            <div className="h-serif text-xl leading-none">Otherwell</div>
            <div className="mt-1 text-[10px] font-semibold tracking-[0.22em] text-sage uppercase">Studio OS</div>
          </a>
        </div>
        <nav className="flex gap-1 overflow-x-auto px-3 pb-3 lg:flex-col lg:overflow-visible" aria-label="Primary">
          {NAV.map((n) =>
            n.phase ? (
              <a key={n.key} href={`#/${n.key}`} className="flex items-center justify-between rounded-md px-3 py-1.5 text-sm whitespace-nowrap text-ink-2/70 hover:bg-sage-light">
                {n.label} <span className="ml-2 text-[10px] text-sage">P{n.phase}</span>
              </a>
            ) : (
              <a
                key={n.key}
                href={`#/${n.key}`}
                aria-current={active === n.key ? "page" : undefined}
                className={`rounded-md px-3 py-1.5 text-sm whitespace-nowrap ${active === n.key ? "bg-forest text-ivory" : "text-forest hover:bg-sage-light"}`}
              >
                {n.label}
              </a>
            ),
          )}
        </nav>
        {s.sandbox && (
          <div className="mx-3 mt-4 rounded-lg border border-dashed border-sage-2 p-3 lg:absolute lg:right-3 lg:bottom-4 lg:left-0">
            <label className="label" htmlFor="sandbox-user">Sandbox: viewing as</label>
            <select
              id="sandbox-user"
              className="field-sm w-full"
              value={s.userId ?? ""}
              onChange={(e) => {
                setSandboxUser(e.target.value);
                setUserKey(e.target.value);
                go("overview");
              }}
            >
              {s.sandboxUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} ({u.role.replace("_", " ")})
                </option>
              ))}
            </select>
            <p className="mt-1.5 text-[11px] leading-snug text-ink-2">Demo identities for testing permissions. Production uses real sign-in.</p>
          </div>
        )}
      </aside>
      <main className="min-w-0 px-4 py-6 sm:px-8 lg:py-10">{page}</main>
      <Toasts />
    </div>
  );
}
