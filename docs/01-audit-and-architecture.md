# 1. Audit, architecture and database relationships

## 1.1 Audit of what existed

| Finding | Consequence |
|---|---|
| This GitHub repository was empty (no commits). | There was no financial code to preserve here, so the module is built from scratch. |
| Otherwell's live CRM is the Lovable project **"Studio Wellness Outreach"**. Stack: TanStack Start, React 19, Tailwind 4, Supabase, Drizzle-style SQL migrations, zod, vitest. Tables: `leads`, `activity`, `settings`, `templates`, `coverage`, `signals`. | Same stack and conventions here, so the module can be merged into the CRM later without a rewrite. |
| CRM access is owner-only: `has_role(auth.uid(), 'admin')`, and `claim_workspace_owner()` restricted to the studio Google account. The CRM's AGENTS.md forbids rewriting pushed history. | The CRM was **read only**: no prompts sent to Lovable, no migrations run, no data touched. |
| No pricing, estimate, invoice or time tables exist in the CRM. | No name collisions. All new tables use distinct names. |

**Reusable from the CRM:**
- Supabase Auth and the `auth.users` identity.
- The brand palette (ivory `#F7F3EA`, deep forest, muted sage).
- Leads, which become clients via `clients.source_lead_id`.
- The zod/vitest conventions.

**Existing functionality that could be affected by a merge:**
- The CRM's `has_role` function. This module uses its own `ow_*` helpers to avoid collisions.
- The `admin` role. A bridge migration should map the CRM admin to an `owner` membership; see 1.4.

## 1.2 Architecture

```
Browser (React 19 + Tailwind 4)
  │  live UI; uses the same pricing engine for previews (src/domain)
  ▼
API server (Node, server/*.ts) ── validates every input with zod, enforces roles,
  │                               recomputes every price server-side (client totals are never trusted)
  ▼
Postgres (Supabase in production, embedded PGlite in the sandbox)
  RLS on every table · security-definer helpers · immutability triggers · append-only audit
```

- **One pricing engine** (`src/domain/estimate.ts`) is pure and deterministic, and works in integer cents. The server is authoritative: the browser only displays server results, except in the service-preview panel.
- **Three database access modes** (`server/db.ts`):
  - `asUser(uid)` runs as role `authenticated` with the user's JWT claim, so RLS decides.
  - `system()` is used for pricing computations that need costs, always after an explicit `requireStaff` check, and output is cost-stripped for non-finance roles.
  - `asAnon()` exists only for tests: migration 0003 removed the client portal, its token links and the portal function, and revoked every table from `anon`. Client acceptances are recorded by staff.
- **PDFs** are rendered server-side with `pdf-lib`: standard fonts, no network, no paid service.

## 1.3 Database relationships

```
organizations ─┬─ memberships (user ↔ org, role; client role pinned to one client)
               ├─ pricing_settings (1:1)
               ├─ rate_cards ── rate_card_versions (immutable once published; `locked` after acceptance)
               │                    ├─ rate_card_roles        (client rates — staff readable)
               │                    └─ rate_card_role_costs   (cost basis — owner/finance only)
               ├─ service_templates, service_packages, room_templates
               ├─ tax_profiles, vendors, team_members ── team_member_compensation (finance only)
               ├─ clients ─┬─ client_contacts
               │           └─ projects ─┬─ rooms (materialized on acceptance; repeat_of_room_id)
               │                        ├─ estimates ── estimate_versions ─┬─ estimate_version_internals (finance)
               │                        │                                   ├─ estimate_line_items
               │                        │                                   │      └─ estimate_line_costs (finance)
               │                        │                                   ├─ document_snapshots (immutable, sha256)
               │                        │                                   ├─ approval_records (immutable)
               │                        │                                   └─ client_access_links (token hash, expiry, revoke)
               │                        ├─ contract_lines (created at acceptance; immutable; deactivated if superseded)
               │                        ├─ change_orders, tasks, time_entries, expenses
               │                        ├─ furniture_products, product_specifications,
               │                        │  fabrication_estimates, purchase_orders(+items), supplier_bills
               │                        └─ invoices ─┬─ invoice_lines (must trace to a contract line, change order or expense)
               │                                     ├─ invoice_time_entries (a time entry can be invoiced once)
               │                                     └─ payment_allocations ── payments, credit_notes
               ├─ document_sequences (EST/INV/PO/CO numbers per kind and year)
               ├─ audit_events (append-only)
               └─ attachments, notifications, ai_recommendations, automation_runs
```

**Key rules enforced in the database, not just the UI:**
- Only one draft and one accepted version per estimate.
- Non-draft versions are frozen except for valid status transitions.
- Snapshots, approvals, payments and credit notes cannot be edited.
- An invoice is immutable once issued, except for its paid status.
- Allocations can never exceed the invoice balance or the payment's funds.
- One running timer per person.
- A purchase order cannot leave draft without an owner approval.
- An invoice idempotency key creates exactly one invoice.
- Document numbers come from a row-locked upsert, so they are gap-free under concurrency.

## 1.4 Integration plan with the CRM (not executed)

1. Apply `db/migrations/0001`–`0003` to the CRM's Supabase project in a **branch/preview database first**. They create only new `ow_*`-prefixed functions and new tables.
2. Add a bridge migration: create the Otherwell organization, and give the CRM's `admin` user an `owner` membership.
3. Optionally backfill `clients` from `leads` with `source_lead_id`.
4. Mount the web pages as routes in the CRM app, or deploy this app separately on the same Supabase auth. Set `OW_SANDBOX=0`, `SUPABASE_JWT_SECRET` and `DATABASE_URL`.
5. Run the full test suite against the preview database (`DB_TEST_URL`) before promoting.
