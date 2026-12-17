import { z } from "zod";
import { loadedCostCents } from "../src/domain/rates";
import { clientSchema, projectSchema, rateCardVersionSchema, serviceTemplateSchema, settingsSchema, taxProfileSchema } from "../src/domain/schemas";
import { ROLE_CODES } from "../src/domain/types";
import {
  currentRateCardVersionId,
  loadRateCard,
  loadServices,
  loadSettings,
  rowToRoomTemplate,
  rowToTaxProfile,
  SERVICE_COLUMNS,
  serviceToValues,
} from "./catalog";
import type { Db, Tx } from "./db";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "./errors";
import {
  applyCurrentRates,
  createEstimate,
  draftDocument,
  duplicateEstimate,
  getVersion,
  membershipOf,
  ownerApprove,
  rejectVersion,
  reviseEstimate,
  saveDraft,
  simulateDiscount,
  staffRecordAcceptance,
  submitVersion,
  withdrawVersion,
  type Membership,
} from "./estimates";
import { FileResponse, Router, type Ctx } from "./http";
import { renderInternalReportPdf, renderProposalPdf } from "./pdf/documents";
import { registerOperations } from "./routes/operations";
import { registerInsights } from "./routes/insights";
import { registerProcurement } from "./routes/procurement";
import { SANDBOX_USERS } from "./sandbox";
import { memoryFileStore, type FileStore } from "./work";
import * as cleanup from "./cleanup";
import * as salestax from "./salestax";
import { setupLocalStudio } from "./local";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidParam = (v: string | undefined) => {
  if (!v || !UUID.test(v)) throw notFound();
  return v;
};

