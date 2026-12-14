# 3. Security risks and controls

| # | Risk | Control | Verified by |
|---|---|---|---|
| 1 | A client or another studio reads internal data by changing an id in a URL | RLS on every table via `ow_*` security-definer helpers. The API runs user reads as role `authenticated`. Client-role members have **no** table access. | `db.test.ts`: other org sees nothing; URL tampering → 404/403; client role sees no rows |
| 2 | Designers see costs, compensation or margins | Costs live in separate tables readable only by owner/finance (RLS). Computed results are stripped of every cost key for other roles. Internal PDF → 403. | `db.test.ts` "designers cannot read internal costs…", "…every cost and margin field removed"; browser check as designer |
| 3 | A designer erases or forges costs by saving a cost-stripped draft | On save the server restores stored costs by line id and ignores any cost sent by a non-finance user | `db.test.ts` "a designer saving a cost-stripped draft…" |
| 4 | Client or vendor documents leak cost data | Client output is a **whitelist** projection (`toClientEstimate`). `FORBIDDEN_CLIENT_KEYS` is asserted on estimates and on the text of every client PDF. Vendor POs omit client prices and markup. Fabrication proposals omit the shop quote. | `estimate.test.ts`, `pdf.test.ts`, `documents.test.ts` |
| 5 | Tampering with prices in the browser | The server recomputes every total from inputs, validates with zod (bounded integers, enum values, UUID room ids) and never trusts client totals | `saveDraft`/`submitVersion` always call `computeDraft` |
| 6 | Accepted terms silently change | Snapshot + SHA-256. DB triggers freeze non-draft versions, snapshots, approvals and contract lines. The rate card version is locked on acceptance. | Acceptance test 15 (engine and DB) |
| 7 | Owner approval reused after edits | The approval stores SHA-256(inputs + totals). Issuing recomputes it; any edit clears the approval. | `db.test.ts` "owner approval is bound to the exact content…" |
| 8 | Anonymous access | The client portal was removed (migration 0003). The portal function is dropped, every table is revoked from `anon`, and acceptances are recorded by staff. | `db.test.ts` "there is no anonymous access path…" |
| 9 | Duplicate invoicing / double payment | Unique active `invoice_time_entries`; idempotency key; allocation guard trigger | Acceptance tests 6 and 12 (DB) |
| 10 | Duplicate document numbers under load | Row-locked upsert sequence per org, kind and year | Acceptance test 19 (real Postgres) |
| 11 | Secrets in the browser | No service-role key in the web app. The server verifies Supabase JWTs (HS256, expiry, `authenticated` role, timing-safe compare) and refuses to start in production without the secret. | `server/main.ts`, `server/http.ts` |
| 12 | Sandbox auth reaching production | Demo `x-ow-user` header is accepted **only** when `OW_SANDBOX` ≠ `0` | `server/main.ts` |
| 13 | Patient health information collected | The intake has no patient fields. Visible warnings sit on intake and on every upload. Uploading needs a "no patient information" confirmation, which the server also checks. Exclusions text states that no patient-identifiable information is collected. | UI and `intakeSchema` |
| 14 | Payment card data | Never stored. Payments are recorded by method and reference only. A reference that looks like a card number is refused. Online card payment would go through a hosted, PCI-compliant provider (not built). | Schema has no card columns; `billing.test.ts` "refuses card numbers…" |
| 15 | AI or automation acting on its own | AI review recommendations are advisory: accepting one records a decision and never edits the estimate, prices or invoices. The paid API is called only when a server-side key is set **and** the owner enabled it; the built-in checks need no AI. Automations are off by default, owner-only, idempotent and internal only: they prepare draft invoices and alerts but never issue, send, purchase or pay. | `insights.test.ts` AI review and automations tests |
| 16 | Response hardening | `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, 2 MB body limit, JSON-only writes (blocks simple cross-site form posts) | `server/http.ts`, `server/main.ts` |
| 17 | Audit gaps | Append-only `audit_events` (update/delete blocked) on rates, services, version status, tax, compensation and rate-card switches | `db.test.ts` audit test |
| 18 | Contractors see client or financial data | Contractors get their own time and expenses only. Their project picker returns id and name, without the client. | `insights.test.ts` "lets contractors pick a project…", `billing.test.ts` |
| 19 | Search or alerts leak data | Search results and notifications are filtered per role: designers get no invoices or financial alerts. | `insights.test.ts` "searches only what each person may see" |
| 20 | CSV formula injection | Exports neutralise leading `= + - @` and are finance-only. | `insights.test.ts` exports test |

## Residual risks and next steps

- **Rate limiting** on the API is not implemented. Use the hosting platform (e.g. Supabase or edge rate limits) before going public.
- **Content Security Policy** headers should be set at the host.
- **Recorded acceptance** is a staff record of the client's signed PDF or email, not a certified e-signature (see review flags).
- **Uploaded files** are stored on local disk (`FILE_STORAGE_DIR`) with no virus scanning. In production, use private object storage (e.g. Supabase Storage) and scanning.
- **Backups and retention** of financial records follow the Supabase plan. Confirm the retention period with your accountant.
- The **JWT verification** supports the legacy HS256 shared secret. If the Supabase project uses asymmetric JWT signing keys, switch to JWKS verification.
