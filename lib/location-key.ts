/**
 * A location's public key: its name as it appears in links.
 *
 * It travels in the router's portal redirect (`?location=`), in the
 * storefront's location links and in anything a tenant prints. So it is
 * set once, when the location is created, and **never changes on rename**:
 * a QR code on a wall cannot be reprinted by a database update.
 *
 * Unique per tenant, not globally: it is always read under a tenant's own
 * host. Built the same way as the backfill in
 * `drizzle/0019_location_public_key.sql`, which must stay in step.
 */

import type { Location } from "@/types/schemas";

const MAX_LENGTH = 40;

export function locationKeyBase(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_LENGTH)
    .replace(/^-+|-+$/g, "");
  return base || "location";
}

/**
 * The first free key for `name` among `taken`: the bare base, then `-2`,
 * `-3`. The caller reads `taken` inside the create's transaction, behind
 * the per-tenant capacity lock, so two creates cannot pick the same one.
 */
export function uniqueLocationKey(name: string, taken: Iterable<string | null>): string {
  const used = new Set<string>();
  for (const key of taken) if (key) used.add(key);
  const base = locationKeyBase(name);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * The key a link uses for this location. The id stands in for a row made by
 * a build from before keys existed (only possible between the migration and
 * the deploy); `findLocationByKey` accepts either, so such a link still works
 * after the key is filled in.
 */
export function locationLinkKey(location: Pick<Location, "id" | "publicKey">): string {
  return location.publicKey || location.id;
}

export function findLocationByKey<T extends Pick<Location, "id" | "publicKey">>(
  locations: T[],
  key: string | null | undefined
): T | null {
  if (!key) return null;
  const wanted = key.trim().toLowerCase();
  return (
    locations.find((l) => l.publicKey === wanted) ??
    locations.find((l) => l.id === key.trim()) ??
    null
  );
}
