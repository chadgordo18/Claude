# 4. Acceptance tests (spec section 31)

Status key:
- ✅ automated and passing.
- 🟡 the Phase 1 part is automated; the rest needs a later phase.
- ⏳ belongs to a later phase. The database guards exist, but there is no workflow yet.

Run with `npm test` (60 tests). The DB suite also passes on real PostgreSQL 16 via `DB_TEST_URL`.
Test 19 needs `TEST_DATABASE_URL`.

| # | Scenario | Expected result | Status | Where |
|---|---|---|---|---|
| 1 | One 600 sq ft room vs three distinct 200 sq ft rooms | Area-driven hours are equal. Three rooms cost more because each has its own room effort. Project discovery is charged once in both. | ✅ | `estimate.test.ts` |
| 2 | Three identical treatment rooms | Concept/design work on repeats is reduced by the reuse share. Specs and furniture quantities stay at full effort. Chained or missing repeats are rejected. | ✅ | `estimate.test.ts` |
| 3 | Multiple rooms share one discovery fee | Discovery is not scaled by room count. Charging it twice, or per room, is an error. | ✅ | `estimate.test.ts` |
| 4 | Fixed fee with actual hours over estimate | The client price stays at the fixed fee. Labor cost is tracked from hours, and margin erosion shows internally. No extra billing without a change order. | 🟡 Estimate level ✅ (fixed fee independent of hours; cost tracked). Actual-hours tracking is Phase 2. | `estimate.test.ts` "fixed fee…" |
| 5 | Hourly project: approved time → invoice | Only approved, unbilled time is invoiced, at the snapshotted rate. | ⏳ Phase 2 (`time_entries`, `invoice_time_entries` exist) | — |
| 6 | Duplicate invoicing of one time entry | The second attempt is refused by the database. | ✅ (DB guard) | `db.test.ts` |
| 7 | Capped hourly exceeding its limit | Billing stops at the cap. Excess is flagged as unbillable; a change order is required to raise it. | 🟡 Estimate level ✅ (bills to cap, warns). Time-entry enforcement is Phase 2. | `estimate.test.ts` "capped hourly…" |
| 8 | Furniture bought directly by the client | Shown as a client budget; excluded from contract, revenue and margin. | ✅ | `estimate.test.ts` |
| 9 | Furniture resold with markup | Price = cost + markup. Goods margin is reported separately from services. A markup plus procurement fee overlap is flagged. | ✅ | `estimate.test.ts` |
| 10 | Custom furniture: design + fabrication | Design labor goes to services; fabrication cost and markup go to goods. Each has its own margin. | ✅ | `estimate.test.ts` |
| 11 | Discount below the approved threshold | Owner approval is required. Issuing is blocked until the owner approves this exact content; any later edit voids the approval. | ✅ | `estimate.test.ts`, `db.test.ts`, browser run |
| 12 | Partial payments and deposits | Allocations reduce the balance and update the status. Over-allocation of either the invoice or the payment is refused. | 🟡 DB guard ✅. Invoice/payment UI is Phase 2. | `db.test.ts` |
| 13 | Credit note after a furniture return | An immutable credit note is allocated against the invoice; goods revenue and margin are restated. | ⏳ Phase 2/3 (`credit_notes` table exists) | — |
| 14 | Taxable and nontaxable lines together | Tax applies to the taxable base only, is allocated exactly, and unclassified lines block. | 🟡 Estimate/proposal level ✅. Invoice level is Phase 2. | `estimate.test.ts` |
| 15 | Accepted before a master rate change | The accepted totals reproduce from the snapshot. The rate card version is locked. Revisions keep the old rates until "Apply current rates" (audited). | ✅ | `estimate.test.ts`, `db.test.ts` |
| 16 | Client tries to see costs or another project | Client role has no table access. Another org sees nothing. Designers get no cost fields. The portal, PDF and JSON contain no forbidden keys. | ✅ | `db.test.ts`, `estimate.test.ts`, `pdf.test.ts` |
| 17 | Long multi-page PDF | A 40-room proposal renders on many pages with repeated headers and "Page X of Y". The totals printed equal the snapshot. | ✅ | `pdf.test.ts` |
| 18 | Positive and negative change orders | An approved change order adds or removes contract scope. Invoicing traces to it. | ⏳ Phase 2 (`change_orders` table and guard exist) | — |
| 19 | Concurrent invoice creation | 50 simultaneous requests give 50 distinct, gap-free numbers. | ✅ (real Postgres) | `concurrency.test.ts` |
| 20 | Completion and estimated-vs-actual | Per-service variance of hours and cost feeds back into the service library. | ⏳ Phase 2/5 | — |

## End-to-end browser verification (manual run, sandbox)

Driven with Playwright against the built app:
1. As owner: add a room, autosave, undo. Totals return exactly to the start value.
2. Override hours: the reason field appears; the breakdown ("why?") shows.
3. Simulate a 60% manual discount. The preview ($26,089.80) equals the applied result exactly. The approval card appears.
4. Issuing before approval is refused (409). The owner approves with a note, and the proposal is issued. The editor is now locked.
5. The client link opens the portal in a clean browser. Only the client projection is shown. The client accepts with name, email and confirmation.
6. Staff now see the version as "accepted".
7. As designer: no margins, costs, unit cost, markup or internal report anywhere.
8. No browser console errors, apart from the intended 409.
