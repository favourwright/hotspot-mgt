import { NextResponse } from "next/server";
import {
  getAllBillingPlans,
  toPublicBillingPlan,
} from "@/lib/billing-plans";
import { getPlatformConfig } from "@/lib/platform-config";
import { overflowCardLine, overflowOffered } from "@/lib/overflow";

// Public - the onboarding flow needs to list selectable plans before the
// user has an account yet. Trimmed to what the onboarding card actually
// needs - no internal timestamps.
export async function GET() {
  try {
    const [plans, config] = await Promise.all([getAllBillingPlans({ activeOnly: true }), getPlatformConfig()]);
    // The card's overflow line, only once overflow is offered to new tenants
    // (lib/overflow.ts): choosing the plan is accepting it (create-tenant).
    const offered = overflowOffered(config.overflowBilling);
    const safePlans = plans.map((plan) => ({
      ...toPublicBillingPlan(plan),
      overflowLine: offered ? overflowCardLine(plan) : null,
    }));
    return NextResponse.json({ success: true, data: safePlans });
  } catch (error) {
    console.error("List onboarding plans error:", error);
    return NextResponse.json(
      { success: false, error: "Failed to load billing plans" },
      { status: 500 }
    );
  }
}
