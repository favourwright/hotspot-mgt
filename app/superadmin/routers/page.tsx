import Link from "next/link";
import { requireSuperAdmin } from "@/lib/server-auth";
import { listFleetRouters } from "@/lib/router-fleet-admin";
import { PageHeader } from "@/components/system/page-header";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/lib/utils";
import { tenantUrl } from "@/lib/tenant-url";

export const dynamic = "force-dynamic";

function offsetLabel(minutes: number | null): string {
  if (minutes === null) return "-";
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const m = abs % 60;
  return `UTC${sign}${Math.floor(abs / 60)}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

function skewLabel(seconds: number | null): string {
  if (seconds === null) return "-";
  if (Math.abs(seconds) < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes > 0 ? "+" : ""}${minutes}m`;
}

/**
 * Every router's health as router-health last saw it: the things that put
 * gex's users page wrong on 2026-12-04 (a moved timezone, a router not yet
 * on the timezone-proof scripts) and the count that page would show.
 */
export default async function SuperAdminRoutersPage() {
  await requireSuperAdmin();
  const fleet = await listFleetRouters();
  const attention = fleet.filter((r) => (r.attentionCount ?? 0) > 0).length;
  const wrongClocks = fleet.filter((r) => r.clockWrong).length;
  const notUpgraded = fleet.filter((r) => r.status === "online" && !r.scriptsCurrent).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Routers"
        description={`${fleet.length} routers. ${attention} needing attention, ${wrongClocks} with a wrong clock, ${notUpgraded} online but not yet upgraded.`}
      />
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>As of each router&apos;s last check</SurfaceCardTitle>
          <SurfaceCardDescription>
            Updated every 15 minutes by router-health. Skew is the router&apos;s clock minus ours.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Business</TableHead>
                <TableHead>Router</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Timezone</TableHead>
                <TableHead>Clock</TableHead>
                <TableHead>Expiry scripts</TableHead>
                <TableHead>Needs attention</TableHead>
                <TableHead>Checked</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fleet.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{r.tenantName}</TableCell>
                  <TableCell>{r.name}</TableCell>
                  <TableCell>
                    <Badge variant={r.status === "online" ? "secondary" : "destructive"}>{r.status}</Badge>
                  </TableCell>
                  <TableCell>{offsetLabel(r.offsetMinutes)}</TableCell>
                  <TableCell>
                    {r.clockWrong ? (
                      <Badge variant="destructive">{skewLabel(r.skewSeconds)} out</Badge>
                    ) : (
                      skewLabel(r.skewSeconds)
                    )}
                  </TableCell>
                  <TableCell>
                    {r.scriptsCurrent ? "Current" : <Badge variant="outline">Not yet</Badge>}
                  </TableCell>
                  <TableCell>
                    {(r.attentionCount ?? 0) > 0 ? (
                      <Link
                        className="underline"
                        href={tenantUrl(
                          r.tenantSlug,
                          r.locationId ? `/admin/users?location=${encodeURIComponent(r.locationId)}&status=attention` : "/admin/users"
                        )}
                      >
                        {r.attentionCount} since {formatDate(r.attentionSince)}
                      </Link>
                    ) : r.attentionCount === null ? (
                      "-"
                    ) : (
                      "0"
                    )}
                  </TableCell>
                  <TableCell>{formatDate(r.clockCheckedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
}
