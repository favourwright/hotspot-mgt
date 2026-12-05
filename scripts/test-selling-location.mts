/**
 * Which location a public page sells for (lib/selling-location.ts), and the
 * link keys it reads (lib/location-key.ts). No database: the decision is
 * pure over the locations and plans it is given.
 *
 *   npm run test:selling-location
 *
 * The case that matters most is the one this exists for: a captive-portal
 * visitor on one router must never be offered another router's plans,
 * whatever the redirect did or did not say.
 */
import { decideSellingLocation, locationMatters } from "../lib/selling-location";
import { findLocationByKey, locationKeyBase, uniqueLocationKey } from "../lib/location-key";
import type { Location, Plan } from "../types/schemas";

let failed = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${detail}`}`);
}

function location(id: string, name: string, publicKey: string | null, day: number, active = true): Location {
  return { id, name, publicKey, routerId: `r-${id}`, active, createdAt: new Date(2026, 0, day) } as Location;
}
function plan(id: string, locationId: string, price: number, active = true): Plan {
  return { id, locationId, price, active, name: id } as Plan;
}

const main = location("loc-main", "Main Hall", "main-hall", 1);
const grace = location("loc-grace", "Graceland", "graceland", 2);
const quiet = location("loc-quiet", "Annex", "annex", 3);
const closed = location("loc-closed", "Old Shop", "old-shop", 4, false);
const plans = [
  plan("m1", main.id, 50000),
  plan("m2", main.id, 20000),
  plan("g1", grace.id, 50000),
  plan("x1", closed.id, 100),
  plan("off", grace.id, 1, false),
];
const all = [quiet, grace, closed, main];

// ------------------------------------------------ keys

check("key base lowercases and hyphenates", locationKeyBase("  Grace Land #2 ") === "grace-land-2");
check("key base never empty", locationKeyBase("!!!") === "location");
check("key base caps at 40", locationKeyBase("a".repeat(60)).length === 40);
check("a taken key gets -2", uniqueLocationKey("Graceland", ["graceland"]) === "graceland-2");
check("then -3", uniqueLocationKey("Graceland", ["graceland", "graceland-2", null]) === "graceland-3");
check("key lookup ignores case", findLocationByKey(all, "GraceLand")?.id === grace.id);
check("a row without a key is found by id", findLocationByKey([location("x", "X", null, 1)], "x")?.id === "x");
check("no key finds nothing", findLocationByKey(all, null) === null);

// ------------------------------------------------ portal

const portal = (requestedKey: string | null, locations = all) =>
  decideSellingLocation({ mode: "portal", locations, plans, requestedKey });

