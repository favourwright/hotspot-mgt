/**
 * PATCH /api/admin/billing/overflow: the owner's choice at their customer
 * limit, keep selling with overflow billing or turn new customers away
 * (docs/plans/overflow-billing.md). Only once they have been given terms;
 * before that there is nothing to choose (lib/overflow-terms.ts).
 *
 * Owner-only, from their own claims. Deliberately not behind the billing
 * lock: choosing not to be charged must always be possible, and choosing to
 * be charged is a billing term like changing plan.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { handleAuthError, verifyOwnerWithTenant } from "@/lib/auth-helpers";
import { OverflowNotOfferedError, setOverflowMode } from "@/lib/overflow-terms";

const patchSchema = z.object({ mode: z.enum(["overflow", "hard_cap"]) });

export async function PATCH(request: NextRequest) {
  try {
    const caller = await verifyOwnerWithTenant(request.headers.get("authorization"));
    const validation = patchSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json({ success: false, error: "Choose overflow or hard cap." }, { status: 400 });
    }
    const terms = await setOverflowMode(caller.tenantId, validation.data.mode, caller.uid);
    return NextResponse.json({
      success: true,
      data: { mode: terms.mode, feePercent: terms.feePercent, startsAt: terms.startsAt?.toISOString() ?? null },
    });
  } catch (error) {
    if (error instanceof OverflowNotOfferedError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 409 });
    }
    console.error("PATCH billing overflow error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
