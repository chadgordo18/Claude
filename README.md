# Otherwell Studio OS: Financial & Project Administration

This is the financial and project-administration module for Otherwell Studio's interior design work for wellness and mental-health clinics. It runs from the first estimate through to project close-out:

> estimate → proposal → accepted contract → time, expenses, furniture → invoices and payments → estimated-vs-actual → close-out

**Enter once. Calculate accurately. Approve intentionally. Reuse everywhere.**

This repository is a **sandbox implementation**. It mirrors the stack of the existing Otherwell CRM (Lovable project "Studio Wellness Outreach": React 19, Tailwind 4, Supabase/Postgres, zod) and touches none of the CRM's code or data. [docs/01-audit-and-architecture.md](docs/01-audit-and-architecture.md) has the integration plan.

There is **no client portal**. The studio sends PDFs itself and records the client's acceptance or decision in the app (name, email, note and the document hash).

## Use it on your Mac (no technical knowledge needed)

Download **"Otherwell Studio for Mac.zip"**, unzip it, drag the green **Otherwell Studio** app into Applications and then onto your Dock. It runs privately on that Mac only, with no domain, no hosting and nothing to install. The step-by-step guide covers storage, backups and restore: [docs/MAC-GUIDE.md](docs/MAC-GUIDE.md).

To build the zip yourself: `scripts/package-mac.sh` (writes to `release/`).

## Workspaces

| Workspace | Who | What you can do |
|---|---|---|
| **Overview** | Staff | Action list: approvals waiting, milestones ready to bill, overdue invoices, POs awaiting approval, budget warnings. Finance also sees billing metrics. |
| **Pricing & Estimates** | Staff | Rate card (immutable versions), service library with a transparent hours formula, 17 room templates, estimator, discounts and negotiation simulator, margins (finance only), owner approval bound to a content hash, proposal PDF, versioning and revisions. Optional AI review panel. |
| **Clients & Projects** | Staff | Clients, project intake (warns against patient data), and these project tabs: scope (contract lines), tasks, milestones (mark ready), change orders (draft, issue, record decision; PDF), completion checklist with final reconciliation. |
| **Time & Expenses** | Staff and contractors | Server-side timer (pause, resume, stop), manual entries, submit, and approve or reject with a reason. Expenses with receipt upload (PHI warning and confirmation) and finance approval. |
| **Furniture & Procurement** | Staff; costs to finance | Product library, project selections, client decision and owner purchase approval, furniture approval sheet PDF. Purchase orders: draft per vendor, freight allocation, owner approval, receive, backorder, return (creates a credit note). Custom fabrication pricing. Vendors. Supplier bills and contractor invoices. |
| **Invoices & Payments** | Finance | Generate from billables (milestones, approved time, retainers, reimbursable expenses, change orders), idempotently. Issue, void, invoice PDF. Record payments and deposits held on account, apply funds, receipts, credit notes and refunds. Receivables aging and monthly client statements. |
| **Team & Contractors** | Staff; compensation to finance | Capacity and workload. Dated cost basis per person. Classification is recorded by the owner only, never inferred. Contractor hours summary (not payroll). |
| **Financial Analytics** | Finance (actuals to managers without costs) | Dashboard, estimated-vs-actual by line and by room, service-template feedback, profitability and reconciliation PDFs, CSV exports (10 kinds), and a sales-tax summary by jurisdiction. |
| **Settings** | Owner and finance | Billing defaults, tax profiles, sales-tax rates by ZIP code (free state rate files imported each January and July, with reminders), automations (off until the owner enables each), and the service-agreement legal review record. |

The top bar has global search (results limited to what the person may see), quick-create and an alerts bell. Contractors see only Time & Expenses and pick from open projects without client names.

### Documents (server-rendered PDFs, `pdf-lib`, no network)

