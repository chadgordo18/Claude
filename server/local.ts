/**
 * Private local mode: the app runs on one Mac for the studio owner.
 * No sign-in (only this computer can reach it), no sample data, and the studio is created on first start.
 */
import { bootstrapOrganization } from "./catalog";
import type { Db } from "./db";

export const LOCAL_OWNER = { id: "00000000-0000-4000-8000-0000000000aa", name: "Studio Owner", email: "owner@local.invalid" };

/** Creates the studio and the owner's team profile once. Returns true when it created them. */
export async function setupLocalStudio(db: Db, studioName = "Otherwell Studio"): Promise<boolean> {
  return db.system(async (tx) => {
    const [existing] = await tx.query("SELECT 1 FROM organizations LIMIT 1");
    if (existing) return false;
    await tx.query("INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING", [LOCAL_OWNER.id, LOCAL_OWNER.email]);
    const orgId = await bootstrapOrganization(tx, { name: studioName, ownerUserId: LOCAL_OWNER.id, ownerName: LOCAL_OWNER.name });
    // The owner needs a team profile to log time. The cost basis is a placeholder the owner should review
    // in Team & Contractors; it affects internal margins only, never client prices.
    const [tm] = await tx.query(
      `INSERT INTO team_members (org_id, user_id, name, kind, role_code, agreement_status) VALUES ($1, $2, $3, 'owner', 'principal', 'not_applicable') RETURNING id`,
      [orgId, LOCAL_OWNER.id, LOCAL_OWNER.name],
    );
    await tx.query(
      "INSERT INTO team_member_compensation (org_id, team_member_id, cost_basis, client_rate_cents, effective_from) VALUES ($1, $2, $3, NULL, '2026-01-01')",
      [orgId, tm!.id, JSON.stringify({ kind: "owner_imputed", imputedHourlyCents: 9500 })],
    );
    return true;
  });
}

/** Only requests addressed to this computer are served (blocks DNS-rebinding from web pages). */
export function isLocalHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return host === `localhost:${port}` || host === `127.0.0.1:${port}` || host === `[::1]:${port}`;
}
