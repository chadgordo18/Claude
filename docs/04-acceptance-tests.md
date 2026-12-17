# 4. Acceptance tests (spec section 31)

Status key: ✅ means automated and passing. Every scenario is now ✅.

Run with `npm test`: 139 tests in 11 files (138 pass, and 1 is skipped unless `TEST_DATABASE_URL` is set). Earlier, the DB suite also passed on real PostgreSQL 16 via `DB_TEST_URL`; it has not been re-run against real Postgres since the billing, procurement and analytics work (see below).

Note: the newer test files (`billing.test.ts`, `insights.test.ts`) use the V2.0 specification's numbering in some `describe` names. This table keeps the original numbering.

| # | Scenario | Expected result | Status | Where |
|---|---|---|---|---|
| 1 | One 600 sq ft room vs three distinct 200 sq ft rooms | Area-driven hours are equal. Three rooms cost more because each has its own room effort. Project discovery is charged once in both. | ✅ | `estimate.test.ts` |
| 2 | Three identical treatment rooms | Concept/design work on repeats is reduced by the reuse share. Specs and furniture quantities stay at full effort. Chained or missing repeats are rejected. | ✅ | `estimate.test.ts` |
| 3 | Multiple rooms share one discovery fee | Discovery is not scaled by room count. Charging it twice, or per room, is an error. | ✅ | `estimate.test.ts` |
| 4 | Fixed fee with actual hours over estimate | The client price stays at the fixed fee. Labor cost is tracked from hours, and margin erosion shows internally. No extra billing without a change order. | ✅ | `estimate.test.ts` "fixed fee…"; `insights.test.ts` "compares approved hours by line…" (actual hours and cost against estimate) |
| 5 | Hourly project: approved time → invoice | Only approved, unbilled time is invoiced, at the snapshotted rate. | ✅ | `billing.test.ts` "snapshots billing and cost rates…", "requires approval by an authorized person…", "Acceptance 18 — generating an invoice is idempotent…" |
| 6 | Duplicate invoicing of one time entry | The second attempt is refused by the database. | ✅ (DB guard) | `db.test.ts` |
| 7 | Capped hourly exceeding its limit | Billing stops at the cap. Excess is flagged as unbillable; a change order is required to raise it. | ✅ | `estimate.test.ts` "capped hourly…"; `billing.test.ts` "warns at budget thresholds once each and bills only up to the cap"; `billingDomain.test.ts` "applies an hourly cap…" |
| 8 | Furniture bought directly by the client | Shown as a client budget; excluded from contract, revenue and margin. | ✅ | `estimate.test.ts` |
| 9 | Furniture resold with markup | Price = cost + markup. Goods margin is reported separately from services. A markup plus procurement fee overlap is flagged. | ✅ | `estimate.test.ts` |
| 10 | Custom furniture: design + fabrication | Design labor goes to services; fabrication cost and markup go to goods. Each has its own margin. | ✅ | `estimate.test.ts` |
| 11 | Discount below the approved threshold | Owner approval is required. Issuing is blocked until the owner approves this exact content; any later edit voids the approval. | ✅ | `estimate.test.ts`, `db.test.ts`, browser run |
| 12 | Partial payments and deposits | Allocations reduce the balance and update the status. Over-allocation of either the invoice or the payment is refused. | ✅ | `db.test.ts`; `billing.test.ts` "holds a deposit as unapplied funds…", "refuses card numbers, duplicate payments, over-allocation…" |
| 13 | Credit note after a furniture return | An immutable credit note is allocated against the invoice; goods revenue and margin are restated. | ✅ | `procurement.test.ts` "a return of resold goods produces a client credit note…"; `billing.test.ts` "issues a credit note, applies it, and refunds only unapplied funds" |
| 14 | Taxable and nontaxable lines together | Tax applies to the taxable base only, is allocated exactly, and unclassified lines block. | ✅ | `estimate.test.ts`; `billingDomain.test.ts` "taxes only the taxable base…", "exempt invoices carry no tax; unclassified lines block issuing", "credit lines reduce the taxable base" |
| 15 | Accepted before a master rate change | The accepted totals reproduce from the snapshot. The rate card version is locked. Revisions keep the old rates until "Apply current rates" (audited). | ✅ | `estimate.test.ts`, `db.test.ts` |
| 16 | Client tries to see costs or another project | Client role has no table access. Another org sees nothing. Designers get no cost fields. Client PDFs and JSON contain no forbidden keys. There is no anonymous access path. | ✅ | `db.test.ts`, `estimate.test.ts`, `pdf.test.ts`, `documents.test.ts` |
| 17 | Long multi-page PDF | A 40-room proposal renders on many pages with repeated headers and "Page X of Y". The totals printed equal the snapshot. | ✅ | `pdf.test.ts` |
| 18 | Positive and negative change orders | An approved change order adds or removes contract scope. Invoicing traces to it. | ✅ | `billing.test.ts` "drafts, issues and records acceptance of a change order, updating the contract"; `billingDomain.test.ts` "summarizes original, modification and revised contract" |
| 19 | Concurrent invoice creation | 50 simultaneous requests give 50 distinct, gap-free numbers. | ✅ (real Postgres) | `concurrency.test.ts` |
| 20 | Completion and estimated-vs-actual | Per-service variance of hours and cost feeds back into the service library. | ✅ | `insights.test.ts` "blocks completion while drafts are open, then reconciles to the cent", "compares approved hours by line…"; `documents.test.ts` "final reconciliation exists only after completion…" |

## End-to-end browser verification (sandbox, Playwright against the built app)

**Phase 1 run:**
1. Owner adds a room, autosaves and undoes. Totals return exactly to the start value.
2. An hour override shows the reason field and the "why?" breakdown.
3. A 60% manual discount preview ($26,089.80) equals the applied result. Issuing before owner approval is refused (409). After approval it issues, and the editor is locked.
4. As designer, no margins, costs, unit cost, markup or internal report appear anywhere.

**Full lifecycle run (22 checks, no server or page errors):**
1. Proposal issued; staff record the client's acceptance. The service agreement PDF becomes available.
2. Contractor sees only Time & Expenses, logs 3.25 h and submits. The manager approves.
3. Acceptance creates 84 scope lines and 83 suggested tasks. The deposit milestone is marked ready.
4. Finance generates INV-2026-0001 (one line per milestone), issues it and records payment; it shows paid. Invoice PDF, receipt and invoices CSV download.
5. Vendor and selection created; client decision recorded; owner approves purchase. PO-2026-0001 is approved, ordered and received.
6. A change order is drafted, issued and accepted. Actuals show contract $51,438.80 = $47,938.80 + $3,500 CO, with goods $3,200.
7. Search finds project, client, estimate and invoice. Alerts show. AI review "Run checks" gives 3 items without any AI service.

A smoke run opened 22 screens as each of 5 roles, with no console, page or 4xx/5xx errors.

## Not yet verified

- The DB suites against **real Postgres** since migration 0003 (`DB_TEST_URL`, `TEST_DATABASE_URL`). Run these before promoting.
- The **live paid AI call**. Only the disabled and stubbed paths are tested.
