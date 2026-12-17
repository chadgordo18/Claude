# Handoff: continuing this project in a new Claude session

Paste this file's contents (or point Claude at it) when starting a new session on this repository.

## Where things are
- Repository: this repo. Branch with all the work: `claude/focused-shannon-mqbvo2`.
- Scope: the OTHERWELL STUDIO OS V2.0 specification, **without a client portal**. Phases 1, 2, 3 and 5 are built: pricing, estimates, proposals, time, expenses, invoices, payments, change orders, procurement, fabrication, team, analytics, exports, notifications, search, automations, AI review and all PDFs.
- Read first: `README.md`, then `docs/01`–`05`. `docs/04-acceptance-tests.md` lists every scenario with its test. `docs/05-review-flags.md` lists what needs a lawyer, an accountant or a paid service.

## How to work on it
- `npm install`, then `npm test` (139 tests), `npm run build`, and `npm start` (sandbox on :8787; reset by deleting `.data/`).
- The sandbox role switcher is at the bottom left. API calls take an `x-ow-user` header in sandbox mode only.
- Money is integer cents, percentages are ppm and hours are centi-hours. Pure rules are in `src/domain/` and workflows are in `server/*.ts`.
- Server pattern: `db.system(tx => …)` after an explicit role check (`requireMember`, `requireStaffM`, `requireFinance`, `requireOwner`, `requireManager`).

## Rules that must not be broken (from the spec)
- Never expose costs, compensation, margins or vendor terms in client documents or to designers.
- No patient health information. Every upload has a warning and needs a confirmation.
- Never store card numbers.
- AI is advisory only. Nothing is sent, issued, purchased or paid automatically.
- Never infer worker classification, and do not build payroll.
- Never change the rate card or templates automatically.
- The live Lovable CRM ("Studio Wellness Outreach") is read-only. Do not modify it.

## How the owner uses it today
The owner uses it as a **private Mac app**. `scripts/package-mac.sh` builds `release/Otherwell Studio for Mac.zip`: a bundled server, Node runtimes for Apple silicon and Intel, and an Otherwell Studio.app for the Dock (launcher script, icon, in-app Quit button) plus a restore script. It runs in `OW_MODE=local` (one owner, 127.0.0.1 only, Host-header check). Data lives in `~/Library/Application Support/Otherwell Studio`. Each launch backs up to `~/Documents/Otherwell Studio Backups`, keeping the newest 30. User guide: `docs/MAC-GUIDE.md`.

Sales tax by ZIP code (migration 0004, `server/salestax.ts`, `src/domain/zipRates.ts`, `web/src/pages/SalesTax.tsx`): projects carry `site_zip`. The owner imports one CSV per state (Avalara free-table columns; headers are matched loosely) each January and July. `taxRateStatus` flags due states, project ZIPs with no rate, and ZIP tax profiles behind the table. Applying a rate creates or updates the profile "ZIP 12345 · City, ST", which is audited. It never touches issued snapshots.

## Open items
- Online version (only if the owner asks): Supabase sign-in, owner invitations, files in Postgres, and a free Render address. Nothing has been built for this yet.
- Run the DB suites against real Postgres (`DB_TEST_URL`, `TEST_DATABASE_URL`).
- API rate limiting and CSP at the host.
- Production file storage and scanning.
- The CRM integration steps in `docs/01` §1.4. These have not been executed.
- Legal and accounting reviews in `docs/05`.
