import crypto from "node:crypto";
import { projectSelections, roomFromTemplate, repeatRoom, selectionsForRoom } from "../src/domain/builders";
import type { DraftInputs } from "../src/domain/schemas";
import { DEFAULT_ROOM_TEMPLATES } from "../src/seed/catalog";
import { bootstrapOrganization, loadServices } from "./catalog";
import type { Db } from "./db";
import { createEstimate, defaultDraft, saveDraft } from "./estimates";

/**
 * SANDBOX ONLY. Fixed demo identities so every role can be exercised without a login provider.
 * Production uses Supabase Auth; these ids never exist there.
 */
export const SANDBOX_USERS = {
  owner: { id: "00000000-0000-4000-8000-000000000001", name: "Studio Owner", email: "owner@sandbox.invalid", role: "owner" },
  manager: { id: "00000000-0000-4000-8000-000000000002", name: "Design Manager", email: "manager@sandbox.invalid", role: "design_manager" },
  designer: { id: "00000000-0000-4000-8000-000000000003", name: "Staff Designer", email: "designer@sandbox.invalid", role: "designer" },
  finance: { id: "00000000-0000-4000-8000-000000000004", name: "Finance Admin", email: "finance@sandbox.invalid", role: "financial_admin" },
  client: { id: "00000000-0000-4000-8000-000000000005", name: "Client User", email: "client@sandbox.invalid", role: "client" },
  contractor: { id: "00000000-0000-4000-8000-000000000006", name: "Contract Drafter", email: "contractor@sandbox.invalid", role: "contractor" },
  outsider: { id: "00000000-0000-4000-8000-000000000009", name: "Other Studio Owner", email: "other@sandbox.invalid", role: "owner" },
} as const;

