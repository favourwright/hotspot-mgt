import { NextRequest } from "next/server";

import { getTenant } from "@/lib/tenant-context";
import { buildPortalShim, tenantPortalUrl } from "@/lib/hotspot-portal";

/**
 * Serves the `login.html` shim a router installs for a tenant.
 *
 * Public and unauthenticated on purpose: the consumer is `/tool/fetch` on a
 * MikroTik, which can't carry a bearer token. Nothing sensitive is exposed
 * -- the response is a redirect stub built from the tenant's public slug,
 * and the slug is already in every portal URL.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;

  const tenant = await getTenant(slug);
  if (!tenant) {
    return new Response("Unknown portal", { status: 404 });
  }

  const portalUrl = tenantPortalUrl(tenant.slug);
  if (!portalUrl) {
    return new Response("App URL not configured", { status: 500 });
  }

  // The location the install asked for, passed through as given: it only
  // picks which plans the portal shows, and the portal checks it against
  // the tenant's own locations (lib/selling-location.ts).
  const location = request.nextUrl.searchParams.get("location");

  return new Response(buildPortalShim(portalUrl, location), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // The router re-fetches this on every install; a stale cached copy
      // would silently pin a tenant to an old portal URL.
      "Cache-Control": "no-store",
    },
  });
}
