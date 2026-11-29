import { NextRequest, NextResponse } from "next/server";
import { invalidateTenantPlans } from "@/lib/plans-cache";
import { adminDb } from "@/lib/firebase-admin";
import { TENANT_COLLECTIONS } from "@/lib/firebase-collections";
import {
  handleAuthError,
  verifyTenantAccessBySlug,
  TENANT_SLUG_HEADER,
} from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { getTenantPlans } from "@/lib/firestore-helpers";
import { nextPlanPosition } from "@/lib/plan-order";
import { z } from "zod";

const createPlanSchema = z.object({
  locationId: z.string().min(1, "Location is required"),
  locationName: z.string().min(1, "Location name is required"),
  name: z.string().min(2, "Plan name must be at least 2 characters"),
  price: z.number().min(1, "Price must be greater than 0"),
  duration: z.string().min(1, "Duration is required"),
  routerDurationValue: z.number().int().min(1, "Router duration value is required"),
  routerDurationUnit: z.enum(["h", "d"], { message: "Router duration unit must be 'h' or 'd'" }),
  dataLimit: z.string().min(1, "Data limit is required"),
  // Mirrored from the chosen MikroTik profile's `shared-users`, not authored
  // here. Nullable: an older profile the router reports without one leaves it
  // genuinely unknown, which is not the same as 1.
  sharedUsers: z.string().nullable().optional(),
  mikrotikProfile: z.string().min(1, "MikroTik profile is required"),
  active: z.boolean().default(true),
  sameCredentials: z.boolean().default(true),
});

export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get("authorization");
    const tenantSlug = request.headers.get(TENANT_SLUG_HEADER);
    const verifiedUser = await verifyTenantAccessBySlug(authHeader, tenantSlug);
    const { tenantId } = verifiedUser;

    // Get locationId filter from query params
    const { searchParams } = new URL(request.url);
    const locationId = searchParams.get("locationId");

    // The same reader, and so the same order, as the server-rendered page
    // and everything customers see: the owner's order (lib/display-order.ts).
    const plans = await getTenantPlans(tenantId, locationId ?? undefined);

    return NextResponse.json({
      success: true,
      data: plans,
    });
  } catch (error) {
    console.error("GET plans error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get("authorization");
    const verifiedUser = await requireUnlockedOwner(authHeader);
    const { tenantId } = verifiedUser;

    const body = await request.json();
    const validationResult = createPlanSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json(
        {
          success: false,
          error: validationResult.error.issues[0].message,
        },
        { status: 400 }
      );
    }

    const planData = validationResult.data;

    // Last in its location's order, or unplaced if the owner has never
    // reordered that location (lib/plan-order.ts).
    const sortOrder = await nextPlanPosition(tenantId, planData.locationId);

    // Create plan document
    const planRef = await adminDb.collection(TENANT_COLLECTIONS.plans(tenantId)).add({
      ...planData,
      ...(sortOrder === null ? {} : { sortOrder }),
      // Explicit null rather than the undefined Zod leaves behind: the Admin
      // SDK rejects an undefined field value outright.
      sharedUsers: planData.sharedUsers ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // The storefront and the portal serve this tenant's plan list from a
    // short-lived cache; the owner who just added a plan must see it there
    // on their next look, not in a minute. See lib/plans-cache.ts.
    invalidateTenantPlans(tenantId);

    const planDoc = await planRef.get();
    const data = planDoc.data();

    return NextResponse.json({
      success: true,
      data: {
        id: planRef.id,
        ...data,
        createdAt: data?.createdAt?.toDate?.()?.toISOString(),
        updatedAt: data?.updatedAt?.toDate?.()?.toISOString(),
      },
    });
  } catch (error) {
    console.error("POST plan error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}