export function buildApi(db: Db, opts: { sandbox: boolean; files?: FileStore; local?: boolean; onQuit?: () => void }) {
  const r = new Router();
  registerOperations(r, db, opts.files ?? memoryFileStore());
  registerProcurement(r, db);
  registerInsights(r, db);

  /* ───────── Sales tax by ZIP code ───────── */
  r.get("/api/tax-rates/status", (c) => salestax.taxRateStatus(db, user(c)));
  r.post("/api/tax-rates/import", async (c) => salestax.importRateFiles(db, user(c), await c.body(40_000_000)));
  r.get("/api/tax-rates/zip/:zip", (c) => salestax.lookupZip(db, user(c), c.params.zip ?? ""));
  r.post("/api/tax-rates/zip/:zip/apply", (c) => salestax.applyZipRate(db, user(c), c.params.zip ?? ""));
  r.post("/api/tax-rates/apply-all", (c) => salestax.applyAllZipRates(db, user(c)));
  r.put("/api/projects/:id/zip", async (c) => salestax.setProjectZip(db, user(c), uuidParam(c.params.id), await c.body()));

  const user = (c: Ctx) => {
    if (!c.userId) throw new HttpError(401, "Sign in to continue.");
    return c.userId;
  };
  const member = async (c: Ctx): Promise<Membership> => {
    const m = await db.system((tx) => membershipOf(tx, user(c)));
    if (!m || !m.isStaff) throw forbidden("This workspace is for Otherwell staff.");
    return m;
  };
  /** RLS-enforced access for the signed-in user. */
  const asUser = <T,>(c: Ctx, fn: (tx: Tx) => Promise<T>) => db.asUser(user(c), fn);

  /* ───────── Session ───────── */

  r.get("/api/session", async (c) => {
    const m = c.userId ? await db.system((tx) => membershipOf(tx, c.userId!)) : null;
    return {
      userId: c.userId,
      membership: m,
      sandbox: opts.sandbox,
      local: !!opts.local,
      sandboxUsers: opts.sandbox ? Object.values(SANDBOX_USERS).map((u) => ({ id: u.id, name: u.name, role: u.role })) : [],
    };
  });

  /* ───────── Catalog / settings ───────── */

  r.get("/api/catalog", async (c) => {
    const m = await member(c);
    return asUser(c, async (tx) => {
      const versionId = await currentRateCardVersionId(tx, m.orgId);
      const roomTemplates = (await tx.query("SELECT * FROM room_templates WHERE org_id = $1 AND NOT archived ORDER BY name", [m.orgId])).map(rowToRoomTemplate);
      const taxProfiles = (await tx.query("SELECT * FROM tax_profiles WHERE org_id = $1 AND NOT archived ORDER BY name", [m.orgId])).map(rowToTaxProfile);
      const packages = await tx.query("SELECT id, name, description, service_codes FROM service_packages WHERE org_id = $1 AND NOT archived ORDER BY name", [m.orgId]);
      return {
        services: await loadServices(tx, m.orgId),
        roomTemplates,
        // Costs come back only for owner / finance (RLS returns no cost rows to others).
        rateCard: await loadRateCard(tx, versionId, m.canSeeCosts),
        settings: await loadSettings(tx, m.orgId),
        taxProfiles,
        packages,
      };
    });
  });

  r.get("/api/rate-card/versions", async (c) => {
    const m = await member(c);
    return asUser(c, (tx) =>
      tx.query(
        `SELECT v.id, v.version_number, v.note, v.locked, v.created_at FROM rate_card_versions v
         JOIN rate_cards c ON c.id = v.rate_card_id WHERE c.org_id = $1 AND c.is_default ORDER BY v.version_number DESC`,
        [m.orgId],
      ),
    );
  });

  /** A rate change never edits an existing version: it publishes a new one. */
  r.post("/api/rate-card/versions", async (c) => {
    const m = await member(c);
    if (!m.canSeeCosts) throw forbidden("Only the owner or financial administrator can change rates.");
    const input = rateCardVersionSchema.parse(await c.body());
    if (new Set(input.roles.map((x) => x.code)).size !== ROLE_CODES.length) throw unprocessable("Every role must appear exactly once.");
    return asUser(c, async (tx) => {
      const [card] = await tx.query("SELECT id FROM rate_cards WHERE org_id = $1 AND is_default", [m.orgId]);
      const [last] = await tx.query("SELECT max(version_number) AS n FROM rate_card_versions WHERE rate_card_id = $1", [card!.id]);
      const [v] = await tx.query(
        "INSERT INTO rate_card_versions (org_id, rate_card_id, version_number, note, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, version_number",
        [m.orgId, card!.id, Number(last!.n) + 1, input.note, m.userId],
      );
      await tx.query("SELECT set_config('ow.audit_reason', $1, true)", [input.note]);
      for (const role of input.roles) {
        await tx.query("INSERT INTO rate_card_roles (org_id, version_id, role_code, name, client_rate_cents) VALUES ($1, $2, $3, $4, $5)", [m.orgId, v!.id, role.code, role.name, role.clientRateCents]);
        await tx.query(
          "INSERT INTO rate_card_role_costs (org_id, version_id, role_code, cost_basis, cost_rate_cents, cost_includes_overhead) VALUES ($1, $2, $3, $4, $5, $6)",
          [m.orgId, v!.id, role.code, JSON.stringify(role.costBasis), loadedCostCents(role.costBasis), role.costIncludesOverhead],
        );
      }
      return { versionId: v!.id, versionNumber: v!.version_number };
    });
  });

  r.put("/api/settings", async (c) => {
    const m = await member(c);
    if (!m.canSeeCosts) throw forbidden("Only the owner or financial administrator can change pricing settings.");
    const s = settingsSchema.parse(await c.body());
    return asUser(c, async (tx) => {
      const rows = await tx.query(
        `UPDATE pricing_settings SET target_margin_ppm = $2, restricted_margin_ppm = $3, overhead_per_hour_cents = $4,
           hour_increment_ch = $5, complexity_ppm = $6, proposal_valid_days = $7 WHERE org_id = $1 RETURNING org_id`,
        [m.orgId, s.targetMarginPpm, s.restrictedMarginPpm, s.overheadPerHourCents, s.hourIncrementCh, JSON.stringify(s.complexityPpm), s.proposalValidDays],
      );
      if (!rows.length) throw forbidden();
      return { ok: true };
    });
  });

  r.post("/api/tax-profiles", async (c) => {
    const m = await member(c);
    const body = taxProfileSchema.omit({ id: true, exemption: true }).parse(await c.body());
    return asUser(c, async (tx) => {
      const [row] = await tx.query(
        "INSERT INTO tax_profiles (org_id, name, jurisdiction, rate_ppm, taxable_classes, source) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        [m.orgId, body.name, body.jurisdiction, body.ratePpm, body.taxableClasses, body.source],
      );
      return row;
    });
  });

  r.patch("/api/tax-profiles/:id", async (c) => {
    await member(c);
    const id = uuidParam(c.params.id);
    const body = taxProfileSchema.omit({ id: true, exemption: true }).extend({ archived: z.boolean().optional() }).parse(await c.body());
    return asUser(c, async (tx) => {
      const rows = await tx.query(
        "UPDATE tax_profiles SET name = $2, jurisdiction = $3, rate_ppm = $4, taxable_classes = $5, source = $6, archived = coalesce($7, archived) WHERE id = $1 RETURNING id",
        [id, body.name, body.jurisdiction, body.ratePpm, body.taxableClasses, body.source, body.archived ?? null],
      );
      if (!rows.length) throw forbidden("Only the owner or financial administrator can change tax profiles.");
      return rows[0];
    });
  });

  /* ───────── Service library ───────── */

  const serviceWrite = async (c: Ctx, id: string | null) => {
    const m = await member(c);
    if (!m.canManageDesign) throw forbidden("Only the owner or a design manager can edit the service library.");
    const s = serviceTemplateSchema.parse(await c.body());
    const values = serviceToValues({ ...s, role: s.role });
    return asUser(c, async (tx) => {
      if (id) {
        const sets = SERVICE_COLUMNS.map((col, i) => `${col} = $${i + 2}`).join(", ");
        const rows = await tx.query(`UPDATE service_templates SET ${sets}, revision = revision + 1 WHERE id = $1 RETURNING id`, [id, ...values]);
        if (!rows.length) throw notFound("Service not found");
        return rows[0];
      }
      const cols = SERVICE_COLUMNS.join(", ");
      const ph = SERVICE_COLUMNS.map((_, i) => `$${i + 2}`).join(", ");
      const [row] = await tx.query(`INSERT INTO service_templates (org_id, ${cols}) VALUES ($1, ${ph}) RETURNING id`, [m.orgId, ...values]);
      return row;
    });
  };
  r.post("/api/services", (c) => serviceWrite(c, null));
  r.put("/api/services/:id", (c) => serviceWrite(c, uuidParam(c.params.id)));
  r.post("/api/services/:id/duplicate", async (c) => {
    const m = await member(c);
    if (!m.canManageDesign) throw forbidden("Only the owner or a design manager can edit the service library.");
    const id = uuidParam(c.params.id);
    return asUser(c, async (tx) => {
      const [src] = await tx.query("SELECT code FROM service_templates WHERE id = $1", [id]);
      if (!src) throw notFound();
      let code = `${src.code}-COPY`;
      for (let i = 2; (await tx.query("SELECT 1 FROM service_templates WHERE org_id = $1 AND code = $2", [m.orgId, code])).length; i++) code = `${src.code}-COPY${i}`;
      const cols = SERVICE_COLUMNS.filter((x) => x !== "code" && x !== "name").join(", ");
      const [row] = await tx.query(
        `INSERT INTO service_templates (org_id, code, name, ${cols}) SELECT org_id, $2, name || ' (copy)', ${cols} FROM service_templates WHERE id = $1 RETURNING id`,
        [id, code],
      );
      return row;
    });
  });

  /* ───────── Clients and projects (RLS path) ───────── */

  r.get("/api/clients", async (c) => {
    await member(c);
    return asUser(c, (tx) =>
      tx.query(
        `SELECT c.*, (SELECT count(*)::int FROM projects p WHERE p.client_id = c.id) AS project_count,
           (SELECT json_build_object('name', name, 'email', email, 'phone', phone, 'title', title) FROM client_contacts cc WHERE cc.client_id = c.id ORDER BY is_primary DESC, created_at LIMIT 1) AS contact
         FROM clients c WHERE NOT c.archived ORDER BY c.name`,
      ),
    );
  });

  r.post("/api/clients", async (c) => {
    const m = await member(c);
    const b = clientSchema.parse(await c.body());
    return asUser(c, async (tx) => {
      const [row] = await tx.query(
        "INSERT INTO clients (org_id, name, business_name, industry, facility_type, website, notes, source_lead_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
        [m.orgId, b.name, b.businessName, b.industry, b.facilityType, b.website, b.notes, b.sourceLeadId ?? null],
      );
      if (b.contact?.name) {
        await tx.query(
          "INSERT INTO client_contacts (org_id, client_id, name, title, email, phone, is_primary) VALUES ($1, $2, $3, $4, $5, $6, true)",
          [m.orgId, row!.id, b.contact.name, b.contact.title, b.contact.email, b.contact.phone],
        );
      }
      return row;
    });
  });

  r.get("/api/projects", async (c) => {
    await member(c);
    return asUser(c, (tx) =>
      tx.query(
        `SELECT p.id, p.name, p.status, p.location, p.facility_type, p.budget_cents, p.target_opening, p.created_at, c.name AS client_name, c.id AS client_id,
           (SELECT count(*)::int FROM estimates e WHERE e.project_id = p.id) AS estimate_count
         FROM projects p JOIN clients c ON c.id = p.client_id ORDER BY p.created_at DESC`,
      ),
    );
  });

  r.post("/api/projects", async (c) => {
    const m = await member(c);
    const b = projectSchema.parse(await c.body());
    return asUser(c, async (tx) => {
      const [client] = await tx.query("SELECT id FROM clients WHERE id = $1", [b.clientId]);
      if (!client) throw notFound("Client not found");
      const [row] = await tx.query(
        `INSERT INTO projects (org_id, client_id, name, location, facility_type, construction_type, complexity, budget_cents, target_opening, desired_completion, intake, created_by, site_zip)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [m.orgId, b.clientId, b.name, b.location, b.facilityType, b.intake.existingVsNew, b.complexity, b.intake.budgetCents, b.intake.targetOpening, b.intake.desiredCompletion, JSON.stringify(b.intake), m.userId, b.siteZip || null],
      );
      return row;
    });
  });

  r.get("/api/projects/:id", async (c) => {
    await member(c);
    const id = uuidParam(c.params.id);
    return asUser(c, async (tx) => {
      const [p] = await tx.query(
        `SELECT p.*, c.name AS client_name, c.business_name FROM projects p JOIN clients c ON c.id = p.client_id WHERE p.id = $1`,
        [id],
      );
      if (!p) throw notFound("Project not found");
      const estimates = await tx.query(
        `SELECT e.id, e.number, e.title, e.kind, e.created_at,
           (SELECT json_agg(json_build_object('id', v.id, 'versionNumber', v.version_number, 'status', v.status, 'contractCents', v.contract_cents,
              'totalCents', v.total_cents, 'requiresOwnerApproval', v.requires_owner_approval, 'hasBlockingIssues', v.has_blocking_issues,
              'validUntil', v.valid_until, 'updatedAt', v.updated_at) ORDER BY v.version_number DESC)
            FROM estimate_versions v WHERE v.estimate_id = e.id) AS versions
         FROM estimates e WHERE e.project_id = $1 ORDER BY e.created_at DESC`,
        [id],
      );
      const rooms = await tx.query("SELECT id, code, name, sqft, repeat_of_room_id FROM rooms WHERE project_id = $1 ORDER BY sort", [id]);
      const contract = await tx.query(
        "SELECT bucket, sum(contract_cents)::bigint AS cents, sum(approved_hours_ch)::int AS hours FROM contract_lines WHERE project_id = $1 AND active GROUP BY bucket",
        [id],
      );
      return { project: p, estimates, approvedRooms: rooms, approvedScope: contract };
    });
  });

  /* ───────── Deleting mistakes and test records (financial history is always kept) ───────── */
  r.get("/api/projects/:id/deletable", (c) => cleanup.projectDeletability(db, user(c), c.params.id ?? ""));
  r.delete("/api/projects/:id", (c) => cleanup.deleteProject(db, user(c), c.params.id ?? ""));
  r.delete("/api/estimates/:id", (c) => cleanup.deleteEstimate(db, user(c), c.params.id ?? ""));
  r.delete("/api/clients/:id", (c) => cleanup.deleteClient(db, user(c), c.params.id ?? ""));
  if (opts.local) {
    // Private Mac mode only: the Quit button. The reply is sent first, then the app closes cleanly.
    r.post("/api/local/quit", async (c) => {
      user(c);
      setTimeout(() => opts.onQuit?.(), 300);
      return { ok: true };
    });
    // Private Mac mode only. The app backs everything up each time it opens, so this can be undone.
    r.post("/api/local/erase-everything", async (c) => {
      const b = (await c.body()) as { confirm?: unknown } | null;
      const out = await cleanup.eraseEverything(db, user(c), b?.confirm);
      await setupLocalStudio(db);
      return out;
    });
  }

  r.patch("/api/projects/:id", async (c) => {
    await member(c);
    const id = uuidParam(c.params.id);
    const b = z.object({ status: z.enum(["intake", "estimating", "proposed", "active", "on_hold", "completed", "cancelled"]) }).parse(await c.body());
    return asUser(c, async (tx) => {
      const rows = await tx.query("UPDATE projects SET status = $2 WHERE id = $1 RETURNING id", [id, b.status]);
      if (!rows.length) throw notFound();
      return rows[0];
    });
  });

  /* ───────── Estimates ───────── */

  r.get("/api/estimates", async (c) => {
    await member(c);
    return asUser(c, (tx) =>
      tx.query(
        `SELECT e.id, e.number, e.title, p.name AS project_name, p.id AS project_id, c.name AS client_name,
           v.id AS version_id, v.version_number, v.status, v.contract_cents, v.total_cents, v.valid_until, v.updated_at,
           v.requires_owner_approval, v.owner_approval_id IS NOT NULL AS owner_approved, v.has_blocking_issues
         FROM estimates e JOIN projects p ON p.id = e.project_id JOIN clients c ON c.id = p.client_id
         JOIN LATERAL (SELECT * FROM estimate_versions v WHERE v.estimate_id = e.id ORDER BY version_number DESC LIMIT 1) v ON true
         ORDER BY v.updated_at DESC`,
      ),
    );
  });

  r.post("/api/projects/:id/estimates", async (c) => {
    const b = z.object({ title: z.string().max(200).default(""), kind: z.enum(["preliminary", "proposal"]).default("proposal") }).parse(await c.body());
    return createEstimate(db, user(c), { projectId: uuidParam(c.params.id), title: b.title, kind: b.kind });
  });
  r.post("/api/estimates/:id/revise", (c) => reviseEstimate(db, user(c), uuidParam(c.params.id)));
  r.post("/api/estimates/:id/duplicate", async (c) => {
    const b = z.object({ projectId: z.string().uuid() }).parse(await c.body());
    return duplicateEstimate(db, user(c), uuidParam(c.params.id), b.projectId);
  });

  r.get("/api/versions/:id", (c) => getVersion(db, user(c), uuidParam(c.params.id)));
  r.put("/api/versions/:id/inputs", async (c) => saveDraft(db, user(c), uuidParam(c.params.id), await c.body()));
  r.post("/api/versions/:id/owner-approval", async (c) => {
    const b = z.object({ note: z.string().max(1000) }).parse(await c.body());
    return ownerApprove(db, user(c), uuidParam(c.params.id), b.note);
  });
  r.post("/api/versions/:id/simulate", async (c) => simulateDiscount(db, user(c), uuidParam(c.params.id), await c.body()));
  r.post("/api/versions/:id/submit", (c) => submitVersion(db, user(c), uuidParam(c.params.id)));
  r.post("/api/versions/:id/withdraw", (c) => withdrawVersion(db, user(c), uuidParam(c.params.id)));
  r.post("/api/versions/:id/apply-current-rates", (c) => applyCurrentRates(db, user(c), uuidParam(c.params.id)));
  r.post("/api/versions/:id/accept", async (c) => {
    const b = z.object({ name: z.string().min(1).max(200), email: z.string().max(200), note: z.string().max(1000).default("") }).parse(await c.body());
    return staffRecordAcceptance(db, user(c), uuidParam(c.params.id), { ...b, ip: c.ip, userAgent: c.req.headers["user-agent"] ?? null });
  });
  r.post("/api/versions/:id/reject", async (c) => {
    const b = z.object({ name: z.string().max(200), email: z.string().max(200).default(""), note: z.string().max(1000).default("") }).parse(await c.body());
    return rejectVersion(db, user(c), uuidParam(c.params.id), { ...b, ip: c.ip, userAgent: c.req.headers["user-agent"] ?? null });
  });

  r.get("/api/versions/:id/pdf", async (c) => {
    const type = c.query.get("type") ?? "proposal";
    const d = await draftDocument(db, user(c), uuidParam(c.params.id));
    const download = c.query.get("download") === "1";
    if (type === "internal") {
      if (!d.internal) throw forbidden("The internal profitability report is restricted to the owner and financial administrator.");
      const bytes = await renderInternalReportPdf({ number: d.doc.number, versionNumber: d.doc.versionNumber, projectName: d.doc.project.name, status: d.doc.status }, d.inputs, d.internal);
      return new FileResponse(bytes, "application/pdf", `${d.doc.number}-r${d.doc.versionNumber}-internal.pdf`, download);
    }
    const bytes = await renderProposalPdf(d.doc);
    return new FileResponse(bytes, "application/pdf", `${d.doc.number}-r${d.doc.versionNumber}${d.doc.status === "draft" ? "-DRAFT" : ""}.pdf`, download);
  });

  /* ───────── Overview ───────── */

  r.get("/api/overview", async (c) => {
    const m = await member(c);
    return asUser(c, async (tx) => {
      const [k] = await tx.query(
        `SELECT
           (SELECT count(*)::int FROM projects WHERE status = 'active') AS active_projects,
           (SELECT count(*)::int FROM projects WHERE status IN ('intake','estimating','proposed')) AS pipeline_projects,
           (SELECT count(*)::int FROM estimate_versions WHERE status = 'submitted' AND (valid_until IS NULL OR valid_until >= current_date)) AS outstanding_proposals,
           (SELECT coalesce(sum(contract_cents),0)::bigint FROM estimate_versions WHERE status = 'submitted' AND (valid_until IS NULL OR valid_until >= current_date)) AS pipeline_cents,
           (SELECT coalesce(sum(contract_cents),0)::bigint FROM estimate_versions WHERE status = 'accepted') AS signed_cents,
           (SELECT count(*)::int FROM estimate_versions WHERE status = 'draft') AS drafts`,
      );
      let contribution: number | null = null;
      if (m.canSeeCosts) {
        const [x] = await tx.query(
          "SELECT coalesce(sum(i.contribution_cents),0)::bigint AS c FROM estimate_version_internals i JOIN estimate_versions v ON v.id = i.version_id WHERE v.status = 'accepted'",
        );
        contribution = Number(x!.c);
      }
      const actions = await tx.query(
        `SELECT * FROM (
           SELECT 1 AS urgency, 'owner_approval' AS kind, v.id AS version_id, e.number, p.name AS project_name,
             'Approve below-threshold or adjusted pricing' AS label, v.updated_at AS at
           FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
           WHERE v.status = 'draft' AND v.requires_owner_approval AND v.owner_approval_id IS NULL
           UNION ALL
           SELECT 2, 'expiring', v.id, e.number, p.name, 'Proposal expires ' || to_char(v.valid_until, 'Mon DD') || ' — follow up', v.updated_at
           FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
           WHERE v.status = 'submitted' AND v.valid_until BETWEEN current_date AND current_date + 7
           UNION ALL
           SELECT 3, 'expired', v.id, e.number, p.name, 'Proposal expired unanswered — revise or withdraw', v.updated_at
           FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
           WHERE v.status = 'submitted' AND v.valid_until < current_date
           UNION ALL
           SELECT 4, 'blocking', v.id, e.number, p.name, 'Draft has blocking issues to resolve', v.updated_at
           FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
           WHERE v.status = 'draft' AND v.has_blocking_issues
           UNION ALL
           SELECT 5, 'awaiting_client', v.id, e.number, p.name, 'Awaiting client decision', v.submitted_at
           FROM estimate_versions v JOIN estimates e ON e.id = v.estimate_id JOIN projects p ON p.id = e.project_id
           WHERE v.status = 'submitted' AND v.valid_until > current_date + 7
         ) q ORDER BY urgency, at DESC LIMIT 50`,
      );
      return {
        metrics: {
          activeProjects: k!.active_projects,
          pipelineProjects: k!.pipeline_projects,
          outstandingProposals: k!.outstanding_proposals,
          pipelineCents: Number(k!.pipeline_cents),
          signedCents: Number(k!.signed_cents),
          drafts: k!.drafts,
          acceptedContributionCents: contribution,
        },
        actions: m.isOwner ? actions : actions.filter((a) => a.kind !== "owner_approval"),
      };
    });
  });

  r.get("/api/audit", async (c) => {
    const m = await member(c);
    if (!m.canSeeCosts) throw forbidden();
    return asUser(c, (tx) =>
      tx.query("SELECT id, entity, entity_id, action, reason, actor_user_id, created_at FROM audit_events ORDER BY id DESC LIMIT 200"),
    );
  });

  return r;
}
