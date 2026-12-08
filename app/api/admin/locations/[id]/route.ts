import { NextRequest, NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, plans, vouchers, payments, voucherBatches } from "@/lib/db-schema";
import { invalidateRouterCache } from "@/lib/router-config";
import { invalidateTenantPlans } from "@/lib/plans-cache";
import { invalidateTenantFleet } from "@/lib/tenant-fleet";
import { handleAuthError } from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { z } from "zod";

// Name and active only. The router is deliberately not editable: a router
// backs exactly one location and the portal is installed on it, so moving a
// location would strand the portal and the router's state. The public key is
// not editable either - it is printed on walls. See docs/locations-and-routers.md.
const updateLocationSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(80, "Name must be 80 characters or fewer").optional(),
  active: z.boolean().optional(),
});

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    
    const authHeader = request.headers.get("authorization");
    const verifiedUser = await requireUnlockedOwner(authHeader);
    const { tenantId } = verifiedUser;

    const body = await request.json();
    const validationResult = updateLocationSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json(
        {
          success: false,
          error: validationResult.error.issues[0].message,
        },
        { status: 400 }
      );
    }

    const updateData = validationResult.data;

    // Plans, vouchers, payments and batches each carry a copy of the
    // location's name, so a rename is one transaction across all of them:
    // the id is the identity, the name is only what people read.
    const updatedData = await db().transaction(async (tx) => {
      const [row] = await tx
        .update(locations)
        .set({ ...updateData, updatedAt: new Date() })
        .where(and(eq(locations.tenantId, tenantId), eq(locations.id, id)))
        .returning();
      if (row && updateData.name !== undefined) {
        for (const table of [plans, vouchers, payments, voucherBatches]) {
          await tx
            .update(table)
            .set({ locationName: updateData.name })
            // Rows already on the name are left alone, so saving an
            // unchanged name rewrites nothing.
            .where(and(eq(table.tenantId, tenantId), eq(table.locationId, id), sql`${table.locationName} is distinct from ${updateData.name}`));
        }
      }
      return row;
    });

    if (!updatedData) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    // The router config cache carries the location's name.
    invalidateRouterCache(tenantId, id);
    // So do the cached plans the storefront and portal read. See lib/plans-cache.ts.
    if (updateData.name !== undefined) invalidateTenantPlans(tenantId);


    return NextResponse.json({
      success: true,
      data: {
        id: updatedData.id,
        name: updatedData?.name || '',
        routerId: updatedData?.routerId || '',
        active: updatedData?.active ?? false,
        updatedAt: updatedData.updatedAt?.toISOString() || new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error("PATCH location error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    
    const authHeader = request.headers.get("authorization");
    const verifiedUser = await requireUnlockedOwner(authHeader);
    const { tenantId } = verifiedUser;

    const deleted = await db()
      .delete(locations)
      .where(and(eq(locations.tenantId, tenantId), eq(locations.id, id)))
      .returning({ id: locations.id });

    if (deleted.length === 0) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    invalidateRouterCache(tenantId, id);
    // Deleting the last location puts the tenant back into setup.
    invalidateTenantFleet(tenantId);

    return NextResponse.json({
      success: true,
      data: { id },
    });
  } catch (error) {
    console.error("DELETE location error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}
