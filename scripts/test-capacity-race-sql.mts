/**
 * Simultaneous creates against a limit, on Postgres: what only real
 * concurrent connections can show, so it runs against staging (PGlite has one
 * connection). Everything it makes is under throwaway `zz-race-` ids and is
 * deleted at the end, pass or fail.
 *
 *   npm run test:capacity-race-sql -- --target staging
 *
 * Covers: maxRouters, one location per router, a router delete racing a
 * location create, a WireGuard peer claimed by one router only, and who may
 * test a tunnel address. The Firestore cases still in test:capacity-race
 * move here as their modules are ported.
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

const target = targetFromArgs();
if (target !== "staging") {
  console.error("This test writes rows; run it against staging only.");
  process.exit(1);
}
loadScriptEnv();
pointAtTarget(target);

const { and, count, eq, inArray, like } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { billingPlans, locations, routers, tenants, wgPeers } = await import("../lib/db-schema");
const { newId } = await import("../lib/db-rows");
const { createWithinCapacitySql, CapacityError } = await import("../lib/tenant-capacity");
const { planLimitCheck } = await import("../lib/plan-resource-limit-check");
const { readPeerForClaim, peerId, assertTunnelAddressOwned } = await import("../lib/wg-peers");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : ` (${detail})`}`);
}

const N = 10;
const run = `zz-race-${Date.now()}`;
const tenantId = `${run}-t`;
const peerTenant = `${run}-p`;
const legacyTenant = `${run}-l`;
const planId = `${run}-plan`;

async function settle<T>(tasks: Array<() => Promise<T>>) {
  const results = await Promise.allSettled(tasks.map((t) => t()));
  const ok = results.filter((r) => r.status === "fulfilled").length;
  const unexpected = results.filter(
    (r) => r.status === "rejected" && !(r.reason instanceof CapacityError) && !/tunnel already belongs/.test(String(r.reason))
  ) as PromiseRejectedResult[];
  return { ok, unexpected: unexpected.map((r) => String(r.reason)) };
}
const tenantRow = (id: string) => ({
  id,
  slug: id,
  businessName: "Race test",
  ownerUid: `${id}-owner`,
  ownerEmail: "race@example.invalid",
  status: "active",
  planId,
  platformFeePercent: 0,
  monthlyFee: 0,
});
const router = (t: string, extra: Partial<typeof routers.$inferInsert> = {}) => ({
  id: newId(),
  tenantId: t,
  name: "r",
  connectionMethod: "direct",
  routerIp: "102.89.1.1",
  status: "online",
  active: true,
  ...extra,
});
const countOf = async (table: typeof routers | typeof locations, where: ReturnType<typeof eq>) =>
  (await db().select({ n: count() }).from(table).where(where))[0].n;

try {
  // A plan that allows one router.
  await db().insert(billingPlans).values({
    id: planId,
    name: "zz race",
    billingModel: "flat",
    limits: { maxLocations: 5, maxRouters: 1, maxCustomers: null, maxGeneratedVouchers: null },
    active: false,
  } as typeof billingPlans.$inferInsert);
  await db().insert(tenants).values([tenantRow(tenantId), tenantRow(peerTenant), tenantRow(legacyTenant)]);

  /* ------------------------------------------------ maxRouters */
  {
    const r = await settle(
      Array.from({ length: N }, () => async () =>
        createWithinCapacitySql({
          tenantId,
          resource: "routers",
          checks: [await planLimitCheck(tenantId, "maxRouters")],
          write: (tx) => tx.insert(routers).values(router(tenantId)),
        })
      )
    );
    const n = await countOf(routers, eq(routers.tenantId, tenantId));
    check("maxRouters: ten at once leave one", n === 1 && r.ok === 1, `count ${n}, ok ${r.ok}`);
    check("maxRouters: the rest are refused as full", r.unexpected.length === 0, r.unexpected.join("; "));
  }

  /* ------------------------------------------------ one location per router */
  const [{ id: routerId }] = await db().select({ id: routers.id }).from(routers).where(eq(routers.tenantId, tenantId));
  {
    const onRouter = and(eq(locations.tenantId, tenantId), eq(locations.routerId, routerId));
    const r = await settle(
      Array.from({ length: N }, () => async () =>
        createWithinCapacitySql({
          tenantId,
          resource: "locations",
          checks: [await planLimitCheck(tenantId, "maxLocations")],
          extra: async (tx) => {
            const [taken] = await tx.select({ id: locations.id }).from(locations).where(onRouter).limit(1);
            if (taken) throw new CapacityError("taken");
          },
          write: (tx) =>
            tx.insert(locations).values({ id: newId(), tenantId, name: "l", routerId, active: true }),
        })
      )
    );
    const n = await countOf(locations, onRouter!);
    check("one location per router under a race", n === 1 && r.ok === 1, `count ${n}`);
  }

  /* ------------------------------------------------ delete vs create */
  {
    // As the routes do it: a location create locks the router row, the
    // delete locks it before checking for locations.
    const spare = router(peerTenant);
    await db().insert(routers).values(spare);
    const routerFor = and(eq(routers.tenantId, peerTenant), eq(routers.id, spare.id));
    const create = () =>
      db().transaction(async (tx) => {
        const [r] = await tx.select({ id: routers.id }).from(routers).where(routerFor).for("update");
        if (!r) return "gone";
        await tx.insert(locations).values({ id: newId(), tenantId: peerTenant, name: "l", routerId: spare.id, active: true });
        return "made";
      });
    const remove = () =>
      db().transaction(async (tx) => {
        await tx.select({ id: routers.id }).from(routers).where(routerFor).for("update");
        const [inUse] = await tx.select({ id: locations.id }).from(locations).where(eq(locations.routerId, spare.id)).limit(1);
        if (inUse) return "in use";
        await tx.delete(routers).where(routerFor);
        return "deleted";
      });
    const outcomes = await Promise.all([create(), remove(), create(), remove()]);
    const routerLeft = (await countOf(routers, routerFor!)) === 1;
    const locs = await countOf(locations, eq(locations.routerId, spare.id));
    check(
      "a router delete racing a location create leaves no orphan",
      routerLeft ? locs >= 1 : locs === 0,
      `${outcomes.join(", ")}; router ${routerLeft ? "kept" : "deleted"}, locations ${locs}`
    );
    await db().delete(locations).where(eq(locations.routerId, spare.id));
    await db().delete(routers).where(routerFor);
  }

  /* ------------------------------------------------ a peer, one router */
  const peerIp = "10.20.0.250";
  const key = (Date.now().toString(36) + "x".repeat(43)).slice(0, 43) + "=";
  {
    await db().insert(wgPeers).values({ id: peerId(key), tenantId: peerTenant, publicKey: key, assignedIp: peerIp });
    await settle(
      Array.from({ length: N }, () => () => {
        const row = router(peerTenant);
        return createWithinCapacitySql({
          tenantId: peerTenant,
          resource: "routers",
          checks: [],
          extra: async (tx) => {
            const peer = await readPeerForClaim(tx, peerTenant, key);
            (row as { claim?: (id: string) => Promise<void> }).claim = peer.claim;
          },
          write: async (tx) => {
            await tx.insert(routers).values(row);
            await (row as { claim?: (id: string) => Promise<void> }).claim!(row.id);
          },
        });
      })
    );
    const n = await countOf(routers, eq(routers.tenantId, peerTenant));
    check("a tunnel is claimed by one router only", n === 1, `count ${n}`);
    const refused = await db()
      .transaction((tx) => readPeerForClaim(tx, "someone-else", key))
      .then(() => false, () => true);
    check("another tenant cannot claim the tunnel", refused);
  }

  /* ------------------------------------------------ who may test an address */
  {
    const owned = (t: string, ip: string) => assertTunnelAddressOwned(t, ip).then(() => true, () => false);
    check("a tunnel address can be tested by its tenant", await owned(peerTenant, peerIp));
    check("but not by another tenant", !(await owned("someone-else", peerIp)));
    check("a public address is anybody's to test", await owned("someone-else", "102.89.1.1"));
    const legacyIp = "10.20.0.251";
    await db().insert(routers).values(router(legacyTenant, { routerIp: legacyIp }));
    check("a router from before the ledger is still its tenant's", await owned(legacyTenant, legacyIp));
    check("and nobody else's", !(await owned("someone-else", legacyIp)));
  }
} finally {
  const mine = [tenantId, peerTenant, legacyTenant];
  await db().delete(wgPeers).where(inArray(wgPeers.tenantId, mine));
  await db().delete(locations).where(inArray(locations.tenantId, mine));
  await db().delete(routers).where(inArray(routers.tenantId, mine));
  await db().delete(tenants).where(like(tenants.id, `${run}-%`));
  await db().delete(billingPlans).where(eq(billingPlans.id, planId));
}

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
