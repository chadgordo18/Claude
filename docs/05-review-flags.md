# 5. Items needing professional review or a third-party service

Nothing built requires a paid service. The only paid option is AI review, and it is off unless you add a key. The items below need a decision or review before production use.

## Legal review
- **Proposal terms.** The default client responsibilities, exclusions, revision and additional-work text, and the "not regulatory approval" language are starting points. Have counsel review them, and add your master services agreement terms.
- **Service agreement template.** The agreement PDF carries a "legal review required" watermark until the owner records that an attorney has reviewed it (Settings → Service agreement template). The template text is a starting point only.
- **Recorded acceptance.** There is no client portal. Staff record the client's acceptance or decision (name, email, note, and the hash of the document sent). Keep the signed PDF or email. If you need a certified e-signature, integrate a **paid** provider such as DocuSign or Dropbox Sign at `staffRecordAcceptance`.
- **Worker classification.** Team members can be recorded as employee, independent business or vendor, but only the owner records it, the change is audited, and the software never infers it. Contractor invoices are accepted only for members recorded as independent businesses. Classification is a legal determination. No payroll or employment-tax functions are built.
- **Qualified-professional work.** Lighting, acoustics, wayfinding and specialist documentation are flagged as needing separately licensed professionals. Confirm the wording, and your scope boundaries, for each state you practise in.
- **Health information.** The system is designed not to collect PHI. If any client insists on sending it, stop and take advice: it is not a HIPAA-compliant store.

## Tax review (CPA or sales-tax advisor)
- Taxability of design services, furniture resale, fabrication, installation, shipping and reimbursables varies by state and locality. The sandbox profile is an **example at 0%**. Create real profiles with the verified rate, the taxable classes and the source.
- If you resell furniture, confirm seller's-permit and resale-certificate requirements.
- **ZIP-code rates.** Rates come from free state ZIP-code rate tables (e.g. Avalara's free downloads, which may ask for a sign-up) that the owner imports each January and July. The app shows the table's period and import date, and flags states that are due. These are **estimates by ZIP code**: some ZIP codes span several taxing jurisdictions, so confirm the rate for the exact address on large purchases. The tables give rates only, not which items are taxable; set taxable classes per state with a CPA. New ZIP profiles default to merchandise and fabrication taxable.
- Automated live rate lookup by street address (Avalara AvaTax, TaxJar) is optional and **paid**. It is not built.

## Accounting review
- Revenue recognition for deposits, retainers and allowances. Deposits are held as unapplied funds until applied. Also decide whether studio-resale goods are gross or net revenue (`studio_resale` vs `studio_disclosed`).
- The **sales-tax summary** (Analytics → Exports) ties to issued invoices by jurisdiction. Have your accountant confirm it before filing. Also confirm the treatment of **credit-note tax**: credit notes use the original invoice's rate when goods were taxed.
- **Profitability** figures are labelled "contribution". They depend on the cost basis and overhead you enter.
- **Contractor hours summary** is for reconciling contractor invoices. It is not payroll, and no employment-tax functions are built.
- Chart-of-accounts mapping. CSV exports (invoices, payments, credit notes, expenses, bills, time and more, with transaction IDs) can be imported by your bookkeeper. A live QuickBooks/Xero sync is **not built**; their APIs may require **paid plans**.
- Overhead per hour is 0 by default. Set it from actual overhead and capacity, or margins will read high.
- **Provisional rates.** The seeded client rates ($75–$175/h) and costs ($30–$75/h) are planning assumptions, not market data. At these defaults the services margin is about 57%, and a discount must exceed about 55% to breach the 25% threshold. Replace them with real compensation and burden before relying on margin guidance.

## Third-party services (none required)
| Capability | Status | Likely provider | Paid? |
|---|---|---|---|
| AI-assisted estimate review | Built, optional. Off unless `ANTHROPIC_API_KEY` is set on the server **and** the owner enables it. The built-in checks and the export/import package work without it. | Claude API | yes (usage-based) |
| Card / ACH payments | Not built. Payments are recorded by reference. | Stripe hosted checkout (no card data stored here) | per-transaction fees |
| Email delivery of invoices and documents | Not built. The studio downloads PDFs and sends them itself. | Resend / Postmark / Supabase SMTP | usually paid beyond the free tier |
| Certified e-signature | Not built | DocuSign, Dropbox Sign | yes |
| Accounting sync | Not built (CSV exports instead) | QuickBooks Online / Xero API | plan-dependent |
| Automated sales-tax rates | ZIP-code rates are built from free rate files imported twice a year. Live lookup by street address is not built. | Avalara AvaTax, TaxJar | yes (live lookup only) |
| File storage and virus scanning | Local disk in the sandbox | Supabase Storage + a scanning service | plan-dependent |

Nothing is sent externally. Automations only prepare internal drafts and alerts, and each is off until the owner enables it.

## Not yet done
- API rate limiting and Content Security Policy (set at the host).
- Re-running the DB suites against real Postgres since migration 0003.
