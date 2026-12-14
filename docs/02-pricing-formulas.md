# 2. Financial formulas and billing rules

All code is in `src/domain/`. Every rule below is covered by tests in `tests/estimate.test.ts`.

## 2.1 Units and rounding

| Quantity | Stored as | Example |
|---|---|---|
| Money | integer **cents** | $1,234.56 → `123456` |
| Percent / share | integer **ppm** (1% = 10,000) | 40% → `400000` |
| Hours | integer **centi-hours** | 7.25 h → `725` |

- Multiplication and division use BigInt intermediates and round **half away from zero** (`mulDiv`). No floating-point money anywhere.
- When an amount is split (a dollar discount across lines, tax across lines), it uses **largest-remainder allocation**. The parts always sum exactly to the total.
- Target and minimum prices round **up** (`ceilMulDiv`), so they never fall short of the margin they promise.
- The same inputs always produce byte-identical results. This is tested, and the snapshot hash depends on it.

## 2.2 Suggested hours (per service, per room)

```
variable     = perKSqft × sqft/1000  +  perRoom × rooms  +  perDeliverable × deliverables
complexity   = variable × (complexity factor − 1)          (complexity-sensitive services only)
subtotal     = baseline + variable + complexity + revisionHours × revision rounds
coordination = subtotal × coordination share
raw          = subtotal + coordination
repeated room (reuse-eligible service): raw × reuse share   (e.g. 25%)
suggested    = clamp(raw, min, max) rounded to the hour increment (default 0.25 h)
```

- Complexity multiplies the **variable** part only, and only one factor ever applies. Multipliers cannot compound.
- Default factors: standard 1.00, elevated 1.15, complex 1.30, specialized 1.50.
- Project-scope services see the project's total sq ft and room count, and are charged **once** per estimate. Duplicates are an error.
- A room may repeat only an original room; chains and missing references are errors.
- Every line shows its breakdown ("why?") in the editor.
- An override replaces the suggestion only with a written reason. A missing reason is a **blocking** error.

## 2.3 Service billing methods

Hourly value = hours × role client rate.

| Method | Client price |
|---|---|
| fixed_fee | agreed fee, or hourly value if none entered |
| hourly_estimated | hours × rate (an estimate) |
| actual_hourly | hours × rate shown as an estimate; billed on approved actual time |
| capped_hourly | min(hours, cap) × rate. Not-to-exceed = cap × rate. Warns when the estimate exceeds the cap. |
| per_room / per_sqft / per_deliverable | unit price × quantity (unit price defaults to hourly value ÷ quantity) |
| retainer | monthly amount × months |

Labor cost is always tracked from hours × loaded cost rate, whatever the billing method. A fixed fee
below its labor cost is flagged.

## 2.4 Furniture, fabrication and other lines

| Kind | Price | Bucket |
|---|---|---|
| merchandise, `studio_resale` | unit price, or cost × (1 + markup) | goods (revenue and margin) |
| merchandise, `studio_disclosed` | same, with disclosed arrangement | goods |
| merchandise, `client_direct` | **budget only**; never Otherwell revenue, excluded from the contract | none |
| fabrication | unit price or cost + markup; design labor stays in services | goods |
| procurement_fee | price entered | services (professional) |
| reimbursable | at cost; billed as incurred with receipts | pass-through (no margin) |
| allowance | amount; tracked separately, earned only when used | pass-through |
| custom_fee | price entered | services |

Goods with markup **and** a procurement-management charge trigger a warning, so the client is not charged twice for the same work.

## 2.5 Discounts

Order of application on each eligible line:
1. **Exclusive** discount. Founding, returning, portfolio, multi-location and promotional never stack: the larger one applies, and the other is reported (`DISCOUNT_NOT_STACKED`).
2. **Scope reduction** (note required).
3. **Manual** adjustment. A note is required, and it always requires owner approval.

Further rules:
- A discount can be percentage or fixed amount, scoped to the project, a room or one line.
- Amount discounts are allocated by largest remainder.
- Goods are excluded unless "include goods" is ticked. Reimbursables, allowances and tax are never discounted.
- A discount can never take a line below zero.

## 2.6 Margins and price guidance (owner and finance only)

```
loaded cost rate  = employee: base × (1 + burden) | contractor rate | owner imputed rate | assumption
labor cost        = hours × loaded cost rate
overhead          = hours × overhead per hour   (skipped when the cost basis already includes overhead)
contribution      = revenue − labor − vendor cost − overhead
margin            = contribution ÷ revenue
```

- **Services** and **goods** are reported separately. **Blended** is labelled as such. Nothing is called "net profit": it is projected contribution before taxes and unallocated overhead.
- Break-even (services) = services labor + overhead.
- Minimum sustainable price = break-even ÷ (1 − restricted threshold), rounded up.
- Target price = break-even ÷ (1 − target margin), rounded up.
- Discount headroom = services revenue − target price (floored at 0).
- Effective hourly = services revenue ÷ hours. Fee per sq ft = services revenue ÷ sq ft.
- Defaults: target margin 40%, restricted threshold 25%.
  - Below target → warning.
  - Below threshold → **owner approval required**.
  - At the default rates, a services discount has to exceed about 55% before it breaches 25%. That is a sign the provisional cost assumptions are low; see review flags.

