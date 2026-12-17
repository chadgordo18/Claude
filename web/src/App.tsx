import { Component, useEffect, useState, type ReactNode } from "react";
import { api, getSandboxUser, setSandboxUser } from "./api";
import { ClientsPage } from "./pages/Clients";
import { EstimateEditor } from "./pages/EstimateEditor";
import { EstimatesPage } from "./pages/Estimates";
import { OverviewPage } from "./pages/Overview";
import { ProjectPage, ProjectsPage } from "./pages/Projects";
import { ServiceLibraryPage } from "./pages/ServiceLibrary";
import { SettingsPage } from "./pages/Settings";
import { AnalyticsPage } from "./pages/Analytics";
import { InvoicesPage } from "./pages/Invoices";
import { ProcurementPage } from "./pages/Procurement";
import { TeamPage } from "./pages/Team";
import { TimePage } from "./pages/Time";
import { TopBar } from "./Shell";
import { ErrorBanner, go, Loading, Toasts, useLoad, useRoute } from "./ui";

/** Keeps one broken screen from blanking the whole app; resets when the route changes. */
class PageBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  componentDidCatch(e: unknown) {
    console.error(e);
  }
  render() {
    return this.state.error ? (
      <div className="card p-8" role="alert">
        <h1 className="h-serif text-2xl">Something went wrong on this screen</h1>
        <p className="mt-2 text-sm text-ink-2">No data was changed by this error. Reload the page or go back. Details: {this.state.error}</p>
      </div>
    ) : (
      this.props.children
    );
  }
}

function NoAccess({ what }: { what: string }) {
  return (
    <div className="card p-8">
      <h1 className="h-serif text-2xl">{what}</h1>
      <p className="mt-2 text-sm text-ink-2">Only the owner and the financial administrator can open this workspace.</p>
    </div>
  );
}

export interface Session {
  userId: string | null;
  membership: { orgId: string; role: string; displayName: string; canSeeCosts: boolean; isOwner: boolean; isStaff: boolean; canManageDesign: boolean } | null;
  sandbox: boolean;
  /** Private single-owner app on this computer. */
  local?: boolean;
  sandboxUsers: { id: string; name: string; role: string }[];
}

const NAV: { key: string; label: string; finance?: boolean }[] = [
  { key: "overview", label: "Overview" },
  { key: "clients", label: "Clients" },
  { key: "projects", label: "Projects" },
  { key: "estimates", label: "Estimates" },
  { key: "time", label: "Time & Expenses" },
  { key: "procurement", label: "Furniture & Procurement" },
  { key: "invoices", label: "Invoices & Payments", finance: true },
  { key: "team", label: "Team & Contractors" },
  { key: "services", label: "Service Library" },
  { key: "analytics", label: "Financial Analytics" },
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

  if (session.error) return <div className="p-8"><ErrorBanner error={session.error} retry={session.reload} /></div>;
  if (!session.data) return <div className="p-8"><Loading /></div>;
  const s = session.data;

  const page = (() => {
    if (s.membership?.role === "contractor") {
      // Contractors log their own time and expenses only. No client, pricing or financial records.
      return <TimePage session={s} />;
    }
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
      case "clients": return <ClientsPage session={s} />;
      case "projects": return route[1] ? <ProjectPage id={route[1]} session={s} /> : <ProjectsPage />;
      case "estimates": return <EstimatesPage />;
      case "version": return <EstimateEditor versionId={route[1] ?? ""} session={s} key={route[1]} />;
      case "services": return <ServiceLibraryPage session={s} />;
      case "settings": return <SettingsPage session={s} />;
      case "time": return <TimePage session={s} />;
      case "procurement": return <ProcurementPage session={s} sub={route.slice(1)} />;
      case "invoices":
        return s.membership.canSeeCosts ? <InvoicesPage id={route[1]} key={route[1] ?? "list"} /> : <NoAccess what="Invoices and payments" />;
      case "team": return <TeamPage session={s} />;
      case "analytics": return <AnalyticsPage session={s} />;
      default:
        return (
          <div className="card p-8">
            <h1 className="h-serif text-3xl">Not found</h1>
            <p className="mt-3 text-sm text-ink-2">That page doesn't exist. <a className="underline" href="#/overview">Go to the overview.</a></p>
          </div>
        );
    }
  })();

  const active = s.membership?.role === "contractor" ? "time" : route[0] === "version" ? "estimates" : route[0];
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
          {NAV.filter((n) => (s.membership?.role === "contractor" ? n.key === "time" : !n.finance || s.membership?.canSeeCosts)).map((n) =>
            (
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
        {s.local && <QuitButton />}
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
      <main className="min-w-0 px-4 py-6 sm:px-8 lg:py-8">
        {(s.membership?.isStaff || s.membership?.role === "contractor") && <TopBar session={s} />}
        <PageBoundary key={route.join("/")}>{page}</PageBoundary>
      </main>
      <Toasts />
    </div>
  );
}

/** Private Mac app: closes the app (its records are saved as you go). */
function QuitButton() {
  const [closed, setClosed] = useState(false);
  if (closed) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-ivory p-8 text-center">
        <div>
          <div className="h-serif text-3xl">Otherwell Studio is closed</div>
          <p className="mt-3 text-ink-2">Everything is saved. You can close this window.</p>
          <p className="mt-1 text-sm text-ink-2">To open it again, click Otherwell Studio in your Dock.</p>
        </div>
      </div>
    );
  }
  return (
    <div className="mx-3 mt-4 lg:absolute lg:right-3 lg:bottom-4 lg:left-0">
      <button
        className="btn w-full"
        onClick={async () => {
          if (!window.confirm("Quit Otherwell Studio? Everything is saved.")) return;
          try {
            await api("/api/local/quit", { body: {} });
          } catch {
            /* the app may close before replying */
          }
          setClosed(true);
        }}
      >
        Quit Otherwell Studio
      </button>
    </div>
  );
}
