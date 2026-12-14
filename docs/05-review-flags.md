# 5. Items needing professional review or a third-party service

Nothing in Phase 1 requires a paid service. The items below need a decision or review before production use.

## Legal review
- **Proposal terms.** The default client responsibilities, exclusions, revision and additional-work text, and the "not regulatory approval" language are starting points. Have counsel review them, and add your master services agreement terms.
- **Electronic acceptance.** The portal records typed name, email, time, IP, user agent and the document hash, and shows a disclaimer. That is a basic e-acceptance record. If you need a legally robust e-signature (identity verification, certificate of completion), integrate a provider such as DocuSign or Dropbox Sign. That is a **paid service**, and the integration point is `portalRespond`.
- **Worker classification.** The rate card offers employee, contractor and owner-imputed cost bases, but the software never classifies anyone. Classification is a legal determination. No payroll or employment-tax functions are built.
- **Qualified-professional work.** Lighting, acoustics, wayfinding and specialist documentation are flagged as needing separately licensed professionals. Confirm the wording, and your scope boundaries, for each state you practise in.
- **Health information.** The system is designed not to collect PHI. If any client insists on sending it, stop and take advice: it is not a HIPAA-compliant store.

## Tax review (CPA or sales-tax advisor)
- Taxability of design services, furniture resale, fabrication, installation, shipping and reimbursables varies by state and locality. The sandbox profile is an **example at 0%**. Create real profiles with the verified rate, the taxable classes and the source.
- If you resell furniture, confirm seller's-permit and resale-certificate requirements.
- Automated rate lookup (e.g. Avalara, TaxJar) is optional and **paid**. It is not needed for manual profiles.

## Accounting review
- Revenue recognition for deposits, retainers and allowances (Phase 2), and whether studio-resale goods are gross or net revenue (`studio_resale` vs `studio_disclosed`).
- Chart-of-accounts mapping and a QuickBooks/Xero export or sync. That is Phase 5; the accounting platforms' APIs may require **paid plans**.
- Overhead per hour is 0 by default. Set it from actual overhead and capacity, or margins will read high.
- **Provisional rates.** The seeded client rates ($75–$175/h) and costs ($30–$75/h) are planning assumptions, not market data. At these defaults the services margin is about 57%, and a discount must exceed about 55% to breach the 25% threshold. Replace them with real compensation and burden before relying on margin guidance.

## Third-party services (later phases)
| Capability | Phase | Likely provider | Paid? |
|---|---|---|---|
| Card / ACH payments | 2 | Stripe (hosted checkout; no card data stored here) | per-transaction fees |
| Email delivery of links and invoices | 2 | Resend / Postmark / Supabase SMTP | usually paid beyond the free tier |
| Certified e-signature | 2/4 | DocuSign, Dropbox Sign | yes |
| AI-assisted estimating and review | 5 | Claude API | yes (usage-based) |
| Accounting sync | 5 | QuickBooks Online / Xero API | plan-dependent |

No email or other external communication is sent automatically today: the studio shares client links itself.