| Document | Audience | Notes |
|---|---|---|
| Proposal | client | multi-page; draft watermark |
| Internal profitability report | finance | confidential |
| Service agreement | client | watermarked until the owner records legal review |
| Invoice | client | one line per milestone, plus payments and balance |
| Payment receipt | client | |
| Monthly statement | client | |
| Change order | client | |
| Furniture approval sheet | client | client prices only |
| Purchase order | vendor | vendor cost only, never client price or markup |
| Fabrication proposal | client | never the shop quote |
| Project profitability | finance | |
| Final reconciliation | client | after completion |

Client-facing documents are built from whitelisted projections, and tests check them for cost, margin and compensation keys.

## Run it

```bash
npm install
npm run build          # type-check + build the web app
npm start              # http://localhost:8787. Sandbox mode, embedded Postgres in .data/
# or, for development with hot reload:
npm run dev            # API on :8787, Vite on :5173
```

The sandbox seeds a sample studio, client, project and a 7-room estimate. To see each role, use the **"Sandbox: viewing as"** switcher at the bottom left:

| User | Role | Sees |
|---|---|---|
| Studio Owner | owner | everything; owner approvals, classification, automations |
| Design Manager | design_manager | estimates, scope, time approvals, selections; no costs |
| Staff Designer | designer | estimates and projects without any cost, margin or invoice |
| Finance Admin | financial_admin | rates, costs, margins, tax, invoices, payments, exports |
| Contractor | contractor | own time and expenses only |
| Client | client | no access (documents are sent by the studio) |
| Other Studio Owner | owner of another org | none of Otherwell's data |

To reset the sandbox, stop the server and delete `.data/`.

### Production configuration

| Variable | Purpose |
|---|---|
| `OW_SANDBOX=0` | Disables demo users; requires real sign-in |
| `SUPABASE_JWT_SECRET` | Verifies Supabase access tokens (HS256). The server refuses to start without it when not in sandbox mode. |
| `DATABASE_URL` | Postgres connection (e.g. the Supabase pooler). Migrations in `db/migrations/` are plain SQL. |
| `FILE_STORAGE_DIR` | Where receipts and attachments are stored (default `.data/files`) |
| `ANTHROPIC_API_KEY` | **Optional, paid.** Enables the AI review button, which also needs the owner to switch it on. Without it, the built-in checks still work. Server-side only. |
| `AI_REVIEW_MODEL` | Optional model override for AI review |
| `PORT` | Default 8787 |
| `OW_MODE=local` | Private single-owner mode used by the Mac app: no sign-in, listens on this computer only, no sample data |
| `OW_DATA_DIR` | Where the embedded database and files live (default `.data/`) |

`db/local/0000_supabase_shim.sql` only emulates Supabase's `auth` schema locally. **Never apply it to Supabase.**

## Tests

```bash
npm test                                                         # 139 tests: engine, DB, billing, procurement, PDFs, analytics
DB_TEST_URL=postgres://…/empty_db npx vitest run tests/db.test.ts       # DB suite on a real Postgres
TEST_DATABASE_URL=postgres://…/empty_db npx vitest run tests/concurrency.test.ts
```

PDF tests read the generated documents back with `pdftotext` (poppler-utils).

## Layout

```
src/domain/   pure engines (integer cents): estimate, billing, tax, fabrication, freight, aging
src/seed/     provisional rate card, services, room templates, milestones
db/           SQL migrations (RLS, guards, audit, numbering)
server/       HTTP API, workflows (work, invoicing, procurement, insights, intelligence), PDFs, sandbox seed
web/          React staff app
tests/        acceptance and unit tests
docs/         architecture, formulas, security, acceptance tests, review flags
```

## Documentation

1. [Audit, architecture and database relationships](docs/01-audit-and-architecture.md)
2. [Financial formulas and billing rules](docs/02-pricing-formulas.md)
3. [Security risks and controls](docs/03-security.md)
4. [Acceptance tests and status](docs/04-acceptance-tests.md)
5. [Items needing legal, accounting, tax or paid-service review](docs/05-review-flags.md)
6. [Handoff notes for a new session](docs/HANDOFF.md)
7. [Using it on your Mac](docs/MAC-GUIDE.md)
