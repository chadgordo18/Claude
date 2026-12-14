/**
 * Notifications, global search, automations and the AI review panel.
 *
 * - Automations are off by default. Only the owner can turn one on. They only create internal
 *   notifications or DRAFT records. They never send anything outside the studio, never issue an
 *   invoice and never commit a purchase or payment.
 * - AI review is optional and advisory. Built-in checks are deterministic and need no external
 *   service. The optional live API review is a PAID third-party service. It runs only when a key
 *   is set on the server AND the owner has enabled it. Every recommendation is stored as
 *   "suggested". Accepting one records the decision and changes nothing else: the estimate,
 *   rate card and templates stay as they are until a person edits them.
 */
import { z } from "zod";
import { formatPpm, PPM_ONE, ratioPpm } from "../src/domain/money";
import { audit, isUuid, loadOrg, notify, requireFinance, requireMember, requireOwner, today, addDays, type Row } from "./common";
import type { Db, Tx } from "./db";
import { conflict, forbidden, notFound, unprocessable } from "./errors";
import { computeDraft, type Membership } from "./estimates";
import { generateInvoice, sweepOverdue } from "./invoicing";

/* ───────── Notifications ───────── */

/** Org-wide notifications that reveal money or supplier costs: owner / financial administrator only. */
const FINANCE_KINDS = [
  "invoice_overdue", "expense_submitted", "purchase_order_owner_approval", "furniture_owner_approval",
  "milestone_ready", "automation_draft_invoice", "automation_failed", "ai_review",
];

function visibility(m: Membership) {
  // Contractors only see notifications addressed to them.
  if (!m.isStaff) return { sql: "user_id = $2", params: [] as unknown[] };
  if (m.canSeeCosts) return { sql: "(user_id IS NULL OR user_id = $2)", params: [] };
  return { sql: "(user_id = $2 OR (user_id IS NULL AND NOT (kind = ANY($3))))", params: [FINANCE_KINDS] };
}

export async function listNotifications(db: Db, userId: string, f: { unreadOnly?: boolean; limit?: number } = {}) {
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const v = visibility(m);
    const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
    const items = await tx.query(
      `SELECT id, kind, title, body, entity, entity_id, urgency, link, read_at, created_at, user_id IS NULL AS org_wide
       FROM notifications WHERE org_id = $1 AND ${v.sql} ${f.unreadOnly ? "AND read_at IS NULL" : ""}
       ORDER BY read_at IS NULL DESC, urgency ASC, created_at DESC LIMIT ${limit}`,
      [m.orgId, userId, ...v.params],
    );
    const [c] = await tx.query(`SELECT count(*)::int AS n FROM notifications WHERE org_id = $1 AND ${v.sql} AND read_at IS NULL`, [m.orgId, userId, ...v.params]);
    return { items, unread: c!.n as number };
  });
}

const markSchema = z.union([z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }), z.object({ all: z.literal(true) })]);

/** Read state is shared for org-wide notifications: one person clearing an alert clears it for the team. */
export async function markNotificationsRead(db: Db, userId: string, input: unknown) {
  const p = markSchema.safeParse(input);
  if (!p.success) throw unprocessable("Choose notifications to mark as read.");
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const v = visibility(m);
    const ids = "ids" in p.data ? p.data.ids : null;
    const rows = await tx.query(
      `UPDATE notifications SET read_at = now() WHERE org_id = $1 AND ${v.sql} AND read_at IS NULL
       ${ids ? `AND id = ANY($${3 + v.params.length})` : ""} RETURNING id`,
      [m.orgId, userId, ...v.params, ...(ids ? [ids] : [])],
    );
    return { marked: rows.length };
  });
}

/* ───────── Global search ───────── */

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

interface SearchHit { kind: string; id: string; title: string; subtitle: string; link: string }

