/**
 * Where a new account was made: which business, which venue, which way in.
 *
 * Attribution only. Customers stay the platform's, usable at every business;
 * nothing that bills or counts customers (`customers`, the customer limit,
 * overflow) reads this, and nothing should.
 *
 * Recorded by /api/auth/signup alone. The sign-in route and lib/session.ts
 * also make profiles, but for a login that already existed and was made
 * somewhere else, so the request in front of them says nothing about where
 * the person signed up. Better no value than a wrong one.
 *
 * Read from the page the signup form was on, as the form reports it: its
 * host (a tenant subdomain names the business) and the `?next=` it will
 * return to (a captive portal path carries the venue's `location` key). The
 * form's report is not trusted for anything but this; a forged one only
 * mislabels the forger's own account.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, tenants } from "@/lib/db-schema";
import { tenantSlugFromHost } from "@/lib/app-host";

export const SIGNUP_CHANNELS = ["portal", "storefront", "platform"] as const;
export type SignupChannel = (typeof SIGNUP_CHANNELS)[number];

export interface SignupOrigin {
  tenantId: string | null;
  locationId: string | null;
  channel: SignupChannel;
}

const PLATFORM: SignupOrigin = { tenantId: null, locationId: null, channel: "platform" };

/**
 * Where an address points, as host and path: a tenant subdomain, or the
 * path form `/{slug}/...` the apex and localhost use.
 */
export function parseSignupPage(input: {
  host: string | null;
  next: string | null;
}): { slug: string; path: string; locationKey: string | null } | null {
  if (!input.host) return null;
  let url: URL;
  try {
    url = new URL(input.next || "/", `https://${input.host}`);
  } catch {
    return null;
  }

  const fromHost = tenantSlugFromHost(url.host);
  if (fromHost) return { slug: fromHost, path: url.pathname, locationKey: url.searchParams.get("location") };

  const [first, ...rest] = url.pathname.split("/").filter(Boolean);
  if (!first) return null;
  return { slug: first, path: `/${rest.join("/")}`, locationKey: url.searchParams.get("location") };
}

export function channelOf(path: string): Exclude<SignupChannel, "platform"> {
  return path === "/portal" || path.startsWith("/portal/") ? "portal" : "storefront";
}

/**
 * Never throws: a signup is never refused, or slowed by an error, over its
 * attribution. Anything it cannot place is "platform" with no business.
 */
export async function resolveSignupOrigin(input: { host: string | null; next: string | null }): Promise<SignupOrigin> {
  try {
    const page = parseSignupPage(input);
    if (!page) return PLATFORM;

    // The path form's first segment is only a business if one has that
    // slug: `/onboarding` and `/superadmin` are not.
    const [tenant] = await db().select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, page.slug));
    if (!tenant) return PLATFORM;

    const channel = channelOf(page.path);
    let locationId: string | null = null;
    if (channel === "portal" && page.locationKey) {
      const [location] = await db()
        .select({ id: locations.id })
        .from(locations)
        .where(and(eq(locations.tenantId, tenant.id), eq(locations.publicKey, page.locationKey)));
      locationId = location?.id ?? null;
    }
    return { tenantId: tenant.id, locationId, channel };
  } catch (error) {
    console.warn(`[signup] could not place the signup's origin: ${String(error)}`);
    return PLATFORM;
  }
}
