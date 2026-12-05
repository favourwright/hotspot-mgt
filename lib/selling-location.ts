/**
 * Which location a public page is selling for. The one place that decides.
 *
 * A plan belongs to exactly one location and a voucher works only on that
 * location's router. So every page that sells must know the location
 * before it shows a single plan; a list mixing locations sold one router's
 * vouchers to people standing on another's wifi (starlinkkonnect,
 * 2026-12-05: a device on "Graceland" was offered the main router's plans,
 * and buying one would have put the voucher on a router it could not reach).
 *
 * Two entry points, trusted differently:
 *
 *  - **portal**: the visitor is on a router's wifi and its redirect says
 *    which location (`?location=`, written into the router's `login.html`
 *    by lib/hotspot-portal.ts). That is the only answer. A key that names no
 *    selling location never falls back to another one, because "the other
 *    location" is exactly the wrong router.
 *  - **storefront**: the tenant's own link, opened anywhere. The link may
 *    name a location; otherwise the visitor's last choice (a cookie on the
 *    tenant's host); otherwise the only one; otherwise we ask.
 *
 * A location is offered only while it is active and has an active plan.
 */

import { getTenantLocations } from "@/lib/firestore-helpers";
import { getCachedActivePlans } from "@/lib/plans-cache";
import { findLocationByKey, locationLinkKey } from "@/lib/location-key";
import type { Location, Plan } from "@/types/schemas";

/** What a page needs to show a location: plain values, safe for a client. */
export interface LocationChoice {
  id: string;
  key: string;
  name: string;
  planCount: number;
  /** The cheapest plan's price, in naira. */
  fromPrice: number;
}

export type SellingLocation =
  | {
      kind: "known";
      location: LocationChoice;
      plans: Plan[];
      /** Every selling location, for the storefront's switcher. */
      choices: LocationChoice[];
    }
  | {
      kind: "choose";
      choices: LocationChoice[];
      /** Set when a link named a location that is not selling. */
      notice: "unavailable" | null;
    }
  /**
   * Portal only: the router named a location with nothing on sale (no
   * active plan, switched off, or gone). Never answered with another
   * location's plans. `name` is null when the key matches no location.
   */
  | { kind: "not-selling"; name: string | null }
  /** No location sells anything. */
  | { kind: "empty" };

export function toChoice(location: Location, plans: Plan[]): LocationChoice {
  return {
    id: location.id,
    key: locationLinkKey(location),
    name: location.name,
    planCount: plans.length,
    fromPrice: Math.min(...plans.map((p) => p.price)),
  };
}

/**
 * The pure decision, over data already read. Exported for the test;
 * pages call `resolveSellingLocation`.
 */
export function decideSellingLocation(args: {
  mode: "portal" | "storefront";
  locations: Location[];
  plans: Plan[];
  requestedKey: string | null;
  rememberedKey?: string | null;
}): SellingLocation {
  const { mode, plans } = args;

  // Oldest first: a tenant's first location is usually their main one, and
  // the picker should not reshuffle when a new one is added.
  const active = args.locations
    .filter((l) => l.active)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));

  const plansAt = new Map<string, Plan[]>();
  for (const plan of plans) {
    if (!plan.active) continue;
    const list = plansAt.get(plan.locationId) ?? [];
    list.push(plan);
    plansAt.set(plan.locationId, list);
  }

  const selling = active.filter((l) => plansAt.has(l.id));
  const choices = selling.map((l) => toChoice(l, plansAt.get(l.id)!));
  if (selling.length === 0) return { kind: "empty" };

  const known = (location: Location): SellingLocation => ({
    kind: "known",
    location: choices.find((c) => c.id === location.id)!,
    plans: plansAt.get(location.id)!,
    choices,
  });

  if (args.requestedKey) {
    const found = findLocationByKey(selling, args.requestedKey);
    if (found) return known(found);

    if (mode === "portal") {
      // The router named itself, and it is not a selling location: say so,
      // never offer another router's plans. A switched-off location keeps
      // its portal on the router, which is how starlinkkonnect's "Grace"
      // would have sold WashingtonLodge's plans on its own wifi.
      const named = findLocationByKey(args.locations, args.requestedKey);
      return { kind: "not-selling", name: named?.name ?? null };
    }
    // A stale storefront link with only one place to buy: just open it.
    // A one-card "choose" step would be a question with one answer.
    if (selling.length === 1) return known(selling[0]);
    return { kind: "choose", choices, notice: "unavailable" };
  }

  if (mode === "storefront") {
    const remembered = findLocationByKey(selling, args.rememberedKey);
    if (remembered) return known(remembered);
  }

  // Only one place it could be. On the portal that means one location at
  // all, active or not: a router not yet sent its key may be the one that
  // is switched off or has nothing on sale, and still has our portal.
  const onlyOne = mode === "portal" ? args.locations.length === 1 : selling.length === 1;
  if (onlyOne) return known(selling[0]);

  return { kind: "choose", choices, notice: null };
}

export async function resolveSellingLocation(args: {
  tenantId: string;
  mode: "portal" | "storefront";
  requestedKey: string | null;
  rememberedKey?: string | null;
}): Promise<SellingLocation> {
  const [locations, plans] = await Promise.all([
    // Inactive ones too: a switched-off location's router can still send
    // visitors to the portal, and must be recognised as itself.
    getTenantLocations(args.tenantId),
    // Cached per tenant: this runs for every visitor.
    getCachedActivePlans(args.tenantId),
  ]);
  return decideSellingLocation({ ...args, locations, plans });
}

/**
 * Whether location means anything to this tenant's customers: true only
 * when two or more locations are selling. With one, the business's name
 * already says where, and a location name (often the owner's own label for
 * a router) is noise; so the portal's "Connected at" chip and a voucher's
 * "Works at" appear only past one. Read against the current locations, so
 * a tenant who adds a second one shows it from then on, old vouchers too.
 */
export function locationMatters(selling: SellingLocation): boolean {
  if (selling.kind === "known") return selling.choices.length > 1;
  return selling.kind === "choose";
}

export async function sellsAtSeveralLocations(tenantId: string): Promise<boolean> {
  return locationMatters(
    await resolveSellingLocation({ tenantId, mode: "storefront", requestedKey: null })
  );
}
