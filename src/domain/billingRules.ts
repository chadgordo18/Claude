import type { BillingMethod, MarginBucket } from "./types";

/**
 * How each approved line becomes billable after acceptance.
 *
 *  schedule — invoiced through the accepted payment schedule (deposit / milestones)
 *  time     — invoiced from approved time entries (actual hourly; capped hourly up to the cap)
 *  retainer — invoiced once per month, up to the contracted number of months
 *  expense  — reimbursables and allowances: invoiced from approved expenses as incurred
 */
export type BillingSource = "schedule" | "time" | "retainer" | "expense";

export function billingSourceOf(method: BillingMethod, bucket: MarginBucket | string): BillingSource {
  if (bucket === "pass_through" || method === "reimbursable") return "expense";
  if (method === "actual_hourly" || method === "capped_hourly") return "time";
  if (method === "retainer") return "retainer";
  return "schedule";
}
