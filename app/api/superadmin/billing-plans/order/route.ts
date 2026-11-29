import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifySuperAdmin, handleAuthError } from "@/lib/auth-helpers";
import { reorderBillingPlans } from "@/lib/billing-plans";
import {
  MAX_ORDERED_ITEMS,
  StaleOrderError,
} from "@/lib/display-order-server";

const orderSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(MAX_ORDERED_ITEMS),
});

/**
 * Set the order of the active billing plans: the pricing page, onboarding
 * and the change-plan dialog all list them in it. `ids` is every active plan,
 * first to last; a list that no longer matches answers 409.
 */
export async function PUT(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));

    const validation = orderSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await reorderBillingPlans(validation.data.ids);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof StaleOrderError) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: 409 }
      );
    }
    console.error("Reorder billing plans error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