export async function seedSandbox(db: Db, opts: { sampleProject?: boolean } = {}) {
  const already = await db.system((tx) => tx.query("SELECT 1 FROM organizations LIMIT 1"));
  if (already.length) return null;

  const ids = await db.system(async (tx) => {
    for (const u of Object.values(SANDBOX_USERS)) {
      await tx.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING", [u.id, u.email]);
    }
    const orgId = await bootstrapOrganization(tx, { name: "Otherwell Studio", ownerUserId: SANDBOX_USERS.owner.id, ownerName: SANDBOX_USERS.owner.name });
    for (const u of [SANDBOX_USERS.manager, SANDBOX_USERS.designer, SANDBOX_USERS.finance, SANDBOX_USERS.contractor]) {
      await tx.query("INSERT INTO organization_memberships (org_id, user_id, role, display_name) VALUES ($1, $2, $3, $4)", [orgId, u.id, u.role, u.name]);
    }
    // Sample team profiles. Worker classification here is illustrative sample data entered by a person —
    // the system never classifies anyone; the owner records it after legal/accounting review.
    const team: [string, string, string, string, object, number | null][] = [
      [SANDBOX_USERS.owner.id, SANDBOX_USERS.owner.name, "owner", "principal", { kind: "owner_imputed", imputedHourlyCents: 9500 }, null],
      [SANDBOX_USERS.manager.id, SANDBOX_USERS.manager.name, "employee", "pm", { kind: "employee", baseHourlyCents: 4800, burdenPpm: 220000 }, null],
      [SANDBOX_USERS.designer.id, SANDBOX_USERS.designer.name, "employee", "designer", { kind: "employee", baseHourlyCents: 4000, burdenPpm: 220000 }, null],
      [SANDBOX_USERS.finance.id, SANDBOX_USERS.finance.name, "employee", "procurement", { kind: "employee", baseHourlyCents: 3800, burdenPpm: 220000 }, null],
      [SANDBOX_USERS.contractor.id, SANDBOX_USERS.contractor.name, "independent_business", "technical", { kind: "contractor", contractorHourlyCents: 6500 }, null],
    ];
    for (const [userId, name, kind, roleCode, basis, rate] of team) {
      const [tm] = await tx.query(
        `INSERT INTO team_members (org_id, user_id, name, kind, role_code, agreement_status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [orgId, userId, name, kind, roleCode, kind === "independent_business" ? "pending_review" : "not_applicable"],
      );
      await tx.query("INSERT INTO team_member_compensation (org_id, team_member_id, cost_basis, client_rate_cents, effective_from) VALUES ($1, $2, $3, $4, '2026-01-01')", [orgId, tm!.id, JSON.stringify(basis), rate]);
    }
    const otherOrgId = await bootstrapOrganization(tx, { name: "Another Studio (isolation test)", ownerUserId: SANDBOX_USERS.outsider.id, ownerName: SANDBOX_USERS.outsider.name });
    const [otherClient] = await tx.query("INSERT INTO clients (org_id, name) VALUES ($1, 'Other studio client') RETURNING id", [otherOrgId]);
    await tx.query("INSERT INTO projects (org_id, client_id, name) VALUES ($1, $2, 'Other studio private project')", [otherOrgId, otherClient!.id]);
    await tx.query(
      `INSERT INTO tax_profiles (org_id, name, jurisdiction, rate_ppm, taxable_classes, source) VALUES
       ($1, 'Example — verify before use', 'Enter city/county, CA', 0, '{merchandise,fabrication}', 'Not verified. Look up the district rate for the delivery address.')`,
      [orgId],
    );

    const [client] = await tx.query(
      `INSERT INTO clients (org_id, name, business_name, industry, facility_type, notes)
       VALUES ($1, 'Stillwater Wellness', 'Stillwater Ketamine & Wellness, PC', 'Mental health', 'Ketamine and IV clinic', 'Sample client for the sandbox.') RETURNING id`,
      [orgId],
    );
    await tx.query(
      "INSERT INTO client_contacts (org_id, client_id, name, title, email, is_primary) VALUES ($1, $2, 'Dana Rivera', 'Practice Director', 'dana@example.invalid', true)",
      [orgId, client!.id],
    );
    await tx.query(
      "INSERT INTO organization_memberships (org_id, user_id, role, display_name, client_id) VALUES ($1, $2, 'client', $3, $4)",
      [orgId, SANDBOX_USERS.client.id, SANDBOX_USERS.client.name, client!.id],
    );
    const intake = {
      existingVsNew: "renovation",
      squareFootage: 2400,
      roomCount: 8,
      budgetCents: 9_500_000,
      targetOpening: "2027-06-01",
      desiredCompletion: "2027-04-15",
      operationalChallenges: "Waiting room feels clinical; treatment rooms lack privacy between sessions.",
      experienceObjectives: "Calm arrival, private and grounding treatment experience, efficient staff flow.",
      designPreferences: "Warm natural materials, soft indirect light, biophilic accents.",
      furnitureRequirements: "Recliners for treatment rooms, lounge seating for reception.",
      specialistDependencies: "Architect of record engaged by the client for permits.",
      implementationSupport: "Full procurement and installation oversight.",
      discoveryNotes: "",
    };
    const [project] = await tx.query(
      `INSERT INTO projects (org_id, client_id, name, location, facility_type, construction_type, complexity, budget_cents, target_opening, intake, created_by)
       VALUES ($1, $2, 'Stillwater flagship clinic', 'Pasadena, CA', 'Ketamine and IV clinic', 'renovation', 'elevated', 9500000, '2027-06-01', $3, $4) RETURNING id`,
      [orgId, client!.id, JSON.stringify(intake), SANDBOX_USERS.owner.id],
    );
    return { orgId, projectId: project!.id as string };
  });

  if (opts.sampleProject === false) return ids;

  const services = await db.system((tx) => loadServices(tx, ids.orgId));
  const est = await createEstimate(db, SANDBOX_USERS.owner.id, { projectId: ids.projectId, title: "Stillwater flagship — interior design proposal" });
  const tpl = (k: string) => DEFAULT_ROOM_TEMPLATES.find((t) => t.key === k)!;
  const uuid = () => crypto.randomUUID();
  const draft: DraftInputs = { ...defaultDraft(), projectComplexity: "elevated" };
  let n = 1;
  const add = (key: string, sqft?: number) => {
    const room = roomFromTemplate(tpl(key), n++, uuid);
    if (sqft) room.sqft = sqft;
    draft.rooms.push(room);
    draft.selections.push(...selectionsForRoom(room, tpl(key), services, uuid));
    return room;
  };
  add("reception", 650);
  const k1 = add("ketamine");
  k1.name = "Ketamine treatment room 1";
  for (let i = 0; i < 2; i++) {
    const rep = repeatRoom(k1, draft.selections, n++, uuid, draft.rooms);
    draft.rooms.push(rep.room);
    draft.selections.push(...rep.selections);
  }
  add("consult");
  add("iv", 480);
  add("restroom");
  draft.selections.push(...projectSelections(services, "enhanced", uuid));
  draft.customLines.push(
    { id: uuid(), kind: "merchandise", label: "Treatment recliners (allowance per unit)", description: "Commercial-grade reclining chairs, final selection pending client approval.", roomId: k1.id, quantity: 3, unitCostCents: 285_000, markupPpm: 250_000, purchasingModel: "studio_resale", taxClass: "merchandise", tier: "essential", optional: false },
    { id: uuid(), kind: "merchandise", label: "Reception lounge seating", description: "Client to purchase directly from the selected vendor.", roomId: draft.rooms[0]!.id, quantity: 6, unitCostCents: 120_000, unitPriceCents: 120_000, purchasingModel: "client_direct", taxClass: "merchandise", tier: "essential", optional: false },
    { id: uuid(), kind: "reimbursable", label: "Travel and site-visit mileage", description: "Billed at cost with receipts.", roomId: null, quantity: 1, unitCostCents: 60_000, taxClass: "reimbursable", tier: "essential", optional: false },
  );
  draft.discounts.push({ id: uuid(), reason: "founding", scope: "project", targetId: null, kind: "percent", valuePpm: 100_000, note: "Founding client program", appliesToGoods: false });
  draft.proposal.objectives =
    "Create a calm, private and dignified environment for ketamine and IV therapy that supports patients before, during and after treatment, while making daily operations easier for staff.";
  await saveDraft(db, SANDBOX_USERS.owner.id, est.versionId, draft);
  return { ...ids, estimateId: est.estimateId, versionId: est.versionId };
}
