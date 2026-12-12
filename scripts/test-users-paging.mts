/**
 * Walks every page of /superadmin/users and compares it with one raw read of
 * the same filter: the only thing that proves a cursor works
 * (docs/architecture.md, "The cursor, and two traps"). Also checks that the
 * filtered count agrees with the rows, and that the overview and one
 * account's detail load.
 *
 * Read-only, so either target is safe:
 *
 *   npm run test:users-paging -- --target staging
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

const target = targetFromArgs();
loadScriptEnv();
pointAtTarget(target);

const { desc, eq, inArray } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { users } = await import("../lib/db-schema");
const { byteOrder } = await import("../lib/db-rows");
const { countUsers, decodeCursor, getPlatformUser, getUsersOverview, queryUsers, USER_SEGMENTS } = await import(
  "../lib/platform-users"
);
type Filters = Parameters<typeof queryUsers>[0]["filters"];
type Sort = NonNullable<Parameters<typeof queryUsers>[0]["sort"]>;

let failures = 0;
const fail = (message: string) => {
  failures++;
  console.error(`FAIL ${message}`);
};

// A small page so even staging's handful of accounts spans several.
const PAGE = 3;

async function walk(label: string, filters: Filters, expected?: string[], sort: Sort = "newest") {
  const seen: string[] = [];
  const times: Array<number | null> = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const page = await queryUsers({ filters, sort, cursor, pageSize: PAGE });
    seen.push(...page.users.map((u) => u.uid));
    const seenSort = sort === "last-seen" || sort === "least-seen";
    times.push(...page.users.map((u) => (seenSort ? u.lastSeenAt : u.createdAt)?.getTime() ?? null));
    if (!page.nextCursor) break;
    if (!decodeCursor(page.nextCursor)) fail(`${label}: cursor ${page.nextCursor} does not decode`);
    cursor = page.nextCursor;
  }
  if (new Set(seen).size !== seen.length) fail(`${label}: a row appeared on two pages`);
  // The order itself, independent of any query: dated rows in the sort's
  // direction, then (the "seen" orders) every undated row after them.
  for (let i = 1; i < times.length; i++) {
    const [a, b] = [times[i - 1], times[i]];
    const bad =
      sort === "last-seen" ? (a === null && b !== null) || (a !== null && b !== null && b > a)
      : sort === "least-seen" ? (a === null && b !== null) || (a !== null && b !== null && b < a)
      : sort === "oldest" ? a! > b!
      : a! < b!;
    if (bad) {
      fail(`${label}: row ${i} is out of ${sort} order`);
      break;
    }
  }
  if (expected && seen.join() !== expected.join()) {
    fail(`${label}: pages gave ${seen.length} rows, the raw read ${expected.length}, or a different order`);
  }
  const counted = await countUsers(filters);
  if (counted !== seen.length) fail(`${label}: count says ${counted}, pages gave ${seen.length}`);
  console.log(`${failures ? "    " : "ok  "}${label}: ${seen.length} rows`);
  return seen;
}

const none: Filters = { role: null, segment: null, search: null };

// Unfiltered, and by role, against a raw read in the same order.
const raw = async (roles?: string[]) =>
  (
    await db()
      .select({ uid: users.uid })
      .from(users)
      .where(roles ? inArray(users.role, roles) : undefined)
      .orderBy(desc(users.createdAt), desc(byteOrder(users.uid)))
  ).map((r) => r.uid);

const all = await walk("all", none, await raw());
await walk("owners", { ...none, role: "owner" }, await raw(["owner", "admin"]));
await walk("customers", { ...none, role: "customer" }, await raw(["customer"]));

// "Joined via" pages cleanly for every business that has signups recorded.
const { isNotNull } = await import("drizzle-orm");
const via = await db().selectDistinct({ id: users.signupTenantId }).from(users).where(isNotNull(users.signupTenantId));
for (const { id } of via) await walk(`joined via ${id}`, { ...none, joinedVia: id });

// Every sort pages through the same set of accounts, in its own order.
const allSet = [...all].sort().join();
for (const sort of ["oldest", "last-seen", "least-seen"] as const) {
  const got = await walk(`sort ${sort}`, none, undefined, sort);
  if ([...got].sort().join() !== allSet) fail(`sort ${sort}: a different set of accounts than newest`);
}
await walk("sort last-seen, customers", { ...none, role: "customer" }, undefined, "last-seen");

// Every segment pages cleanly and agrees with its own count.
for (const segment of USER_SEGMENTS) await walk(`segment ${segment}`, { ...none, segment });

// Search: a prefix of a real address finds it; a uid finds exactly that one.
if (all.length > 0) {
  const [first] = await db().select({ uid: users.uid, email: users.email }).from(users).where(eq(users.uid, all[0]));
  const prefix = first.email.slice(0, 3).toUpperCase();
  const found = await walk(`search "${prefix}"`, { ...none, search: prefix });
  if (!found.includes(first.uid)) fail(`search by prefix "${prefix}" missed ${first.email}`);
  const byUid = await walk("search by uid", { ...none, search: first.uid });
  if (byUid.join() !== first.uid) fail("search by uid did not return exactly that account");
  const wild = await walk('search "%"', { ...none, search: "%" });
  if (wild.length > 0) fail("a literal % in the search matched as a wildcard");

  const detail = await getPlatformUser(first.uid);
  if (!detail || detail.email !== first.email) fail("detail did not load for an existing account");
  else console.log(`ok  detail: ${detail.signInMethods.join(", ") || "no sign-in method"}, ${detail.purchases.count} purchases`);
}
if ((await getPlatformUser("zz-no-such-account")) !== null) fail("detail for an unknown uid was not null");

const overview = await getUsersOverview();
const { summary, funnel, signups } = overview;
if (summary.total !== all.length) fail(`summary total ${summary.total}, list ${all.length}`);
if (summary.owners + summary.customers + summary.superadmins !== summary.total) fail("roles do not add up to the total");
if (signups.length !== 90) fail(`expected 90 signup days, got ${signups.length}`);
if (funnel.noRouter + funnel.noLocation + funnel.noSale + funnel.selling !== funnel.tenants) {
  fail("the setup stages do not add up to every business");
}
// Each stage's "show" lists that stage's owners: one owner per business.
for (const [segment, n] of [["no-router", funnel.noRouter], ["no-location", funnel.noLocation], ["no-sale", funnel.noSale]] as const) {
  const listed = await countUsers({ role: null, segment, search: "" });
  if (listed !== n) fail(`stage ${segment}: card says ${n}, the list shows ${listed}`);
}
console.log(
  `ok  overview: ${summary.total} accounts, businesses ${funnel.tenants}: ${funnel.selling} selling, ${funnel.noSale}/${funnel.noLocation}/${funnel.noRouter} stalled`,
);

console.log(failures ? `\n${failures} failure(s)` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
