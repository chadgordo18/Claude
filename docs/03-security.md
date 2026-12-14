# 3. Security risks and controls

| # | Risk | Control | Verified by |
|---|---|---|---|
| 1 | A client or another studio reads internal data by changing an id in a URL | RLS on every table via `ow_*` security-definer helpers. The API runs user reads as role `authenticated`. Client-role members have **no** table access. | `db.test.ts`: other org sees nothing; URL tampering → 404/403; client role sees no rows |
| 2 | Designers see costs, compensation or margins | Costs live in separate tables readable only by owner/finance (RLS). Computed results are stripped of every cost key for other roles. Internal PDF → 403. | `db.test.ts` "designers cannot read internal costs…", "…every cost and margin field removed"; browser check as designer |
| 3 | A designer erases or forges costs by saving a cost-stripped draft | On save the server restores stored costs by line id and ignores any cost sent by a non-finance user | `db.test.ts` "a designer saving a cost-stripped draft…" |
| 4 | Client documents leak cost data | Client output is a **whitelist** projection (`toClientEstimate`). `FORBIDDEN_CLIENT_KEYS` is asserted on estimates, the portal JSON and PDF text. | `estimate.test.ts`, `db.test.ts` portal test, `pdf.test.ts` |
| 5 | Tampering with prices in the browser | The server recomputes every total from inputs, validates with zod (bounded integers, enum values, UUID room ids) and never trusts client totals | `saveDraft`/`submitVersion` always call `computeDraft` |
| 6 | Accepted terms silently change | Snapshot + SHA-256. DB triggers freeze non-draft versions, snapshots, approvals and contract lines. The rate card version is locked on acceptance. | Acceptance test 15 (engine and DB) |
| 7 | Owner approval reused after edits | The approval stores SHA-256(inputs + totals). Issuing recomputes it; any edit clears the approval. | `db.test.ts` "owner approval is bound to the exact content…" |
| 8 | Portal token theft or guessing | 256-bit random token; only its hash is stored; expiry; revoked on withdraw or supersede. Format-checked before lookup. One security-definer function returns client JSON only. | `db.test.ts` portal test |
| 9 | Duplicate invoicing / double payment | Unique active `invoice_time_entries`; idempotency key; allocation guard trigger | Acceptance tests 6 and 12 (DB) |
| 10 | Duplicate document numbers under load | Row-locked upsert sequence per org, kind and year | Acceptance test 19 (real Postgres) |
| 11 | Secrets in the browser | No service-role key in the web app. The server verifies Supabase JWTs (HS256, expiry, `authenticated` role, timing-safe compare) and refuses to start in production without the secret. | `server/main.ts`, `server/http.ts` |
| 12 | Sandbox auth reaching production | Demo `x-ow-user` header is accepted **only** when `OW_SANDBOX` ≠ `0` | `server/main.ts` |
| 13 | Patient health information collected | The intake has no patient fields. A visible warning sits on intake and in the portal. Exclusions text states that no patient-identifiable information is collected. | UI and `intakeSchema` |
| 14 | Payment card data | Never stored. Payments are recorded by reference only (Phase 2 via a PCI-compliant provider). | Schema has no card columns |
| 15 | AI or automation acting on its own | `ai_recommendations` are suggestions with an accept/reject trail. `automation_runs` are idempotent. Nothing is sent externally without enabled, authorized rules (Phase 5). | Schema; no automation code in Phase 1 |
| 16 | Response hardening | `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, 2 MB body limit, JSON-only writes (blocks simple cross-site form posts) | `server/http.ts`, `server/main.ts` |
| 17 | Audit gaps | Append-only `audit_events` (update/delete blocked) on rates, services, version status, tax, compensation and rate-card switches | `db.test.ts` audit test |

## Residual risks and next steps

- **Rate limiting** on the portal and API is not implemented. Use the hosting platform (e.g. Supabase or edge rate limits) before going public.
- **Content Security Policy** headers should be set at the host.
- **Portal e-acceptance** is a basic electronic record, not a certified e-signature (see review flags).
- **Backups and retention** of financial records follow the Supabase plan. Confirm the retention period with your accountant.
- The **JWT verification** supports the legacy HS256 shared secret. If the Supabase project uses asymmetric JWT signing keys, switch to JWKS verification.