/** Searches what the person is allowed to see. Money-bearing records only for owner / finance. */
export async function search(db: Db, userId: string, q: string): Promise<{ query: string; results: SearchHit[] }> {
  const query = (q ?? "").trim().slice(0, 100);
  if (query.length < 2) return { query, results: [] };
  return db.system(async (tx) => {
    const m = await requireMember(tx, userId);
    const like = `%${likeEscape(query)}%`;
    const P = [m.orgId, like];
    const hits: SearchHit[] = [];
    const run = async (kind: string, sql: string, map: (r: Row) => Omit<SearchHit, "kind">) => {
      for (const r of await tx.query(`${sql} LIMIT 8`, P)) hits.push({ kind, ...map(r) });
    };
    await run("project", `SELECT p.id, p.name, p.status, p.location FROM projects p WHERE p.org_id = $1 AND (p.name ILIKE $2 OR p.location ILIKE $2) ORDER BY p.updated_at DESC`,
      (r) => ({ id: r.id, title: r.name, subtitle: [r.status, r.location].filter(Boolean).join(" · "), link: `/projects/${r.id}` }));
    if (!m.isStaff) return { query, results: hits };

    await run("client", `SELECT id, name, business_name FROM clients WHERE org_id = $1 AND NOT archived AND (name ILIKE $2 OR business_name ILIKE $2) ORDER BY name`,
      (r) => ({ id: r.id, title: r.name, subtitle: r.business_name, link: `/clients/${r.id}` }));
    await run("estimate", `SELECT e.id, e.number, e.title, e.project_id FROM estimates e WHERE e.org_id = $1 AND (e.number ILIKE $2 OR e.title ILIKE $2) ORDER BY e.created_at DESC`,
      (r) => ({ id: r.id, title: `${r.number} — ${r.title}`, subtitle: "Estimate", link: `/projects/${r.project_id}?estimate=${r.id}` }));
    await run("change_order", `SELECT id, number, title, status, project_id FROM change_orders WHERE org_id = $1 AND (number ILIKE $2 OR title ILIKE $2) ORDER BY created_at DESC`,
      (r) => ({ id: r.id, title: `${r.number ?? "Draft change order"} — ${r.title}`, subtitle: r.status, link: `/projects/${r.project_id}?tab=change-orders` }));
    await run("task", `SELECT t.id, t.name, t.status, t.project_id, p.name AS project FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.org_id = $1 AND t.name ILIKE $2 ORDER BY t.created_at DESC`,
      (r) => ({ id: r.id, title: r.name, subtitle: `${r.project} · ${r.status}`, link: `/projects/${r.project_id}?tab=tasks` }));
    await run("vendor", `SELECT id, name, kind FROM vendors WHERE org_id = $1 AND NOT archived AND (name ILIKE $2 OR contact_name ILIKE $2) ORDER BY name`,
      (r) => ({ id: r.id, title: r.name, subtitle: r.kind, link: "/procurement?tab=vendors" }));
    await run("product", `SELECT id, name, sku, project_id FROM furniture_products WHERE org_id = $1 AND (name ILIKE $2 OR sku ILIKE $2) ORDER BY created_at DESC`,
      (r) => ({ id: r.id, title: r.name, subtitle: [r.sku, r.project_id ? "Project item" : "Library"].filter(Boolean).join(" · "), link: r.project_id ? `/procurement?tab=selections&project=${r.project_id}` : "/procurement?tab=library" }));
    await run("team_member", `SELECT id, name, role_code FROM team_members WHERE org_id = $1 AND name ILIKE $2 ORDER BY name`,
      (r) => ({ id: r.id, title: r.name, subtitle: r.role_code ?? "", link: `/team?id=${r.id}` }));
    if (m.canSeeCosts) {
      await run("invoice", `SELECT i.id, i.number, i.status, c.name AS client FROM invoices i JOIN clients c ON c.id = i.client_id WHERE i.org_id = $1 AND (i.number ILIKE $2 OR c.name ILIKE $2) ORDER BY i.created_at DESC`,
        (r) => ({ id: r.id, title: r.number ?? "Draft invoice", subtitle: `${r.client} · ${r.status}`, link: `/invoices/${r.id}` }));
      await run("purchase_order", `SELECT po.id, po.number, po.status, v.name AS vendor FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id WHERE po.org_id = $1 AND (po.number ILIKE $2 OR v.name ILIKE $2) ORDER BY po.created_at DESC`,
        (r) => ({ id: r.id, title: r.number ?? "Draft purchase order", subtitle: `${r.vendor} · ${r.status}`, link: `/procurement/po/${r.id}` }));
    }
    return { query, results: hits };
  });
}

/* ───────── Automations ───────── */

interface AutomationEvent { key: string; entity?: string; entityId?: string; data?: Row }
interface AutomationDef {
  label: string;
  description: string;
  config: z.ZodTypeAny;
  collect?: (tx: Tx, orgId: string, config: any) => Promise<AutomationEvent[]>;
  act?: (db: Db, orgId: string, ev: AutomationEvent, rule: Row) => Promise<Row>;
}