{
  const r = portal("graceland");
  check(
    "portal: the router's location shows only its own plans",
    r.kind === "known" && r.location.id === grace.id && r.plans.map((p) => p.id).join() === "g1",
    JSON.stringify(r)
  );
}
{
  const r = portal("annex");
  check("portal: a location with nothing on sale says so, not another's plans", r.kind === "not-selling" && r.name === "Annex", r.kind);
}
{
  const r = portal("nowhere");
  check("portal: an unknown key never offers other locations", r.kind === "not-selling" && r.name === null, r.kind);
}
{
  const r = portal("old-shop");
  check(
    "portal: a switched-off location's router says not selling, never another's plans",
    r.kind === "not-selling" && r.name === "Old Shop",
    JSON.stringify(r)
  );
}
{
  // starlinkkonnect on 2026-12-05: "Grace" switched off with its portal
  // still on the Graceland router, WashingtonLodge the only one selling.
  const washington = location("w", "WashingtonLodge", "washingtonlodge", 1);
  const graceOff = location("g", "Grace", "grace", 2, false);
  const sk = [washington, graceOff];
  const skPlans = [plan("daily", "w", 50000), plan("test", "g", 20000, false)];
  const keyed = decideSellingLocation({ mode: "portal", locations: sk, plans: skPlans, requestedKey: "grace" });
  check("starlinkkonnect: Graceland's router shows no plans, not WashingtonLodge's", keyed.kind === "not-selling" && keyed.name === "Grace", JSON.stringify(keyed));
  const unkeyed = decideSellingLocation({ mode: "portal", locations: sk, plans: skPlans, requestedKey: null });
  check("starlinkkonnect: a router not yet sent its key does not assume WashingtonLodge", unkeyed.kind === "choose", unkeyed.kind);
  const own = decideSellingLocation({ mode: "portal", locations: sk, plans: skPlans, requestedKey: "washingtonlodge" });
  check("starlinkkonnect: WashingtonLodge's router shows its plans", own.kind === "known" && own.plans.map((p) => p.id).join() === "daily");
  const store = decideSellingLocation({ mode: "storefront", locations: sk, plans: skPlans, requestedKey: null });
  check("starlinkkonnect: the storefront goes straight to WashingtonLodge", store.kind === "known" && !locationMatters(store));
  const stale = decideSellingLocation({ mode: "storefront", locations: sk, plans: skPlans, requestedKey: "grace" });
  check("starlinkkonnect: an old ?location=grace link opens WashingtonLodge, no one-card step", stale.kind === "known" && stale.location.key === "washingtonlodge", stale.kind);
}
{
  const r = portal(null);
  check("portal: no key with several locations asks, never a mixed list", r.kind === "choose" && r.notice === null, r.kind);
}
{
  // Two active locations, only one selling: a router without its key may
  // be the quiet one, so it must not default to the other.
  const r = portal(null, [main, quiet]);
  check("portal: no key, one of two selling, still asks", r.kind === "choose", r.kind);
}
{
  const r = portal(null, [main]);
  check("portal: no key with one location shows it", r.kind === "known" && r.location.id === main.id, r.kind);
}

// ------------------------------------------------ storefront

const store = (requestedKey: string | null, rememberedKey: string | null = null, locations = all) =>
  decideSellingLocation({ mode: "storefront", locations, plans, requestedKey, rememberedKey });

{
  const r = store(null);
  check(
    "storefront: several selling locations asks, oldest first, only selling ones",
    r.kind === "choose" && r.choices.map((c) => c.key).join() === "main-hall,graceland",
    JSON.stringify(r)
  );
  check(
    "storefront: choices carry count and cheapest price",
    r.kind === "choose" && r.choices[0].planCount === 2 && r.choices[0].fromPrice === 20000
  );
}
{
  const r = store("graceland");
  check("storefront: a link picks its location", r.kind === "known" && r.location.id === grace.id);
  check("storefront: the switcher lists every selling location", r.kind === "known" && r.choices.length === 2);
}
{
  const r = store(null, "graceland");
  check("storefront: the remembered choice is used", r.kind === "known" && r.location.id === grace.id);
}
{
  const r = store("main-hall", "graceland");
  check("storefront: a link beats the remembered choice", r.kind === "known" && r.location.id === main.id);
}
{
  const r = store(null, "old-shop");
  check("storefront: a stale remembered choice is ignored", r.kind === "choose" && r.notice === null, r.kind);
}
{
  const r = store("annex");
  check("storefront: a link to a location not selling asks, with a notice", r.kind === "choose" && r.notice === "unavailable");
}
{
  const r = store(null, null, [main, quiet]);
  check("storefront: one selling location skips the question", r.kind === "known" && r.location.id === main.id, r.kind);
}
{
  const r = store(null, null, [quiet]);
  check("storefront: nothing on sale anywhere is empty", r.kind === "empty", r.kind);
}

// ------------------------------------------------ when location is shown at all

check("location matters with two selling locations", locationMatters(store("graceland")));
check("location matters on the location step", locationMatters(store(null)));
check(
  "location does not matter with one selling location (portal chip, Works at hidden)",
  !locationMatters(portal(null, [main])) && !locationMatters(store(null, null, [main, quiet]))
);
check("location does not matter with nothing on sale", !locationMatters(store(null, null, [quiet])));

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
