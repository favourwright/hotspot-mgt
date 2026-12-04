/**
 * Every router on the platform with the state router-health keeps on it:
 * reachability, clock, expiry scripts version, rows needing attention.
 * For /superadmin/routers. One query, bounded by the fleet's size.
 */
import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, routers, tenants } from "@/lib/db-schema";
import { clockIsWrong } from "@/lib/router-clock";
import { EXPIRY_SCRIPTS_VERSION } from "@/lib/router-expiry-scripts";

export interface FleetRouterRow {
  id: string;
  name: string;
  tenantName: string;
  tenantSlug: string;
  locationId: string | null;
  status: string;
  offsetMinutes: number | null;
  skewSeconds: number | null;
  clockCheckedAt: Date | null;
  clockWrong: boolean;
  clockProblemSince: Date | null;
  scriptsCurrent: boolean;
  attentionCount: number | null;
  attentionSince: Date | null;
}

export async function listFleetRouters(): Promise<FleetRouterRow[]> {
  const rows = await db()
    .select({
      id: routers.id,
      name: routers.name,
      status: routers.status,
      offsetMinutes: routers.clockOffsetMinutes,
      skewSeconds: routers.clockSkewSeconds,
      clockCheckedAt: routers.clockCheckedAt,
      clockProblemSince: routers.clockProblemSince,
      scriptsVersion: routers.expiryScriptsVersion,
      attentionCount: routers.attentionCount,
      attentionSince: routers.attentionSince,
      tenantName: tenants.businessName,
      tenantSlug: tenants.slug,
      locationId: locations.id,
    })
    .from(routers)
    .innerJoin(tenants, eq(tenants.id, routers.tenantId))
    .leftJoin(locations, eq(locations.routerId, routers.id))
    .where(eq(routers.active, true))
    .orderBy(asc(tenants.businessName), asc(routers.name));

  // A router backs one location; a second row from legacy data is dropped.
  const seen = new Set<string>();
  return rows.flatMap((r) => {
    if (seen.has(r.id)) return [];
    seen.add(r.id);
    return [
      {
        id: r.id,
        name: r.name,
        tenantName: r.tenantName,
        tenantSlug: r.tenantSlug,
        locationId: r.locationId,
        status: r.status,
        offsetMinutes: r.offsetMinutes,
        skewSeconds: r.skewSeconds,
        clockCheckedAt: r.clockCheckedAt,
        clockWrong: r.skewSeconds !== null && clockIsWrong({ skewSeconds: r.skewSeconds }),
        clockProblemSince: r.clockProblemSince,
        scriptsCurrent: (r.scriptsVersion ?? 0) >= EXPIRY_SCRIPTS_VERSION,
        attentionCount: r.attentionCount,
        attentionSince: r.attentionSince,
      },
    ];
  });
}
