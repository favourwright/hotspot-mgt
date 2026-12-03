import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations } from "@/lib/db-schema";
import { invalidateRouterCache } from "@/lib/router-config";
import { invalidateTenantFleet } from "@/lib/tenant-fleet";
import { handleAuthError } from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { z } from "zod";

const updateLocationSchema = z.object({
  name: z.string().min(2).optional(),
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

    const [updatedData] = await db()
      .update(locations)
      .set({ ...updateData, updatedAt: new Date() })
      .where(and(eq(locations.tenantId, tenantId), eq(locations.id, id)))
      .returning();

    if (!updatedData) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    // The location may now point at a different router.
    invalidateRouterCache(tenantId, id);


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