export const AUTOMATIONS: Record<string, AutomationDef> = {
  overdue_invoices: {
    label: "Flag overdue invoices",
    description: "Marks issued invoices past their due date as overdue and alerts the finance team. It sends nothing to clients.",
    config: z.object({}).default({}),
    collect: async (tx, orgId) => {
      const rows = await tx.query(`SELECT id FROM invoices WHERE org_id = $1 AND status IN ('issued','partially_paid') AND due_date < $2`, [orgId, today()]);
      return rows.map((r) => ({ key: `overdue:${r.id}`, entity: "invoices", entityId: r.id }));
    },
    act: async (db, orgId) => db.system(async (tx) => ({ swept: await sweepOverdue(tx, orgId) })),
  },
  proposal_expiry: {
    label: "Proposal expiry reminders",
    description: "Alerts the team before a sent proposal expires, so someone can follow up. It sends nothing to clients.",
    config: z.object({ daysBefore: z.number().int().min(1).max(60).default(7) }).default({}),
    collect: async (tx, orgId, c) => {
      const rows = await tx.query(
        `SELECT v.id, v.valid_until, e.number, e.project_id FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id
         WHERE v.org_id = $1 AND v.status = 'submitted' AND v.valid_until IS NOT NULL AND v.valid_until BETWEEN $2 AND $3`,
        [orgId, today(), addDays(today(), c.daysBefore)],
      );
      return rows.map((r) => ({ key: `expiry:${r.id}:${r.valid_until}`, entity: "estimate_versions", entityId: r.id, data: r }));
    },
    act: async (db, orgId, ev) => db.system(async (tx) => {
      await notify(tx, orgId, { kind: "proposal_expiry", title: `Proposal ${ev.data!.number} expires on ${ev.data!.valid_until}`, entity: "estimate_versions", entityId: ev.entityId, urgency: 2, link: `/projects/${ev.data!.project_id}`, dedupeKey: `auto:${ev.key}` });
      return { notified: true };
    }),
  },
  time_approval_reminder: {
    label: "Time approval reminders",
    description: "Once a day, reminds managers about time entries that have waited for approval too long.",
    config: z.object({ afterDays: z.number().int().min(1).max(30).default(2) }).default({}),
    collect: async (tx, orgId, c) => {
      const [r] = await tx.query(
        `SELECT count(*)::int AS n FROM time_entries WHERE org_id = $1 AND status = 'submitted' AND COALESCE(submitted_at, created_at) < now() - make_interval(days => $2)`,
        [orgId, c.afterDays],
      );
      return r!.n > 0 ? [{ key: `time_approval:${today()}`, data: { count: r!.n } }] : [];
    },
    act: async (db, orgId, ev) => db.system(async (tx) => {
      await notify(tx, orgId, { kind: "time_submitted", title: `${ev.data!.count} time ${ev.data!.count === 1 ? "entry is" : "entries are"} waiting for approval`, urgency: 2, link: "/time?tab=approvals", dedupeKey: `auto:${ev.key}` });
      return { notified: true, count: ev.data!.count };
    }),
  },
  milestone_draft_invoice: {
    label: "Draft invoices for ready milestones",
    description: "Prepares a DRAFT invoice when a milestone is marked ready. A person still reviews and issues it; nothing goes to the client.",
    config: z.object({}).default({}),
    collect: async (tx, orgId) => {
      const rows = await tx.query(
        `SELECT ms.id, ms.project_id, ms.label FROM billing_milestones ms
         WHERE ms.org_id = $1 AND ms.status = 'ready'
           AND NOT EXISTS (SELECT 1 FROM invoice_claims ic WHERE ic.kind = 'milestone' AND ic.item_key = ms.id::text AND ic.active)`,
        [orgId],
      );
      return rows.map((r) => ({ key: `milestone:${r.id}`, entity: "billing_milestones", entityId: r.id, data: r }));
    },
    act: async (db, orgId, ev, rule) => {
      // Runs with the authority of the owner who enabled it; still subject to the normal finance checks.
      if (!rule.updated_by) throw new Error("No authorising owner recorded for this automation.");
      const inv = await generateInvoice(db, rule.updated_by, ev.data!.project_id, { milestoneIds: [ev.entityId], idempotencyKey: `auto:${ev.key}` });
      await db.system((tx) => notify(tx, orgId, { kind: "automation_draft_invoice", title: `Draft invoice prepared for “${ev.data!.label}” — review before issuing`, entity: "invoices", entityId: inv.invoiceId, urgency: 2, link: `/invoices/${inv.invoiceId}`, dedupeKey: `auto:${ev.key}` }));
      return { invoiceId: inv.invoiceId, status: "draft" };
    },
  },
  purchase_order_followup: {
    label: "Late delivery follow-ups",
    description: "Alerts the team when an ordered purchase order passes its expected delivery date.",
    config: z.object({}).default({}),
    collect: async (tx, orgId) => {
      const rows = await tx.query(
        `SELECT po.id, po.number, po.expected_on FROM purchase_orders po
         WHERE po.org_id = $1 AND po.status IN ('ordered','in_production','shipped') AND po.expected_on IS NOT NULL AND po.expected_on < $2`,
        [orgId, today()],
      );
      return rows.map((r) => ({ key: `po_late:${r.id}:${r.expected_on}`, entity: "purchase_orders", entityId: r.id, data: r }));
    },
    act: async (db, orgId, ev) => db.system(async (tx) => {
      await notify(tx, orgId, { kind: "backorder", title: `${ev.data!.number} was expected on ${ev.data!.expected_on} — follow up with the vendor`, entity: "purchase_orders", entityId: ev.entityId, urgency: 2, link: `/procurement/po/${ev.entityId}`, dedupeKey: `auto:${ev.key}` });
      return { notified: true };
    }),
  },
  ai_api_review: {
    label: "AI review through a paid API",
    description: "Lets the owner and finance send a sanitized estimate package (no client identity, no notes) to an external AI service for suggestions. Paid third-party service; needs a server-side key.",
    config: z.object({}).default({}),
  },
};
export const AUTOMATION_KEYS = Object.keys(AUTOMATIONS);

