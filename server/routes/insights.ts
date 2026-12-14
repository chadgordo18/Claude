/** HTTP routes for team, analytics, completion, exports, notifications, search, automations and AI review. */
import type { Db } from "../db";
import { unprocessable } from "../errors";
import { FileResponse, type Ctx, type Router } from "../http";
import * as ins from "../insights";
import * as intel from "../intelligence";
import { idParam, userOf } from "./operations";

const isoQ = (c: Ctx, k: string, fallback: string) => {
  const v = c.query.get(k) || fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw unprocessable(`Use a YYYY-MM-DD date for ${k}.`);
  return v;
};
const yearStart = () => `${new Date().getUTCFullYear()}-01-01`;
const todayIso = () => new Date().toISOString().slice(0, 10);

export function registerInsights(r: Router, db: Db) {
  /* Team & Contractors */
  r.get("/api/team", (c) => ins.listTeam(db, userOf(c)));
  r.post("/api/team", async (c) => ins.saveTeamMember(db, userOf(c), null, await c.body()));
  r.put("/api/team/:id", async (c) => ins.saveTeamMember(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/team/:id/compensation", async (c) => ins.saveCompensation(db, userOf(c), idParam(c), await c.body()));
  r.get("/api/team/compensation-summary", (c) => ins.compensationSummary(db, userOf(c), isoQ(c, "from", yearStart()), isoQ(c, "to", todayIso())));

  /* Analytics */
  r.get("/api/dashboard", (c) => ins.dashboard(db, userOf(c)));
  r.get("/api/projects/:id/actuals", (c) => ins.getProjectActuals(db, userOf(c), idParam(c)));
  r.get("/api/analytics/template-recommendations", (c) => ins.templateRecommendations(db, userOf(c)));
  r.get("/api/projects/:id/completion", (c) => ins.getCompletionChecklist(db, userOf(c), idParam(c)));
  r.post("/api/projects/:id/complete", async (c) => ins.completeProject(db, userOf(c), idParam(c), await c.body()));

  /* Accounting exports and tax */
  r.get("/api/exports/:kind", async (c) => {
    const kind = c.params.kind as ins.ExportKind;
    if (!ins.EXPORT_KINDS.includes(kind)) throw unprocessable("Unknown export.");
    const out = await ins.exportCsv(db, userOf(c), kind, isoQ(c, "from", yearStart()), isoQ(c, "to", todayIso()));
    return new FileResponse(new TextEncoder().encode(out.csv), "text/csv; charset=utf-8", out.filename, true);
  });
  r.get("/api/reports/tax", (c) => ins.taxReport(db, userOf(c), isoQ(c, "from", yearStart()), isoQ(c, "to", todayIso())));

  /* Notifications and search */
  r.get("/api/notifications", (c) => intel.listNotifications(db, userOf(c), { unreadOnly: c.query.get("unread") === "1" }));
  r.post("/api/notifications/read", async (c) => intel.markNotificationsRead(db, userOf(c), await c.body()));
  r.get("/api/search", (c) => intel.search(db, userOf(c), c.query.get("q") ?? ""));

  /* Automations (owner toggles; finance can view) */
  r.get("/api/automations", (c) => intel.listAutomations(db, userOf(c)));
  r.put("/api/automations/:rule", async (c) => intel.setAutomation(db, userOf(c), c.params.rule ?? "", await c.body()));

  /* AI review panel */
  r.get("/api/estimate-versions/:id/review", (c) => intel.listRecommendations(db, userOf(c), idParam(c)));
  r.post("/api/estimate-versions/:id/review/built-in", (c) => intel.runBuiltInReview(db, userOf(c), idParam(c)));
  r.get("/api/estimate-versions/:id/review/package", (c) => intel.exportReviewPackage(db, userOf(c), idParam(c)));
  r.post("/api/estimate-versions/:id/review/import", async (c) => intel.importRecommendations(db, userOf(c), idParam(c), await c.body()));
  r.post("/api/estimate-versions/:id/review/api", (c) => intel.runApiReview(db, userOf(c), idParam(c)));
  r.post("/api/recommendations/:id/decide", async (c) => intel.decideRecommendation(db, userOf(c), idParam(c), await c.body()));
}
