import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleAuthError } from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import {
  MAX_ORDERED_ITEMS,
  StaleOrderError,
} from "@/lib/display-order-server";
import { reorderLocationPlans } from "@/lib/plan-order";

const orderSchema = z.object({
  locationId: z.string().min(1, "Location is required"),
  ids: z.array(z.string().min(1)).min(1).max(MAX_ORDERED_ITEMS),
});

/**
 * Set the order customers see one location's plans in, on the storefront
 * and the captive portal. `ids` is every plan at that location, inactive
 * ones included, first to last; a list that no longer matches answers 409.
 *
 * Only the tenant's own plans can match: the list is read from this
 * tenant's plans subcollection, so an id from anywhere else is simply a
 * mismatch.
 */
export async function PUT(request: NextRequest) {
  try {
    const { tenantId } = await requireUnlockedOwner(
      request.headers.get("authorization")
    );

    const validation = orderSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { locationId, ids } = validation.data;
    await reorderLocationPlans(tenantId, locationId, ids);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof StaleOrderError) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: 409 }
      );
    }
    console.error("Reorder plans error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
