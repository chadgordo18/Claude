# Otherwell Studio OS — Financial & Project Administration (Phase 1)

Pricing, estimating, proposals and estimate versioning for Otherwell Studio's interior design work
for wellness and mental-health clinics.

**Enter once. Calculate accurately. Approve intentionally. Reuse everywhere.**

This repository is a **sandbox implementation**. It mirrors the stack of the existing Otherwell CRM
(Lovable project "Studio Wellness Outreach": React 19, Tailwind 4, Supabase/Postgres, zod) and
touches none of its code or data. See [docs/01-audit-and-architecture.md](docs/01-audit-and-architecture.md)
for the integration plan.

## What works today (Phase 1)

| Area | What you can do |
|---|---|
| Rate card | Seven roles, client rates and cost bases (employee + burden, contractor, owner-imputed, assumption). Every change publishes a new immutable version with a required reason. |
| Service library | ~37 services with a transparent hours formula: baseline, area, room, deliverable, complexity, revisions, coordination, reuse, min/max. Includes a live preview. Create, edit, duplicate, archive. |
| Clients & projects | Client records with an optional CRM lead link. Project intake with a no-patient-data warning. |
| Estimator | 17 room templates. Add N rooms at once (originals plus repeats). Duplicate as repeat. Project-wide versus room services. Hour overrides need a reason. 8 service billing methods, plus furniture, fabrication, procurement, reimbursables, allowances and custom fees. Three furniture purchasing models. Autosave, undo/redo. |
| Discounts | Founding/returning/portfolio/multi-location/promotional are mutually exclusive. Scope reduction and manual discounts need notes; manual needs owner approval. Goods are excluded by default. The negotiation simulator is exact and server-computed. |
| Margins | Services and goods are kept separate; blended is labelled. Also: break-even, minimum sustainable price, target price, discount headroom, effective hourly, fee per sq ft. Owner and finance only. |
| Approval | Below the restricted threshold (25%), or any manual adjustment, requires owner approval. The approval is bound to a SHA-256 of the exact content; any edit clears it. |
| Proposals | Server-side branded PDF (multi-page, repeated headers, page X of Y, draft watermark). A confidential internal profitability report for finance. |
| Versioning | Issuing freezes an immutable snapshot and creates a hashed, expiring client link. Revisions copy inputs. The rate card is locked on acceptance; "Apply current rates" is explicit and audited. |
| Client portal | Client-safe projection only. Accept or decline with name, email, confirmation, IP, user agent and document hash. Acceptance creates contract lines and activates the project. |
| Audit | Append-only audit events for rates, services, status changes and rate-card switches. |

Phases 2–5 (time, invoices, payments, change orders, procurement, analytics, AI) already have
database tables and guards. Their screens are shown as "Phase N" in the navigation rather than as
non-functional buttons.

## Run it

```bash
npm install
npm run build          # type-check + build the web app
npm start              # http://localhost:8787 — sandbox mode, embedded Postgres in .data/
# or, for development with hot reload:
npm run dev            # API on :8787, Vite on :5173
```

The sandbox seeds a sample studio, client, project and a 7-room estimate. Use the **"Sandbox:
viewing as"** switcher (bottom left) to see each role:

| User | Role | Sees |
|---|---|---|
| Studio Owner | owner | everything, owner approvals |
| Design Manager | design_manager | estimates, service library, records acceptances; no costs |
| Staff Designer | designer | estimates without any cost/margin field |
| Finance Admin | financial_admin | rates, costs, margins, tax |
| Client | client | no staff access (uses the portal link) |
| Other Studio Owner | owner of another org | none of Otherwell's data |

To reset the sandbox, stop the server and delete `.data/`.

### Production configuration

| Variable | Purpose |
|---|---|
| `OW_SANDBOX=0` | Disables demo users; requires real sign-in |
| `SUPABASE_JWT_SECRET` | Verifies Supabase access tokens (HS256). The server refuses to start without it when not in sandbox mode. |
| `DATABASE_URL` | Postgres connection (e.g. the Supabase pooler). Migrations in `db/migrations/` are plain SQL. |
| `PORT` | Default 8787 |

`db/local/0000_supabase_shim.sql` only emulates Supabase's `auth` schema locally. **Never apply it to Supabase.**

## Tests

```bash
npm test                                                         # 60 tests: engine, DB (embedded Postgres), PDF
DB_TEST_URL=postgres://…/empty_db npx vitest run tests/db.test.ts       # same DB suite on a real Postgres
TEST_DATABASE_URL=postgres://…/empty_db npx vitest run tests/concurrency.test.ts
```

The PDF test uses `pdftotext` (poppler-utils) to read the generated document back.

## Layout

```
src/domain/   pure pricing engine (integer cents, shared by server and browser)
src/seed/     provisional rate card, services, room templates, milestones
db/           SQL migrations (RLS, guards, audit, numbering)
server/       HTTP API, estimate lifecycle, PDF rendering, sandbox seed
web/          React app (staff workspace + client portal)
tests/        acceptance and unit tests
docs/         architecture, formulas, security, acceptance tests, review flags
```

## Documentation

1. [Audit, architecture and database relationships](docs/01-audit-and-architecture.md)
2. [Financial formulas and billing rules](docs/02-pricing-formulas.md)
3. [Security risks and controls](docs/03-security.md)
4. [Acceptance tests and status](docs/04-acceptance-tests.md)
5. [Items needing legal, accounting, tax or paid-service review](docs/05-review-flags.md)