## 2.7 Tax

- Every line has a tax class. `unclassified` is a **blocking** error.
- Tax = taxable base (sum of lines whose class the tax profile marks taxable) × rate. It is computed once on the base, then allocated to lines by largest remainder, so line taxes sum exactly to the total.
- Exemptions need a certificate reference and an authorizer.
- No profile selected → warning, and tax is not calculated.
- The sandbox profile is an example at 0%; real rates must be verified (see review flags).

## 2.8 Payment schedule

- Milestones apply to a basis: **services** or **goods**. Shares per basis must total exactly 100% (blocking otherwise).
- Amounts = basis total × share. The **final installment absorbs rounding**, so the schedule reconciles to the cent.
- Reimbursables and allowances are billed as incurred, outside the schedule.
- Default: 40 / 30 / 30 on services; 100% of goods on purchase authorization.

## 2.9 Good / better / best

Every line has a tier (essential ⊂ enhanced ⊂ comprehensive). Options are the **same estimate
filtered by tier**, never inflated prices. They appear in the proposal only when they differ.

## 2.10 Lifecycle and versioning

```
draft ──issue──▶ submitted ──accept──▶ accepted
  ▲                  ├──decline──▶ rejected
  │                  └──withdraw─▶ withdrawn
  └──── revise (new draft revision, copies inputs and keeps the same rate card version)
```

**Issue:**
1. Refused while there are blocking issues, or while required owner approval is missing or stale. The approval is bound to SHA-256(inputs + totals).
2. Stores an immutable snapshot: canonical JSON + SHA-256, including the rate card version and the services used.
3. Sets the valid-until date.
4. The studio sends the PDF itself. There is no client link or portal.

**Accept (recorded by staff):**
1. Records the client's name and email, a note (e.g. "signed PDF received"), who recorded it, when, and the document hash.
2. Supersedes any earlier accepted revision and deactivates its contract lines.
3. Locks the rate card version.
4. Materializes rooms and creates immutable **contract lines**, the approved scope that every invoice line must trace to. Acceptance also creates milestones from the payment schedule and suggested tasks for service lines.
6. A revision cannot be accepted once billing has started; use a change order instead.
5. Activates the project.

**Rates:** a master rate change publishes a new version and never alters existing estimates.
Moving a draft to the current rates is explicit and audited.

## After acceptance: billing, procurement and actuals

All of these rules are pure functions in `src/domain/billing.ts`, `billingRules.ts` and `fabrication.ts`, and use integer cents, ppm and centi-hours.

**Where each approved line is billed from** (`billingSourceOf`):

| Source | Billing methods | Invoiced from |
|---|---|---|
| schedule | fixed fee, hourly estimated, per room / sq ft / deliverable, goods | accepted payment schedule (deposit and milestones) once a milestone is marked ready |
| time | actual hourly, capped hourly | approved, unbilled time entries at the snapshotted rate |
| retainer | retainer | once per month, up to the contracted months |
| expense | reimbursables, allowances | approved expenses as incurred |

**Milestones.**
- An ordinary milestone is split across its contract lines by contract weight, using largest remainder so the parts are exact.
- The final milestone bills each line's remaining balance, so the schedule reconciles to the contract to the cent.
- On the invoice and its PDF the split is shown as one line per milestone.

**Time.**
- `duration_ch` keeps the exact time worked and is never rounded. Compensation uses this figure.
- Only the client-billable copy (`billable_ch`) is rounded, to the disclosed increment.
- Capped hourly consumes entries in date order, splits the entry that crosses the cap, and marks the excess unbillable. Raising the cap needs a change order.
- Budget warnings fire once each at 75%, 90% and 100%.

**Tax.**
- Tax is computed once on the invoice's taxable base, then allocated to the taxable lines.
- Credit lines reduce the base.
- An exempt client gets no tax.
- Unclassified lines block issuing.

**Payments.**
- Allocations can never exceed the invoice balance or the payment's funds.
- Unapplied funds are held on account, as a deposit, until applied.
- Refunds come only from unapplied funds.
- Paid invoices cannot be voided.
- Voiding an unpaid invoice releases its time for re-billing.

**Change orders.**
- The revised contract is the original plus the sum of change orders.
- Positive and negative changes both trace to their own contract lines.

**Purchase orders.**
- Freight is allocated by extended cost, using largest remainder.
- An item needs client and owner approval before it can go on a PO.
- A PO cannot leave draft without owner approval.
- Returns cannot exceed what was received. A return of resold goods issues a client credit note.

**Fabrication.**
- Design fee = design, detailing and shop-drawing hours × client rate.
- Direct cost = included components + waste.
- Warranty and contingency are added to the direct cost.
- Markup applies to direct cost + warranty + contingency.
- If the subcontractor quote already includes labor and materials, separately entered labor and materials are excluded and flagged.

**Estimated vs actual.**
- Approved hours and cost are compared per contract line and per room. Costs are shown to finance only.
- Contractor hours not linked to a line are flagged.
- The template-accuracy view compares actual with estimated hours per service across completed projects. It is a suggestion only: the rate card and templates never change automatically.
