import { createDocCache } from "@/lib/doc-cache";
import { getActiveSessions } from "@/lib/mikrotik";

/**
 * One router read per location per 10 seconds, however many people watch.
 *
 * The users page polls active sessions every 15s per open tab. Without this,
 * an owner with two tabs and a staff member on a third cost the router three
 * reads every 15s; with it, the router sees at most one per window, and
 * concurrent misses share one call (`createDocCache`'s in-flight collapse).
 * Same idea as `lib/hotspot-counts.ts`'s 30 seconds, kept shorter because
 * this list is the one people watch for someone joining.
 *
 * `fetchedAt` is when the router answered, not when this was served, so the
 * page's "updated 8s ago" stays true. Unreachable answers are cached too:
 * a dead router is exactly the one that should not be asked again at once.
 *
 * Disconnect invalidates its location, so the list shows the device gone on
 * the next fetch rather than up to 10 seconds later.
 */
const TTL_MS = 10 * 1000;

type SessionsResult = Awaited<ReturnType<typeof getActiveSessions>> & {
  fetchedAt: string;
};

const cache = createDocCache<SessionsResult>(TTL_MS);

const key = (tenantId: string, locationId: string) => `${tenantId}:${locationId}`;

export function getCachedActiveSessions(
  tenantId: string,
  locationId: string,
  config: Parameters<typeof getActiveSessions>[0]
): Promise<SessionsResult> {
  return cache.get(key(tenantId, locationId), async () => ({
    ...(await getActiveSessions(config)),
    fetchedAt: new Date().toISOString(),
  }));
}

export function invalidateActiveSessions(tenantId: string, locationId: string) {
  cache.invalidate(key(tenantId, locationId));
}