export async function listAutomations(db: Db, userId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rules = await tx.query("SELECT * FROM automation_rules WHERE org_id = $1", [m.orgId]);
    const runs = await tx.query(
      "SELECT rule, event_key, status, attempts, last_error, result, entity, entity_id, updated_at FROM automation_runs WHERE org_id = $1 ORDER BY updated_at DESC LIMIT 50",
      [m.orgId],
    );
    return {
      rules: Object.entries(AUTOMATIONS).map(([key, d]) => {
        const r = rules.find((x) => x.rule === key);
        return { rule: key, label: d.label, description: d.description, enabled: !!r?.enabled, config: r?.config ?? d.config.parse(undefined), updatedAt: r?.updated_at ?? null };
      }),
      runs,
      aiApiConfigured: aiApiConfigured(),
    };
  });
}

const automationInput = z.object({ enabled: z.boolean(), config: z.unknown().optional() });

/** Only the owner can turn an automation on or off. */
export async function setAutomation(db: Db, userId: string, rule: string, input: unknown) {
  const def = AUTOMATIONS[rule];
  if (!def) throw notFound("Unknown automation");
  const p = automationInput.safeParse(input);
  if (!p.success) throw unprocessable("Choose whether the automation is on or off.");
  const cfg = def.config.safeParse(p.data.config ?? undefined);
  if (!cfg.success) throw unprocessable("The automation settings are not valid.", cfg.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return db.system(async (tx) => {
    const m = await requireOwner(tx, userId);
    if (rule === "ai_api_review" && p.data.enabled && !aiApiConfigured()) {
      throw conflict("No AI service key is configured on the server. Add ANTHROPIC_API_KEY to the server environment first.");
    }
    const [before] = await tx.query("SELECT enabled, config FROM automation_rules WHERE org_id = $1 AND rule = $2", [m.orgId, rule]);
    const [row] = await tx.query(
      `INSERT INTO automation_rules (org_id, rule, enabled, config, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (org_id, rule) DO UPDATE SET enabled = EXCLUDED.enabled, config = EXCLUDED.config, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [m.orgId, rule, p.data.enabled, JSON.stringify(cfg.data), userId],
    );
    if (!before) await audit(tx, m, "automation_rules", row!.id, "create", { enabled: row!.enabled, config: row!.config });
    return row;
  });
}

const MAX_ATTEMPTS = 3;

/**
 * Runs enabled automations for every organization (or one). Each (rule, event) runs once: the
 * automation_runs unique key claims it. A failed event is retried up to three times on later runs.
 */
export async function runAutomations(db: Db, opts: { orgId?: string } = {}) {
  const rules = await db.system((tx) =>
    tx.query(`SELECT * FROM automation_rules WHERE enabled ${opts.orgId ? "AND org_id = $1" : ""}`, opts.orgId ? [opts.orgId] : []),
  );
  const summary = { succeeded: 0, failed: 0, skipped: 0 };
  for (const rule of rules) {
    const def = AUTOMATIONS[rule.rule];
    if (!def?.collect || !def.act) continue;
    const config = def.config.safeParse(rule.config);
    if (!config.success) continue;
    const events = await db.system((tx) => def.collect!(tx, rule.org_id, config.data));
    for (const ev of events) {
      const claimed = await db.system(async (tx) => {
        const [r] = await tx.query(
          `INSERT INTO automation_runs (org_id, rule, event_key, status, attempts, entity, entity_id, updated_at)
           VALUES ($1, $2, $3, 'pending', 1, $4, $5, now())
           ON CONFLICT (org_id, rule, event_key) DO UPDATE SET status = 'pending', attempts = automation_runs.attempts + 1, updated_at = now()
             WHERE (automation_runs.status = 'failed' AND automation_runs.attempts < ${MAX_ATTEMPTS})
                OR (automation_runs.status = 'pending' AND automation_runs.updated_at < now() - interval '15 minutes')
           RETURNING id, attempts`,
          [rule.org_id, rule.rule, ev.key, ev.entity ?? null, isUuid(ev.entityId) ? ev.entityId : null],
        );
        return r ?? null;
      });
      if (!claimed) { summary.skipped++; continue; }
      try {
        const result = await def.act(db, rule.org_id, ev, rule);
        await db.system((tx) => tx.query("UPDATE automation_runs SET status = 'succeeded', result = $2, last_error = NULL, updated_at = now() WHERE id = $1", [claimed.id, JSON.stringify(result ?? {})]));
        summary.succeeded++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.system(async (tx) => {
          await tx.query("UPDATE automation_runs SET status = 'failed', last_error = $2, updated_at = now() WHERE id = $1", [claimed.id, msg.slice(0, 1000)]);
          if (claimed.attempts >= MAX_ATTEMPTS) {
            await notify(tx, rule.org_id, { kind: "automation_failed", title: `Automation “${def.label}” failed three times`, body: msg.slice(0, 500), urgency: 1, link: "/settings?tab=automations", dedupeKey: `auto_failed:${rule.rule}:${ev.key}` });
          }
        });
        summary.failed++;
      }
    }
  }
  return summary;
}

/* ───────── AI review ───────── */

export const AI_DISCLAIMER = "Suggestions only — not verified. Nothing is changed until a person edits the estimate.";

const recKinds = ["pricing", "hours", "scope", "risk", "schedule", "tax", "other"] as const;

/** Schema for recommendations imported by hand or returned by the optional API. */
export const recommendationsSchema = z.object({
  model: z.string().trim().max(100).optional(),
  assumptions: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  recommendations: z
    .array(
      z.object({
        kind: z.enum(recKinds),
        title: z.string().trim().min(1).max(200),
        rationale: z.string().trim().min(1).max(4000),
        ref: z.string().trim().max(100).optional(),
        confidence: z.enum(["low", "medium", "high"]).default("medium"),
        suggestedChange: z
          .object({ field: z.string().trim().min(1).max(100), from: z.string().max(200).optional(), to: z.string().max(200).optional() })
          .optional(),
      }),
    )
    .min(1)
    .max(50),
});
export type Recommendations = z.infer<typeof recommendationsSchema>;

async function loadVersionForReview(tx: Tx, m: Membership, versionId: string) {
  const v = await loadOrg(tx, "estimate_versions", versionId, m.orgId);
  const [e] = await tx.query("SELECT project_id, number FROM estimates WHERE id = $1", [v.estimate_id]);
  const c = await computeDraft(tx, m.orgId, e!.project_id, v.rate_card_version_id, v.inputs);
  return { v, e: e!, c };
}

type Finding = { kind: (typeof recKinds)[number]; code: string; title: string; rationale: string; ref?: string };

/** Deterministic checks that need no AI service. */
export function builtInFindings(c: Awaited<ReturnType<typeof computeDraft>>): Finding[] {
  const out: Finding[] = [];
  const { result: r, inputs } = c;
  const t = r.totals;
  const target = inputs.settings.targetMarginPpm;
  if (t.services.marginPpm !== null && t.services.marginPpm < target) {
    out.push({ kind: "pricing", code: "services_margin_below_target", title: "Services contribution is below the target margin",
      rationale: `Services contribution margin is ${formatPpm(t.services.marginPpm)} against a ${formatPpm(target)} target. Review hours, rates or discounts before sending.` });
  }
  const discountShare = ratioPpm(t.discountCents, t.grossCents) ?? 0;
  if (discountShare > PPM_ONE / 10) {
    out.push({ kind: "pricing", code: "large_discount", title: "Discounts exceed 10% of the gross price",
      rationale: `Discounts total ${formatPpm(discountShare)} of the gross price.` });
  }
  for (const l of r.lines) {
    if (l.hoursCh > 0 && l.suggestedCh > 0) {
      const diff = ratioPpm(Math.abs(l.hoursCh - l.suggestedCh), l.suggestedCh) ?? 0;
      if (diff > PPM_ONE / 4) {
        out.push({ kind: "hours", code: "hours_override", ref: l.id, title: `${l.label}: hours differ from the suggestion by ${formatPpm(diff)}`,
          rationale: `Entered ${(l.hoursCh / 100).toFixed(2)} h; the template suggests ${(l.suggestedCh / 100).toFixed(2)} h. Confirm the reason is recorded.` });
      }
    }
    if (l.method === "capped_hourly" && !l.capCents) {
      out.push({ kind: "risk", code: "cap_missing", ref: l.id, title: `${l.label}: capped hourly line without a cap`, rationale: "A not-to-exceed amount protects both sides." });
    }
  }
  const roomsWithScope = new Set(r.lines.filter((l) => l.roomId).map((l) => l.roomId));
  for (const room of inputs.rooms) {
    if (!roomsWithScope.has(room.id) && !room.repeatOfRoomId) {
      out.push({ kind: "scope", code: "room_without_scope", ref: room.id, title: `${room.code}: no services are scoped for this room`, rationale: "Either add services or remove the room so the proposal matches the scope." });
    }
  }
  if (!inputs.taxProfile && t.goodsRevenueCents > 0) {
    out.push({ kind: "tax", code: "no_tax_profile", title: "Goods are included but no tax profile is selected", rationale: "Choose the project's tax profile so sales tax on goods is calculated. Confirm taxability with your accountant." });
  }
  if (r.schedule.length === 0 && t.contractCents > 0) {
    out.push({ kind: "schedule", code: "no_payment_schedule", title: "No payment schedule", rationale: "Add milestones so billing can follow the proposal." });
  }
  for (const i of r.issues.filter((x) => x.level === "warning")) {
    out.push({ kind: "risk", code: `engine:${i.code}`, ref: i.ref, title: i.message.slice(0, 200), rationale: i.message });
  }
  return out;
}

/** Re-runs the built-in checks and replaces earlier unreviewed built-in suggestions for this version. */
export async function runBuiltInReview(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const { c } = await loadVersionForReview(tx, m, versionId);
    const findings = builtInFindings(c);
    await tx.query("DELETE FROM ai_recommendations WHERE org_id = $1 AND entity = 'estimate_versions' AND entity_id = $2 AND source = 'built_in' AND status = 'suggested'", [m.orgId, versionId]);
    for (const f of findings) {
      await tx.query(
        `INSERT INTO ai_recommendations (org_id, entity, entity_id, source, kind, title, payload) VALUES ($1, 'estimate_versions', $2, 'built_in', $3, $4, $5)`,
        [m.orgId, versionId, f.kind, f.title, JSON.stringify({ code: f.code, rationale: f.rationale, ref: f.ref ?? null })],
      );
    }
    return listRecsIn(tx, m.orgId, versionId);
  });
}

/**
 * A package that can be reviewed by any AI tool the owner chooses. It holds no client or project
 * name, no addresses, no free-text notes and no custom line wording — only codes, quantities and
 * money. It does hold internal costs, so only the owner or financial administrator can export it.
 */
export function sanitizedPackage(c: Awaited<ReturnType<typeof computeDraft>>, versionId: string) {
  const r = c.result;
  const roomCode = new Map(c.inputs.rooms.map((x) => [x.id, x.code]));
  const line = (l: (typeof r.lines)[number]) => ({
    ref: l.id,
    service: l.source === "service" ? l.serviceCode : "custom",
    category: l.category, bucket: l.bucket, method: l.method, role: l.role,
    room: l.roomId ? roomCode.get(l.roomId) ?? null : null,
    suggestedHours: l.suggestedCh / 100, hours: l.hoursCh / 100,
    clientRateCents: l.clientRateCents, costRateCents: l.costRateCents,
    quantity: l.quantity, netCents: l.netCents, laborCostCents: l.laborCostCents, vendorCostCents: l.vendorCostCents, overheadCents: l.overheadCents,
    optional: l.optional, capCents: l.capCents,
  });
  return {
    packageVersion: 1,
    versionRef: versionId,
    notice: "Sanitized package: contains no client identity, contact details, notes or patient information.",
    project: { complexity: c.inputs.project.complexity, defaultRevisionRounds: c.inputs.project.defaultRevisionRounds },
    rooms: c.inputs.rooms.map((x) => ({ code: x.code, template: x.templateKey, sqft: x.sqft, complexity: x.complexity, condition: x.condition, repeats: x.repeatOfRoomId ? roomCode.get(x.repeatOfRoomId) ?? null : null, revisionRounds: x.revisionRounds })),
    lines: r.lines.map(line),
    optionalLines: r.optionalLines.map(line),
    totals: {
      grossCents: r.totals.grossCents, discountCents: r.totals.discountCents, contractCents: r.totals.contractCents, taxCents: r.totals.taxCents,
      totalHours: r.totals.totalHoursCh / 100, servicesMarginPpm: r.totals.services.marginPpm, goodsMarginPpm: r.totals.goods.marginPpm,
      blendedMarginPpm: r.totals.blended.marginPpm, effectiveHourlyCents: r.totals.effectiveHourlyCents, totalSqft: r.totals.totalSqft,
    },
    settings: { targetMarginPpm: c.inputs.settings.targetMarginPpm, restrictedMarginPpm: c.inputs.settings.restrictedMarginPpm },
    schedule: r.schedule.map((s) => ({ label: s.label, basis: s.basis, sharePpm: s.sharePpm, amountCents: s.amountCents })),
    engineIssues: r.issues.map((i) => ({ level: i.level, code: i.code })),
  };
}

export const REVIEW_INSTRUCTIONS =
  "You are reviewing an interior design studio's internal estimate for a wellness or mental-health clinic. " +
  "Money is in integer cents; percentages are parts per million (10,000 = 1%). " +
  "Suggest at most 15 specific, actionable improvements to scope completeness, hours, pricing, risk or the payment schedule. " +
  "Reference lines by their `ref`. State every assumption. Do not invent facts the package does not contain. " +
  "Reply only with JSON matching `responseSchema`.";

export async function exportReviewPackage(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const { c } = await loadVersionForReview(tx, m, versionId);
    const pkg = sanitizedPackage(c, versionId);
    await audit(tx, m, "estimate_versions", versionId, "ai_package_export");
    return {
      instructions: REVIEW_INSTRUCTIONS,
      responseSchema: {
        model: "string (optional): the AI tool used",
        assumptions: ["string"],
        recommendations: [{ kind: recKinds.join(" | "), title: "string", rationale: "string", ref: "string (optional)", confidence: "low | medium | high", suggestedChange: { field: "string", from: "string", to: "string" } }],
      },
      package: pkg,
    };
  });
}

async function storeRecs(tx: Tx, m: Membership, versionId: string, source: "manual_import" | "api", data: Recommendations) {
  for (const r of data.recommendations) {
    await tx.query(
      `INSERT INTO ai_recommendations (org_id, entity, entity_id, source, model, kind, title, payload, assumptions)
       VALUES ($1, 'estimate_versions', $2, $3, $4, $5, $6, $7, $8)`,
      [m.orgId, versionId, source, data.model ?? null, r.kind, r.title,
        JSON.stringify({ rationale: r.rationale, ref: r.ref ?? null, confidence: r.confidence, suggestedChange: r.suggestedChange ?? null }),
        JSON.stringify(data.assumptions)],
    );
  }
  await audit(tx, m, "estimate_versions", versionId, `ai_${source}`, { count: data.recommendations.length, model: data.model ?? null });
}

/** Imports recommendations pasted from any AI tool. Validated strictly; stored as suggestions only. */
export async function importRecommendations(db: Db, userId: string, versionId: string, input: unknown) {
  let body = input;
  if (body && typeof body === "object" && "json" in (body as Row) && typeof (body as Row).json === "string") {
    try { body = JSON.parse((body as Row).json); } catch { throw unprocessable("The pasted text is not valid JSON."); }
  }
  const p = recommendationsSchema.safeParse(body);
  if (!p.success) throw unprocessable("The recommendations do not match the expected format.", p.error.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })));
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "estimate_versions", versionId, m.orgId);
    await storeRecs(tx, m, versionId, "manual_import", p.data);
    return listRecsIn(tx, m.orgId, versionId);
  });
}

async function listRecsIn(tx: Tx, orgId: string, versionId: string) {
  const items = await tx.query(
    `SELECT id, source, model, kind, title, payload, assumptions, status, decision_note, decided_by, decided_at, created_at
     FROM ai_recommendations WHERE org_id = $1 AND entity = 'estimate_versions' AND entity_id = $2
     ORDER BY status = 'suggested' DESC, created_at DESC`,
    [orgId, versionId],
  );
  return { disclaimer: AI_DISCLAIMER, items };
}

export async function listRecommendations(db: Db, userId: string, versionId: string) {
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await loadOrg(tx, "estimate_versions", versionId, m.orgId);
    return { ...(await listRecsIn(tx, m.orgId, versionId)), api: { configured: aiApiConfigured(), enabled: await aiApiEnabled(tx, m.orgId) } };
  });
}

const decisionSchema = z.object({ decision: z.enum(["accepted", "dismissed"]), note: z.string().trim().max(2000).default("") });

/** Records the reviewer's decision. Accepting never edits the estimate; a person applies the change. */
export async function decideRecommendation(db: Db, userId: string, id: string, input: unknown) {
  const p = decisionSchema.safeParse(input);
  if (!p.success) throw unprocessable("Choose accept or dismiss.");
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    const rec = await loadOrg(tx, "ai_recommendations", id, m.orgId, { lock: true });
    if (rec.status !== "suggested") throw conflict("This recommendation has already been decided.");
    const [row] = await tx.query(
      "UPDATE ai_recommendations SET status = $2, decision_note = $3, decided_by = $4, decided_at = now() WHERE id = $1 RETURNING *",
      [id, p.data.decision, p.data.note, userId],
    );
    await audit(tx, m, "ai_recommendations", id, p.data.decision, { status: p.data.decision, note: p.data.note }, { status: "suggested" });
    return row;
  });
}

/* ── Optional paid API ── */

export const AI_MODEL = process.env.AI_REVIEW_MODEL || "claude-opus-5-5";
export const aiApiConfigured = () => !!process.env.ANTHROPIC_API_KEY;
async function aiApiEnabled(tx: Tx, orgId: string) {
  const [r] = await tx.query("SELECT enabled FROM automation_rules WHERE org_id = $1 AND rule = 'ai_api_review'", [orgId]);
  return !!r?.enabled;
}

/** Sends a package to a reviewer and returns unvalidated JSON plus the model name. Injected in tests. */
export type Reviewer = (pkg: unknown, instructions: string) => Promise<{ model: string; output: unknown }>;

/**
 * Default reviewer: the official Anthropic SDK (optional dependency), loaded only when used.
 * The key is read from the server environment and never sent to the browser.
 */
export const anthropicReviewer: Reviewer = async (pkg, instructions) => {
  let Anthropic: typeof import("@anthropic-ai/sdk").default;
  let betaZodOutputFormat: typeof import("@anthropic-ai/sdk/helpers/beta/zod").betaZodOutputFormat;
  try {
    Anthropic = (await import("@anthropic-ai/sdk")).default;
    betaZodOutputFormat = (await import("@anthropic-ai/sdk/helpers/beta/zod")).betaZodOutputFormat;
  } catch {
    throw conflict("The optional AI package is not installed on the server.");
  }
  const z4 = await import("zod/v4");
  const outSchema = z4.object({
    assumptions: z4.array(z4.string()),
    recommendations: z4.array(z4.object({
      kind: z4.enum(recKinds), title: z4.string(), rationale: z4.string(), ref: z4.string().optional(),
      confidence: z4.enum(["low", "medium", "high"]),
      suggestedChange: z4.object({ field: z4.string(), from: z4.string().optional(), to: z4.string().optional() }).optional(),
    })),
  });
  const client = new Anthropic({ timeout: 5 * 60_000 });
  try {
    const resp = await client.beta.messages.parse({
      model: AI_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high", format: betaZodOutputFormat(outSchema) },
      system: instructions,
      messages: [{ role: "user", content: JSON.stringify(pkg) }],
    });
    if (resp.stop_reason === "refusal") throw conflict("The AI service declined to review this package.");
    if (resp.stop_reason === "max_tokens" || !resp.parsed_output) throw conflict("The AI service returned an incomplete answer. Try again.");
    return { model: resp.model, output: resp.parsed_output };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw conflict("The AI service rejected the server's key.");
    if (e instanceof Anthropic.RateLimitError) throw conflict("The AI service is busy. Try again in a minute.");
    if (e instanceof Anthropic.APIError) throw conflict(`The AI service returned an error (${e.status ?? "network"}).`);
    throw e;
  }
};

/** Owner or finance; only when the owner has enabled the paid API and a key is configured. */
export async function runApiReview(db: Db, userId: string, versionId: string, reviewer: Reviewer = anthropicReviewer) {
  const pkg = await db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    if (!aiApiConfigured()) throw conflict("No AI service key is configured on the server.");
    if (!(await aiApiEnabled(tx, m.orgId))) throw forbidden("The owner has not enabled the paid AI review.");
    const { c } = await loadVersionForReview(tx, m, versionId);
    return sanitizedPackage(c, versionId);
  });
  const { model, output } = await reviewer(pkg, REVIEW_INSTRUCTIONS);
  const p = recommendationsSchema.safeParse({ ...(output as Row), model });
  if (!p.success) throw unprocessable("The AI service's answer did not match the expected format; nothing was stored.");
  return db.system(async (tx) => {
    const m = await requireFinance(tx, userId);
    await storeRecs(tx, m, versionId, "api", p.data);
    return listRecsIn(tx, m.orgId, versionId);
  });
}

