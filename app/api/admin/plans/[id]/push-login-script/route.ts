import { routerLogin } from "@/lib/router-credentials";
import { NextRequest, NextResponse } from "next/server";
import { readLocationRow, readPlanRow, readRouterRow } from "@/lib/fleet-rows";
import { pushProfileLoginScript } from "@/lib/mikrotik";
import { handleAuthError } from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authHeader = request.headers.get("authorization");
    const verifiedUser = await requireUnlockedOwner(authHeader);
    const { tenantId } = verifiedUser;

    const { id: planId } = await params;

    // Fetch plan document
    const planRow = await readPlanRow(tenantId, planId);

    if (!planRow) {
      return NextResponse.json(
        { success: false, error: "Plan not found" },
        { status: 404 }
      );
    }

    const planData = planRow;
    if (!planData) {
      return NextResponse.json(
        { success: false, error: "Plan data not found" },
        { status: 404 }
      );
    }

    // Fetch location
    const locationRow = await readLocationRow(tenantId, planData.locationId);

    if (!locationRow) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    const locationData = locationRow;
    if (!locationData) {
      return NextResponse.json(
        { success: false, error: "Location data not found" },
        { status: 404 }
      );
    }

    // Fetch router credentials via location's routerId
    const routerRow = await readRouterRow(tenantId, locationData.routerId);

    if (!routerRow) {
      return NextResponse.json(
        { success: false, error: "Router not found" },
        { status: 404 }
      );
    }

    const routerData = routerRow;
    if (!routerData) {
      return NextResponse.json(
        { success: false, error: "Router data not found" },
        { status: 404 }
      );
    }

    const routerConfig = {
      ip: routerData.routerIp,
      ...routerLogin(routerData),
    };

    // Push on-login script to the profile
    const result = await pushProfileLoginScript(
      routerConfig,
      planData.mikrotikProfile,
      planData.routerDurationValue,
      planData.routerDurationUnit as "h" | "d"
    );

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("POST push-login-script error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json(
      { success: false, error: message },
      { status }
    );
  }
}
