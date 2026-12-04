/**
 * Made-up values for previewing an email and for the test send at
 * /superadmin/emails. Shaped like what the real call sites pass (money from
 * formatNaira, dates as text), so a preview shows the real line lengths.
 *
 * Keyed by variable name, not by email, which only works because a name
 * means the same thing in every email that uses it. When two meanings share a
 * word, give them two names: `plan_name` is the WiFi plan a customer bought,
 * `subscription_plan` is the tenant's own plan with us. They were once both
 * `plan_name`, and the limit emails previewed "the customer limit on the
 * Daily 5GB plan". A name with no entry previews as `[name]`, so a new
 * variable is visible in the preview rather than blank.
 */

import { getEmailDefinition, type EmailKey } from "@/lib/email-catalog";

const BASE = (process.env.NEXT_PUBLIC_APP_URL || "https://example.com").replace(/\/$/, "");

const SAMPLES: Record<string, unknown> = {
  account_last4: "4821",
  action_url: `${BASE}/sample-hub/admin`,
  addon_name: "Captive portal",
  addons_url: `${BASE}/sample-hub/admin/addons`,
  admin_url: `${BASE}/sample-hub/admin`,
  amount: "₦2,500.00",
  attention: [
    ["Voucher failed on the router", "1"],
    ["Routers offline", "2"],
  ],
  bank_name: "Sample Bank",
  billing_note: "₦3,000.00 a month, charged monthly.",
  billing_url: `${BASE}/sample-hub/admin/settings`,
  business_name: "Sample Hub",
  current_count: "80",
  customer_email: "customer@example.com",
  data_limit: "5 GB",
  detail: "You now have 500 voucher generation credits.",
  devices: "2",
  duration: "1 day",
  effective_on: "14 December 2026",
  email: "someone@example.com",
  effect: "Your hook is set to block, so purchases are being turned away until it answers.",
  endpoint_url: "https://example.com/webhooks/ogawifi",
  ends_at: "30 November 2026",
  expected_share: "₦2,250.00",
  expires_at: "28 November, 6:30 pm",
  failed_queue_url: `${BASE}/sample-hub/admin/failed`,
  failure_count: "3",
  failure_reason: "Router did not respond",
  fee_note: "It has no monthly fee. Instead, 10% of each voucher sale goes to OgaWiFi, from 14 December 2026.",
  fee_percent: "12",
  generation_note:
    "Codes you generate and sell for cash still work for new customers, because they do not count against this limit.",
  grace_days: "3 days",
  gross_amount: "₦47,500.00",
  hook_name: "Member check",
  hooks_url: `${BASE}/sample-hub/admin/developers/hooks`,
  item: "Voucher generation credits",
  last_error: "Timed out after 3 seconds",
  last_seen: "27 November, 9:14 am",
  // What notifications.ts passes: PLAN_LIMIT_CATALOG.maxCustomers.limitName.
  limit_type: "customer",
  limit_value: "100",
  location_breakdown: [
    ["Main hall", "12 vouchers, ₦30,000.00"],
    ["Cafe", "7 vouchers, ₦17,500.00"],
  ],
  location_name: "Main hall",
  locked_since: "27 November 2026",
  locks_at: "3 December 2026",
  missing_count: "3 customers",
  missing_list: "A9ZZF4R5, CT66J206, UFDPUXEV",
  attention_count: "3 users",
  attention_list: "TMREWNUS: Expired on the router while the platform still lists it as active",
  attention_since: "4 December, 5:42 pm",
  clock_problem: "Its timezone changed from UTC+1 to UTC+2.",
  clock_effect: "Plans sold before the change now end 1 hour early.",
  month: "November 2026",
  monthly_fee: "₦3,000.00",
  new_email: "new-address@example.com",
  new_plan: "Pay as you earn",
  next_billing_date: "27 December 2026",
  overflow_amount: "₦4,140.00",
  overflow_note: "New customers can still buy. 12% of each of their sales goes to OgaWiFi while you are over your limit.",
  overflow_sales: "23",
  owner_email: "owner@example.com",
  period: "Wednesday 26 November",
  plan_name: "Daily 5GB",
  platform_revenue: "₦4,750.00",
  portal_url: `${BASE}/sample-hub/portal`,
  previous_email: "old-address@example.com",
  previous_plan: "Growth",
  reached_since: "26 November 2026",
  reason: "Amount does not match",
  received_share: "₦2,000.00",
  reference: "OGW-SAMPLE-0001",
  reset_url: `${BASE}/auth/action?mode=resetPassword&oobCode=sample`,
  renewal_note: "The time and data you had left were added on top.",
  router_name: "Main hall router",
  settings_url: `${BASE}/sample-hub/admin/settings`,
  shadow_summary: "In the last 30 days, 23 sales came from customers beyond your limit. At 12%, that would have been ₦4,140.00. 9 new customers were turned away before they could pay.",
  slug: "sample-hub",
  starts_on: "29 December 2026",
  subscription_plan: "Growth",
  superadmin_url: `${BASE}/superadmin`,
  tenant_admin_url: `${BASE}/superadmin/tenants/sample`,
  tenant_breakdown: [
    ["Sample Hub", "12 vouchers, ₦30,000.00"],
    ["Corner Cafe", "7 vouchers, ₦17,500.00"],
  ],
  tenant_count: "1",
  tenant_share: "₦2,250.00",
  upgrade_note: "Moving to Business costs ₦6,000.00 a month more and covers more customers with no overflow fee.",
  verify_url: `${BASE}/auth/action?mode=verifyEmail&oobCode=sample`,
  voucher_count: "19",
  voucher_password: "k7m2p9",
  voucher_username: "hub-4f8q",
  vouchers_url: `${BASE}/sample-hub/admin/vouchers`,
  users_url: `${BASE}/sample-hub/admin/users`,
  webhooks_url: `${BASE}/sample-hub/admin/developers/webhooks`,
  window_minutes: "5",
};

export function sampleVariables(key: EmailKey): Record<string, unknown> {
  const definition = getEmailDefinition(key);
  const result: Record<string, unknown> = {};
  for (const name of definition?.variables ?? []) {
    result[name] = SAMPLES[name] ?? `[${name}]`;
  }
  return result;
}
