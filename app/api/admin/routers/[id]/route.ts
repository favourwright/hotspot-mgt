import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, routers } from "@/lib/db-schema";
import {
  handleAuthError,
} from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { invalidateRouterCache } from "@/lib/router-config";
import { invalidateTenantFleet } from "@/lib/tenant-fleet";
import { routerPasswordUpdateFields } from "@/lib/router-credentials";
import { releaseRouterPeer } from "@/lib/wg-peers";

const updateRouterSchema = z.object({
  name: z.string().min(2).optional(),
  routerUser: z.string().min(1).optional(),
  routerPass: z.string().min(1).optional(),
  active: z.boolean().optional(),
  status: z.enum(["pending", "online", "offline"]).optional(),
});

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authHeader = request.headers.get("authorization");
    const { tenantId } = await requireUnlockedOwner(authHeader);

    const { id } = await params;
    const body = await request.json();
    const validation = updateRouterSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        {
          success: false,
          error: validation.error.issues[0].message,
        },
        { status: 400 }
      );
    }

    const { routerPass, ...fields } = validation.data;
    const updated = await db()
      .update(routers)
      .set({
        ...fields,
        ...(routerPass ? routerPasswordUpdateFields(routerPass) : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(routers.tenantId, tenantId), eq(routers.id, id)))
      .returning({ id: routers.id });
    if (updated.length === 0) {
      return NextResponse.json(
        { success: false, error: "Router not found" },
        { status: 404 }
      );
    }

    // Credentials or IP may have changed; every location pointing at this
    // router must re-resolve rather than keep talking to the old address.
    invalidateRouterCache(tenantId);
    // Switching a router off, or setting its status, changes the offline
    // notice.
    invalidateTenantFleet(tenantId);

    return NextResponse.json({ success: true });
  } catch (error) {
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authHeader = request.headers.get("authorization");
    const { tenantId } = await requireUnlockedOwner(authHeader);

    const { id } = await params;

    const routerFor = and(eq(routers.tenantId, tenantId), eq(routers.id, id));

    // The router row locked first, then the location check, then the delete:
    // a location create locks the same row, so a location made between the
    // check and the delete cannot be left pointing at nothing.
    const outcome = await db().transaction(async (tx) => {
      const [router] = await tx
        .select({ publicKey: routers.wireguardPublicKey })
        .from(routers)
        .where(routerFor)
        .for("update");
      const [inUse] = await tx
        .select({ id: locations.id })
        .from(locations)
        .where(and(eq(locations.tenantId, tenantId), eq(locations.routerId, id)))
        .limit(1);
      if (inUse) return { inUse: true as const };
      await tx.delete(routers).where(routerFor);
      return { inUse: false as const, publicKey: router?.publicKey };
    });

    if (outcome.inUse) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Cannot delete router with active locations. Delete locations first.",
        },
        { status: 400 }
      );
    }
    const publicKey = outcome.publicKey;
    invalidateRouterCache(tenantId);
    invalidateTenantFleet(tenantId);

    // Its tunnel address goes back to the shared subnet. Never fails the
    // delete: a peer the VPS would not remove is left for router-health.
    await releaseRouterPeer(tenantId, publicKey).catch((error) =>
      console.error(`[routers] peer release for ${id} failed:`, error)
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
