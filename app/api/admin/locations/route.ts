import { routerLogin } from "@/lib/router-credentials";
import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations as locationsTable, routers } from "@/lib/db-schema";
import { byteOrder, newId } from "@/lib/db-rows";
import {
  handleAuthError,
  verifyTenantAccessBySlug,
  TENANT_SLUG_HEADER,
} from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { assertWithinPlanLimit, planLimitCheck } from "@/lib/plan-resource-limit-check";
import { CapacityError, createWithinCapacity } from "@/lib/tenant-capacity";
import { testRouterConnection } from "@/lib/mikrotik";
import { invalidateTenantFleet } from "@/lib/tenant-fleet";
import { uniqueLocationKey } from "@/lib/location-key";
import { z } from "zod";

const createLocationSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  routerId: z.string().min(1, "Router is required"),
});

export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get("authorization");
    const tenantSlug = request.headers.get(TENANT_SLUG_HEADER);
    const verifiedUser = await verifyTenantAccessBySlug(authHeader, tenantSlug);
    const { tenantId } = verifiedUser;

    // Fetch all locations (no credentials stored here anymore)
    const rows = await db()
      .select()
      .from(locationsTable)
      .where(eq(locationsTable.tenantId, tenantId))
      .orderBy(desc(locationsTable.createdAt), desc(byteOrder(locationsTable.id)));

    // Hand-built rather than LocationSchema.parse, so one malformed document
    // degrades to defaults instead of 500-ing the whole list. The cost is
    // that this mapping has to track the schema by hand: a field added there
    // and forgotten here is silently absent from every client that refetches,
    // while a server-rendered page still shows it. That is exactly how the
    // portal button stayed on "Install" until a manual reload - the install
    // succeeded, the refetch dropped `portalInstalledAt`, and the UI had
    // nothing to switch on.
    const locations = rows.map((data) => {
      return {
        id: data.id,
        name: data?.name || 'Unknown Location',
        routerId: data?.routerId || '',
        active: data?.active ?? false,
        createdAt: data?.createdAt?.toISOString() || new Date().toISOString(),
        updatedAt: data?.updatedAt?.toISOString() || new Date().toISOString(),
        // Captive portal state. `portalInstalledAt` is what the admin UI
        // switches Install/Uninstall on.
        portalInstalledAt: data?.portalInstalledAt?.toISOString() ?? null,
        portalHtmlDirectory: data?.portalHtmlDirectory ?? null,
        portalPreviousProfiles: data?.portalPreviousProfiles ?? null,
        portalPreviousHtmlDirectory: data?.portalPreviousHtmlDirectory ?? null,
        macLoginSupported: data?.macLoginSupported ?? null,
      };
    });

    return NextResponse.json({
      success: true,
      data: locations,
    });
  } catch (error) {
    console.error("GET locations error:", error);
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
    const validationResult = createLocationSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json(
        {
          success: false,
          error: validationResult.error.issues[0].message,
        },
        { status: 400 }
      );
    }

    const { name, routerId } = validationResult.data;

    await assertWithinPlanLimit(tenantId, "maxLocations");

    // Fetch router details
    const routerFor = and(eq(routers.tenantId, tenantId), eq(routers.id, routerId));
    const [routerData] = await db().select().from(routers).where(routerFor);

    if (!routerData) {
      return NextResponse.json(
        {
          success: false,
          error: "Router not found",
        },
        { status: 404 }
      );
    }


    // One location per router. Every router-side operation a location drives
    // (portal install, profile list, hotspot users, active sessions) is
    // router-wide rather than scoped to the location, so a second location
    // here would share and overwrite the first one's state with no error.
    // The dialog already hides a taken router; this is so the API isn't the
    // weaker check. See `docs/locations-and-routers.md`.
    const locationOf = and(eq(locationsTable.tenantId, tenantId), eq(locationsTable.routerId, routerId));
    const [existingForRouter] = await db()
      .select({ name: locationsTable.name })
      .from(locationsTable)
      .where(locationOf)
      .limit(1);

    if (existingForRouter) {
      const existingName = existingForRouter.name;
      return NextResponse.json(
        {
          success: false,
          error: `This router already backs the location "${existingName}". Register another router to add a location.`,
        },
        { status: 409 }
      );
    }

    // Check router is active and online
    if (!routerData.active) {
      return NextResponse.json(
        {
          success: false,
          error: "Router is not active",
        },
        { status: 400 }
      );
    }

    if (routerData.status !== "online") {
      return NextResponse.json(
        {
          success: false,
          error: "Router is not online. Please check router connection.",
        },
        { status: 400 }
      );
    }

    // Fresh credential test
    const freshTest = await testRouterConnection({
      ip: routerData.routerIp,
      ...routerLogin(routerData),
    });

    if (!freshTest.success) {
      // Update router status to offline
      await db().update(routers).set({ status: "offline", updatedAt: new Date() }).where(routerFor);
      invalidateTenantFleet(tenantId);

      return NextResponse.json(
        {
          success: false,
          error:
            "Router is currently unreachable. " +
            "Please check the connection and try again.",
        },
        { status: 400 }
      );
    }

    // Update router status to confirm it's online
    await db().update(routers).set({ status: "online", updatedAt: new Date() }).where(routerFor);

    // Create location document - only name and routerId
    // Router credentials are NEVER stored in location
    // The checks above answer early; these hold. In one transaction with
    // the write: the plan's location limit, one location per router, and
    // the router still being there after the connection test above.
    const locationData = await createWithinCapacity({
      tenantId,
      resource: "locations",
      checks: [await planLimitCheck(tenantId, "maxLocations")],
      extra: async (tx) => {
        const [taken] = await tx.select({ name: locationsTable.name }).from(locationsTable).where(locationOf).limit(1);
        if (taken) {
          throw new CapacityError(
            `This router already backs the location "${taken.name}". Register another router to add a location.`
          );
        }
        // Locked: a router delete takes the same lock before it checks for
        // locations, so neither can slip past the other.
        const [router] = await tx.select({ id: routers.id }).from(routers).where(routerFor).for("update");
        if (!router) throw new CapacityError("Router not found", 404);
      },
      write: async (tx) => {
        const now = new Date();
        // Inside the capacity lock, so two creates cannot pick the same key.
        const keys = await tx
          .select({ key: locationsTable.publicKey })
          .from(locationsTable)
          .where(eq(locationsTable.tenantId, tenantId));
        const publicKey = uniqueLocationKey(name, keys.map((k) => k.key));
        const [row] = await tx
          .insert(locationsTable)
          .values({ id: newId(), tenantId, name, routerId, active: true, publicKey, createdAt: now, updatedAt: now })
          .returning();
        return row;
      },
    });

    // Status may have flipped above, and the first location is what ends
    // setup and changes the nav.
    invalidateTenantFleet(tenantId);


    return NextResponse.json({
      success: true,
      data: {
        id: locationData.id,
        name: locationData?.name || "",
        routerId: locationData?.routerId || "",
        active: locationData?.active ?? true,
        createdAt: locationData.createdAt.toISOString(),
      },
    });
  } catch (error) {
    console.error("POST location error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}
