/**
 * Simultaneous creates against a limit, on Postgres: what only real
 * concurrent connections can show, so it runs against staging (PGlite has one
 * connection). Everything it makes is under throwaway `zz-race-` ids and is
 * deleted at the end, pass or fail.
 *
 *   npm run test:capacity-race-sql -- --target staging
 *
 * Covers: maxRouters, one location per router, a router delete racing a
 * location create, a WireGuard peer claimed by one router only, who may
 * test a tunnel address, the one decision hook, the active API key cap, the
 * webhook endpoint cap, an event recorded once, a delivery claimed once, a
 * customer-link state used once, a router's unused-code room across
 * simultaneous batches, and one signup per slug. It sets staging's platform
 * config for the batch case and puts it back after.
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
const { apiKeys, billingPlans, creditLedger, credits, customerLinks, generatedCodes, generationUsage, hookLinkStates, hooks, locations, plans, routers, tenants, voucherBatches, webhookDeliveries, webhookEndpoints, webhookEvents, wgPeers } =
  await import("../lib/db-schema");
const { isUniqueViolation, newId } = await import("../lib/db-rows");
const { getPlatformConfig, setPlatformConfig } = await import("../lib/platform-config");
const { createBatch } = await import("../lib/voucher-generation");
const { createWithinCapacity, CapacityError } = await import("../lib/tenant-capacity");
const { planLimitCheck } = await import("../lib/plan-resource-limit-check");
const { readPeerForClaim, peerId, assertTunnelAddressOwned } = await import("../lib/wg-peers");
const { createApiKey, MAX_ACTIVE_KEYS } = await import("../lib/api-keys");
const { emitWebhookEvent, attemptDelivery, listTenantEndpoints, MAX_ENDPOINTS } = await import("../lib/webhooks");
const { createLinkState, completeLink } = await import("../lib/hook-links");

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
    (r) => r.status === "rejected" && !(r.reason instanceof CapacityError) && !/tunnel already belongs|router already holds/.test(String(r.reason))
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

const savedConfig = await getPlatformConfig();
const genTenant = `${run}-g`;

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
        createWithinCapacity({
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
        createWithinCapacity({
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
        return createWithinCapacity({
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

  /* ------------------------------------------------ one hook */
  {
    const r = await settle(
      Array.from({ length: N }, () => () =>
        createWithinCapacity({
          tenantId,
          resource: "hooks",
          checks: [{ counted: { table: hooks, where: eq(hooks.tenantId, tenantId) }, allowed: 1, fullMessage: "full" }],
          write: (tx) =>
            tx.insert(hooks).values({
              id: newId(), tenantId, name: "h", event: "purchase.check", url: "https://example.invalid/",
              secretCiphertext: "x", secretKeyVersion: 1, timeoutMs: 3000, failStrategy: "block", active: false, createdBy: "u",
            }),
        })
      )
    );
    const n = (await db().select({ n: count() }).from(hooks).where(eq(hooks.tenantId, tenantId)))[0].n;
    check("one decision hook under a race", n === 1 && r.unexpected.length === 0, `count ${n}; ${r.unexpected.join("; ")}`);
  }

  /* ------------------------------------------------ active API keys */
  {
    const r = await settle(
      Array.from({ length: 25 }, (_, i) => () =>
        createApiKey({ tenantId, name: `k${i}`, scopes: ["vouchers:read"] as never, createdBy: "u" })
      )
    );
    const n = (await db().select({ n: count() }).from(apiKeys).where(eq(apiKeys.tenantId, tenantId)))[0].n;
    check("active keys stop at the cap under a race", n === MAX_ACTIVE_KEYS && r.ok === MAX_ACTIVE_KEYS, `count ${n}`);
    check("keys over the cap are refused as full", r.unexpected.length === 0, r.unexpected.join("; "));
  }

  /* ------------------------------------------------ webhook endpoints */
  {
    const r = await settle(
      Array.from({ length: N }, () => () =>
        createWithinCapacity({
          tenantId,
          resource: "webhookEndpoints",
          checks: [{ counted: { table: webhookEndpoints, where: eq(webhookEndpoints.tenantId, tenantId) }, allowed: MAX_ENDPOINTS, fullMessage: "full" }],
          write: (tx) =>
            tx.insert(webhookEndpoints).values({
              id: newId(), tenantId, url: "https://example.invalid/", events: [], secretCiphertext: "x", secretKeyVersion: 1,
              // Off, so nothing here ever sends.
              active: false,
            }),
        })
      )
    );
    const n = (await db().select({ n: count() }).from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId)))[0].n;
    check("webhook endpoints stop at the cap under a race", n === MAX_ENDPOINTS && r.unexpected.length === 0, `count ${n}`);
  }

  /* ------------------------------------------------ an event once, a delivery once */
  {
    const [endpoint] = await listTenantEndpoints(tenantId);
    const deps = {
      // As if active, so the event is recorded; the stored row is off, so an
      // attempt cancels instead of sending.
      loadEndpoints: async () => [{ ...endpoint, active: true }],
      hasAccess: async () => true,
      defer: () => {},
    };
    const event = { tenantId, type: "voucher.issued" as const, subjectId: `${run}-v`, data: { ok: true } };
    const emitted = await Promise.all([emitWebhookEvent(event, deps), emitWebhookEvent(event, deps), emitWebhookEvent(event, deps)]);
    check("the same event emitted three times at once is recorded once", emitted.filter((e) => e.deliveries === 1).length === 1,
      emitted.map((e) => e.deliveries).join(","));
    const deliveryId = `${emitted[0].eventId}_${endpoint.id}`;
    const attempts = await Promise.all(Array.from({ length: 5 }, () => attemptDelivery(deliveryId)));
    check("a delivery attempted five times at once is claimed once", attempts.filter((a) => a.status !== "skipped").length === 1,
      attempts.map((a) => a.status).join(","));
    await db().delete(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenantId));
    await db().delete(webhookEvents).where(eq(webhookEvents.tenantId, tenantId));
  }

  /* ------------------------------------------------ a link state once */
  {
    const [hook] = await db().select({ id: hooks.id }).from(hooks).where(eq(hooks.tenantId, tenantId));
    const state = await createLinkState({ tenantId, hookId: hook.id, uid: `${run}-u`, returnTo: "/" });
    const done = await Promise.all(
      ["a", "b", "c"].map((x) => completeLink({ state, uid: `${run}-u`, externalId: `ext-${x}` }))
    );
    check("a link state completed three times at once is used once", done.filter((d) => d.ok).length === 1,
      done.map((d) => (d.ok ? "ok" : d.problem)).join(","));
    await db().delete(hookLinkStates).where(eq(hookLinkStates.state, state));
  }

  /* ------------------------------------- unused codes per router, across batches */
  {
    await setPlatformConfig({
      ...savedConfig,
      voucherGeneration: { ...savedConfig.voucherGeneration, maxBatchSize: 100, maxUnusedPerRouter: 150 },
    });
    await db().insert(tenants).values(tenantRow(genTenant));
    const r1 = router(genTenant, { name: "r1" });
    await db().insert(routers).values(r1);
    await db().insert(locations).values({ id: `${run}-l1`, tenantId: genTenant, name: "l1", routerId: r1.id, active: true } as typeof locations.$inferInsert);
    await db().insert(plans).values({
      id: `${run}-p1`, tenantId: genTenant, locationId: `${run}-l1`, locationName: "l1", name: "Day", price: 50000,
      duration: "1d", routerDurationValue: 1, routerDurationUnit: "d", mikrotikProfile: "day", active: true,
    } as typeof plans.$inferInsert);
    const r = await settle(
      Array.from({ length: 3 }, (_, i) => () =>
        createBatch({
          tenantId: genTenant,
          createdBy: { uid: "u", email: null },
          locationId: `${run}-l1`,
          planId: `${run}-p1`,
          count: 100,
          requestId: `${run}-batch-${i}`,
        })
      )
    );
    const made = (await db().select({ n: count() }).from(voucherBatches).where(eq(voucherBatches.tenantId, genTenant)))[0].n;
    check("unused-code room holds across simultaneous batches", made === 1 && r.ok === 1, `batches ${made}, ok ${r.ok}`);
    check("the others are refused as router-full", r.unexpected.length === 0, r.unexpected.join("; "));
  }

  /* --------------------------------------------------- one signup per slug */
  {
    const slug = `${run}-slug`;
    const results = await Promise.allSettled(
      ["s1", "s2"].map((x) =>
        db().transaction(async (tx) => {
          await tx.insert(tenants).values({ ...tenantRow(`${run}-${x}`), slug });
        })
      )
    );
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    check("a slug lets one signup through", rejected.length === 1, `rejected ${rejected.length}`);
    check("and the other fails as a unique violation, which create-tenant maps to 409", isUniqueViolation(rejected[0]?.reason));
    const withSlug = (await db().select({ n: count() }).from(tenants).where(eq(tenants.slug, slug)))[0].n;
    check("and none of the failed transaction is written", withSlug === 1, `tenants ${withSlug}`);
  }
} finally {
  await setPlatformConfig(savedConfig);
  const mine = [tenantId, peerTenant, legacyTenant, genTenant];
  await db().delete(voucherBatches).where(inArray(voucherBatches.tenantId, mine));
  await db().delete(generationUsage).where(inArray(generationUsage.tenantId, mine));
  await db().delete(generatedCodes).where(inArray(generatedCodes.tenantId, mine));
  await db().delete(creditLedger).where(inArray(creditLedger.tenantId, mine));
  await db().delete(credits).where(inArray(credits.tenantId, mine));
  await db().delete(plans).where(inArray(plans.tenantId, mine));
  await db().delete(customerLinks).where(inArray(customerLinks.tenantId, mine));
  await db().delete(apiKeys).where(inArray(apiKeys.tenantId, mine));
  await db().delete(hooks).where(inArray(hooks.tenantId, mine));
  await db().delete(webhookDeliveries).where(inArray(webhookDeliveries.tenantId, mine));
  await db().delete(webhookEvents).where(inArray(webhookEvents.tenantId, mine));
  await db().delete(webhookEndpoints).where(inArray(webhookEndpoints.tenantId, mine));
  await db().delete(wgPeers).where(inArray(wgPeers.tenantId, mine));
  await db().delete(locations).where(inArray(locations.tenantId, mine));
  await db().delete(routers).where(inArray(routers.tenantId, mine));
  await db().delete(tenants).where(like(tenants.id, `${run}-%`));
  await db().delete(billingPlans).where(eq(billingPlans.id, planId));
}

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
