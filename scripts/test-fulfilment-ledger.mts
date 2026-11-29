/**
 * The fulfilment ledger: a sale interrupted at any point is finished by the
 * next caller, exactly once.
 *
 * This is the test for the bug the ledger exists to fix. Fulfilment used to
 * write the payment, then talk to the router; a process that died in
 * between left a paid customer with no voucher, and every later caller
 * reported "already done". Here the runner is stopped after every single
 * side effect in turn, then resumed, and each time the result must be
 * one voucher, one payment, one platform revenue entry, one counter
 * increment, one router user, and the customer's email sent.
 *
 * Everything the runner touches is faked in memory, so this needs no
 * Firestore and no router.
 *
 * Run: npm run test:fulfilment-ledger
 */
import {
  FULFILMENT_LEASE_MS,
  nextLedgerAction,
  runFulfilment,
  type Ledger,
  type LedgerIntent,
  type RunnerDeps,
  type RunnerRouter,
  wantsAutoLogin,
} from "../lib/fulfilment-runner";

let failed = 0;
let total = 0;

function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = String(got) === String(want);
  if (!ok) failed += 1;
  if (!ok) {
    console.log(`FAIL  ${name}`);
    console.log(`      got: ${String(got)}   wanted: ${String(want)}`);
  }
}

const NOW = new Date("2026-10-29T12:00:00.000Z");

/* ------------------------------------------------ the decision table */

const LIVE = new Date(NOW.getTime() + 60_000);
const LAPSED = new Date(NOW.getTime() - 1);

check("started, lease live -> in_progress",
  nextLedgerAction({ state: "started", leaseUntil: LIVE, notifiedAt: null }, NOW), "in_progress");
check("started, lease lapsed -> resume",
  nextLedgerAction({ state: "started", leaseUntil: LAPSED, notifiedAt: null }, NOW), "resume");
check("complete and emailed -> done, whatever the lease",
  nextLedgerAction({ state: "complete", leaseUntil: LAPSED, notifiedAt: NOW }, NOW), "done");
check("complete, emails pending, lease live -> done (holder is sending)",
  nextLedgerAction({ state: "complete", leaseUntil: LIVE, notifiedAt: null }, NOW), "done");
check("complete, emails pending, lease lapsed -> resume (send them)",
  nextLedgerAction({ state: "complete", leaseUntil: LAPSED, notifiedAt: null }, NOW), "resume");
check("lease ending exactly now counts as lapsed",
  nextLedgerAction({ state: "started", leaseUntil: NOW, notifiedAt: null }, NOW), "resume");

/* ------------------------------------------------ the fake world */

interface World {
  ledger: Ledger;
  customerTotal: number;
  customerExists: boolean;
  routerPresent: boolean;
  routerDown: boolean;
  users: Map<string, { password: string; comment: string; patches: number }>;
  vouchers: Map<string, Record<string, unknown>>;
  superseded: string[];
  payments: Map<string, Record<string, unknown>>;
  /** platformRevenue, by entry id. */
  revenue: Map<string, { amountKobo: number; source: string; kind?: string }>;
  emails: string[];
  events: number;
  /** Whether the buyer's device already has a session; null is a failed lookup. */
  deviceOnline: boolean | null;
  logins: number;
}

class Crash extends Error {}

/**
 * Deps over the world. Every call counts as a step; the one numbered
 * `crashAt` throws instead of running, which is a process dying there.
 * The ledger the runner holds is its own copy, as it would be in memory:
 * only `markLedger` and `applyBookkeeping` reach the stored one.
 */
function depsFor(world: World, crashAt: number | null) {
  let steps = 0;
  const step = () => {
    steps += 1;
    if (crashAt !== null && steps === crashAt) throw new Crash(`crash at ${steps}`);
  };

  const router: RunnerRouter = {
    async find(username) {
      step();
      if (world.routerDown) return { success: false, error: "router unreachable" };
      const u = world.users.get(username);
      return { success: true, data: u ? { comment: u.comment } : null };
    },
    async create(user) {
      step();
      if (world.routerDown) return { success: false, error: "router unreachable" };
      if (world.users.has(user.username)) return { success: false, error: "already exists" };
      world.users.set(user.username, { password: user.password, comment: user.comment, patches: 0 });
      return { success: true };
    },
    async revive(username, user) {
      step();
      if (world.routerDown) return { success: false, error: "router unreachable" };
      const u = world.users.get(username);
      if (!u) return { success: false, error: "not found" };
      u.password = user.password;
      u.comment = "vc";
      return { success: true };
    },
    async update(username, patch) {
      step();
      if (world.routerDown) return { success: false, error: "router unreachable" };
      const u = world.users.get(username);
      if (!u) return { success: false, error: "not found" };
      // Absolute, like RouterOS: sending the same patch twice lands the same.
      u.comment = patch.comment;
      u.patches += 1;
      return { success: true };
    },
    async resetCounters() {
      step();
      return { success: true };
    },
    async login() {
      step();
      world.logins += 1;
      return { success: true };
    },
    async deviceOnline() {
      step();
      return world.deviceOnline === null
        ? { success: false, error: "router unreachable" }
        : { success: true, data: world.deviceOnline };
    },
  };

  const deps: RunnerDeps = {
    now: () => NOW,
    async markLedger(patch) {
      step();
      Object.assign(world.ledger, structuredClone(patch));
    },
    async applyBookkeeping() {
      step();
      // One transaction: the flag and the counter move together or not at all.
      if (world.ledger.bookkeepingApplied) return null;
      const newlyActive = !world.customerExists;
      world.customerExists = true;
      world.customerTotal += 1;
      world.ledger.bookkeepingApplied = true;
      return { newlyActive };
    },
    async checkCustomerLimit() {
      step();
    },
    async loadRouter() {
      step();
      return world.routerPresent ? router : null;
    },
    async writeVoucher(id, data) {
      step();
      world.vouchers.set(id, data);
    },
    async supersede(previousId) {
      step();
      if (!world.superseded.includes(previousId)) world.superseded.push(previousId);
    },
    async emitEvents() {
      step();
      world.events += 1;
      return true;
    },
    async createPayment(data, revenue) {
      step();
      // One batch in production: the payment and its revenue entry land
      // together, so they are one step here and cannot be split by a crash.
      const id = world.ledger.reference;
      if (!world.payments.has(id)) world.payments.set(id, data);
      if (revenue) {
        world.revenue.set(revenue.id, {
          amountKobo: revenue.entry.amountKobo,
          source: revenue.entry.source,
          kind: revenue.entry.kind,
        });
      }
    },
    notify: {
      voucherPending: async () => { step(); world.emails.push("pending"); },
      ownerVoucherFailed: async () => { step(); world.emails.push("owner_failed"); },
      voucherReady: async () => { step(); world.emails.push("ready"); },
      voucherRenewed: async () => { step(); world.emails.push("renewed"); },
      ownerVoucherSold: async () => { step(); world.emails.push("owner_sold"); },
    },
  };

  return { deps, steps: () => steps };
}

function baseLedger(intent: LedgerIntent): Ledger {
  return {
    reference: "hs_1761739200000_abcdef12",
    tenantId: "t1",
    tenantPlanId: "starter",
    buyer: { uid: "u1", email: "buyer@example.com" },
    plan: {
      id: "p1",
      name: "Daily",
      duration: "1 day",
      dataLimit: "5GB",
      sharedUsers: "1",
      mikrotikProfile: "daily",
      routerDurationValue: 1,
      routerDurationUnit: "d",
    },
    location: { id: "l1", name: "Main", routerId: "r1" },
    deviceMac: "AA:BB:CC:DD:EE:FF",
    deviceIp: "10.5.50.10",
    payment: {
      amountKobo: 50750,
      payeeReference: "ACCT_1",
      platformShareKobo: 5000,
      tenantShareKobo: 45000,
      hasSplit: true,
      platformFeePercent: 10,
      commissionBasis: "plan",
    },
    intent,
    state: "started",
    leaseUntil: new Date(NOW.getTime() + FULFILMENT_LEASE_MS),
    attempts: 1,
    bookkeepingApplied: false,
    router: null,
    autoLogin: false,
    activatedExpiresAt: null,
    voucherWritten: false,
    paymentWritten: false,
    notifiedAt: null,
  };
}

const MINT: LedgerIntent = { kind: "mint", voucherId: "v-new", username: "k7q2m9xp", password: "k7q2m9xp" };
const REVIVE: LedgerIntent = { kind: "revive", voucherId: "v-new", username: "ada-4821", password: "secret1" };
const EXTEND: LedgerIntent = {
  kind: "extend",
  voucherId: "v-new",
  username: "ada-4821",
  password: "secret1",
  previousVoucherId: "v-old",
  patch: { comment: "nov/05/2026 12:00:00", "limit-bytes-total": "10737418240", profile: "daily" },
  resetCounters: false,
  voucherBase: { userId: "u1", username: "ada-4821", renewalOf: "v-old" },
  expiresAt: new Date("2026-11-05T12:00:00.000Z"),
  modes: { expiry: "extend", data: "carry" },
};

function freshWorld(intent: LedgerIntent, setup?: (w: World) => void): World {
  const world: World = {
    ledger: baseLedger(intent),
    customerTotal: 0,
    customerExists: false,
    routerPresent: true,
    routerDown: false,
    users: new Map(),
    vouchers: new Map(),
    superseded: [],
    payments: new Map(),
    revenue: new Map(),
    emails: [],
    events: 0,
    deviceOnline: false,
    logins: 0,
  };
  setup?.(world);
  return world;
}

/**
 * Crash at step k, then resume from the stored ledger until it completes,
 * for every k up to the length of an uninterrupted run.
 */
async function crashEverywhere(
  label: string,
  intent: LedgerIntent,
  expect: { status: string; emails: string[]; users: number },
  setup?: (w: World) => void
) {
  // How many steps an uninterrupted run takes.
  const clean = freshWorld(intent, setup);
  const counter = depsFor(clean, null);
  await runFulfilment(structuredClone(clean.ledger), counter.deps, { firstAttempt: true });
  const length = counter.steps();

  for (let k = 1; k <= length + 1; k += 1) {
    const world = freshWorld(intent, setup);
    const name = `${label}, crash at step ${k}/${length}`;

    let crashed = false;
    try {
      await runFulfilment(structuredClone(world.ledger), depsFor(world, k).deps, { firstAttempt: true });
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
      crashed = true;
    }

    // A resume, the way the webhook or the cron would do it after the lease
    // lapsed: a fresh copy of whatever the ledger says.
    if (crashed || !(world.ledger.state === "complete" && world.ledger.notifiedAt)) {
      await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: false });
    }
    // And a stray extra resume must change nothing.
    const before = JSON.stringify([...world.vouchers, ...world.payments, ...world.revenue, world.customerTotal, world.emails]);
    if (nextLedgerAction(world.ledger, new Date(NOW.getTime() + FULFILMENT_LEASE_MS * 2)) === "resume") {
      await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: false });
    }
    const after = JSON.stringify([...world.vouchers, ...world.payments, ...world.revenue, world.customerTotal, world.emails]);

    check(`${name}: ledger complete`, world.ledger.state, "complete");
    check(`${name}: emails recorded as sent`, world.ledger.notifiedAt !== null, true);
    check(`${name}: exactly one voucher`, world.vouchers.size, 1);
    check(`${name}: voucher status`, world.vouchers.get(intent.voucherId)?.status, expect.status);
    check(`${name}: exactly one payment`, world.payments.size, 1);
    check(`${name}: payment points at the voucher`, world.payments.get(world.ledger.reference)?.voucherId, intent.voucherId);
    // Written whatever the router did: the platform's share was taken when
    // the charge cleared, failed voucher or not, exactly as the payment is.
    check(`${name}: exactly one revenue entry`, world.revenue.size, 1);
    check(`${name}: revenue is the platform's share`,
      world.revenue.get(`sale_${world.ledger.reference}`)?.amountKobo,
      world.payments.get(world.ledger.reference)?.platformShareKobo);
    check(`${name}: counters incremented once`, world.customerTotal, 1);
    check(`${name}: router users`, world.users.size, expect.users);
    for (const email of expect.emails) {
      const sent = world.emails.filter((e) => e === email).length;
      // At least once, and at most twice: a crash between sending and
      // recording costs a duplicate, never a missing email.
      check(`${name}: ${email} email sent`, sent >= 1 && sent <= 2, true);
    }
    check(`${name}: no wrong emails`, world.emails.every((e) => expect.emails.includes(e)), true);
    // At least once, like the emails; the event id makes repeats harmless.
    check(`${name}: webhook events recorded`, world.events >= 1 && world.ledger.eventsEmitted === true, true);
    check(`${name}: extra resume is a no-op`, after, before);

    if (intent.kind === "extend" && expect.status === "active") {
      const user = world.users.get(intent.username)!;
      check(`${name}: router comment is the planned one, not extended twice`, user.comment, intent.patch.comment);
      check(`${name}: previous voucher superseded once`, world.superseded.join(","), "v-old");
    }
  }
}

await crashEverywhere("mint", MINT, { status: "active", emails: ["ready", "owner_sold"], users: 1 });

await crashEverywhere("revive", REVIVE, { status: "active", emails: ["ready", "owner_sold"], users: 1 }, (w) => {
  w.users.set("ada-4821", { password: "secret1", comment: "oct/20/2026 09:00:00", patches: 0 });
});

await crashEverywhere("extend", EXTEND, { status: "active", emails: ["renewed", "owner_sold"], users: 1 }, (w) => {
  w.users.set("ada-4821", { password: "secret1", comment: "oct/30/2026 12:00:00", patches: 0 });
  w.customerExists = true;
  w.customerTotal = 0;
});

await crashEverywhere("router down", MINT, { status: "failed", emails: ["pending", "owner_failed"], users: 0 }, (w) => {
  w.routerDown = true;
});

await crashEverywhere("router document gone", MINT, { status: "failed", emails: ["pending", "owner_failed"], users: 0 }, (w) => {
  w.routerPresent = false;
});

/* ------------------------------------------------ specific behaviour */

{
  // A resume must never mint over a name somebody else owns on the router.
  const world = freshWorld(MINT, (w) => {
    w.users.set("k7q2m9xp", { password: "tenant-own", comment: "front desk laptop", patches: 0 });
  });
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: false });
  check("resume onto a hand-made user: voucher failed, not overwritten", world.vouchers.get("v-new")?.status, "failed");
  check("resume onto a hand-made user: their password untouched", world.users.get("k7q2m9xp")?.password, "tenant-own");
}

{
  // Auto-login is a first-attempt thing: a resume does not log a device in,
  // so it records no activation expiry either.
  const world = freshWorld(MINT);
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: false });
  check("resume does not auto-login", world.ledger.autoLogin, false);
  check("resume leaves expiry to the router-health cron", world.vouchers.get("v-new")?.expiresAt, null);

  const first = freshWorld(MINT);
  await runFulfilment(structuredClone(first.ledger), depsFor(first, null).deps, { firstAttempt: true });
  check("first attempt auto-logs-in", first.ledger.autoLogin, true);
  check("first attempt records the activation expiry",
    (first.vouchers.get("v-new")?.expiresAt as Date | null)?.toISOString(), "2026-10-30T12:00:00.000Z");
}

{
  // The device is already online (topping up, or a second code while the
  // first runs): logging it in again would end that session.
  const online = freshWorld(MINT, (w) => { w.deviceOnline = true; });
  await runFulfilment(structuredClone(online.ledger), depsFor(online, null).deps, { firstAttempt: true });
  check("device already online: no login sent", online.logins, 0);
  check("device already online: not reported online", online.ledger.autoLogin, false);
  check("device already online: expiry left to the cron", online.vouchers.get("v-new")?.expiresAt, null);
  check("device already online: the sale still completes", online.ledger.state, "complete");

  // A lookup that fails is treated as online: skipping costs one tap.
  const unknown = freshWorld(MINT, (w) => { w.deviceOnline = null; });
  await runFulfilment(structuredClone(unknown.ledger), depsFor(unknown, null).deps, { firstAttempt: true });
  check("session lookup failed: no login sent", unknown.logins, 0);

  // The owner switched it off, or the buyer chose "Someone else".
  const off = freshWorld(MINT, (w) => { w.ledger.autoLoginWanted = false; });
  await runFulfilment(structuredClone(off.ledger), depsFor(off, null).deps, { firstAttempt: true });
  check("auto-login not wanted: no login sent", off.logins, 0);
  check("auto-login not wanted: the sale still completes", off.ledger.state, "complete");

  // A ledger from before the field existed keeps the old behaviour.
  const legacy = freshWorld(MINT, (w) => { delete w.ledger.autoLoginWanted; });
  await runFulfilment(structuredClone(legacy.ledger), depsFor(legacy, null).deps, { firstAttempt: true });
  check("ledger without the field: still auto-logs-in", legacy.ledger.autoLogin, true);

  check("wants: default tenant, for me", wantsAutoLogin({ tenantAutoLogin: undefined, purchaseIntent: "reuse" }), true);
  check("wants: someone else", wantsAutoLogin({ tenantAutoLogin: true, purchaseIntent: "fresh" }), false);
  check("wants: owner switched it off", wantsAutoLogin({ tenantAutoLogin: false, purchaseIntent: "reuse" }), false);
}

{
  // An owner who retried a failed voucher from the Failed Queue before the
  // resume ran must not have it put back to "failed".
  // The sale ends in a failed voucher with its emails still unsent, the
  // owner fixes the voucher, and only then does a resume arrive.
  const world = freshWorld(MINT, (w) => { w.routerDown = true; });
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: true });
  world.vouchers.get("v-new")!.status = "active"; // the owner's retry
  world.ledger.notifiedAt = null;
  world.ledger.leaseUntil = LAPSED;
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: false });
  check("resume leaves a retried voucher alone", world.vouchers.get("v-new")?.status, "active");
}

{
  // Webhooks failing must never fail a sale, or hold up its emails.
  const world = freshWorld(MINT);
  const { deps } = depsFor(world, null);
  deps.emitEvents = async () => false;
  await runFulfilment(structuredClone(world.ledger), deps, { firstAttempt: true });
  check("events failing: the sale still completes", world.ledger.state, "complete");
  check("events failing: the customer is still emailed", world.emails.includes("ready"), true);
  check("events failing: left unflagged, so a resume tries again", world.ledger.eventsEmitted === true, false);
}

{
  // A split that was not reported is unknown: the payment says null, and
  // the ledger has no entry, rather than a zero that reads as earned nothing.
  const world = freshWorld(MINT, (w) => {
    w.ledger.payment.platformShareKobo = null;
    w.ledger.payment.tenantShareKobo = null;
  });
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: true });
  check("unknown split: the payment is still written", world.payments.size, 1);
  check("unknown split: no revenue entry", world.revenue.size, 0);

  // Not split at all: the whole sale was the platform's, on both records.
  const whole = freshWorld(MINT, (w) => {
    w.ledger.payment.hasSplit = false;
    w.ledger.payment.payeeReference = null;
  });
  await runFulfilment(structuredClone(whole.ledger), depsFor(whole, null).deps, { firstAttempt: true });
  check("unsplit: the entry is the whole sale",
    whole.revenue.get(`sale_${whole.ledger.reference}`)?.amountKobo, 50750);
}

{
  // The payment records the rate the sale was held to, so nothing later has
  // to work it out again from a tenant whose rate may have changed since.
  const world = freshWorld(MINT);
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: true });
  const payment = world.payments.get(world.ledger.reference);
  check("payment records the agreed rate", payment?.platformFeePercent, 10);
  check("payment records the commission basis", payment?.commissionBasis, "plan");

  // A ledger written before the rate was stored is resumed with no rate on
  // it: the payment says null (unknown), never a guessed rate.
  const old = freshWorld(MINT, (w) => {
    delete w.ledger.payment.platformFeePercent;
    delete w.ledger.payment.commissionBasis;
  });
  await runFulfilment(structuredClone(old.ledger), depsFor(old, null).deps, { firstAttempt: true });
  const oldPayment = old.payments.get(old.ledger.reference);
  check("old ledger: rate is null, not guessed", oldPayment?.platformFeePercent === null, true);
  check("old ledger: basis is null", oldPayment?.commissionBasis === null, true);
}

{
  // Overflow billing's shadow decision rides the ledger onto the payment, as
  // decided at checkout; with none (off, or an older ledger) the payment says null.
  const decision = {
    mode: "shadow" as const, basis: "overflow" as const, seat: "none" as const, seatAfter: false,
    limit: 25, seatsTaken: 25, feePercent: 12, wouldBeCommissionKobo: 6000, intent: "reuse" as const, failed: false,
  };
  const world = freshWorld(MINT, (w) => {
    w.ledger.overflowDecision = decision;
    w.ledger.seat = false;
  });
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: true });
  const recorded = world.payments.get(world.ledger.reference)?.overflowDecision as typeof decision | undefined;
  check("shadow overflow: recorded on the payment", recorded?.wouldBeCommissionKobo, 6000);
  check("shadow overflow: the split is untouched", world.payments.get(world.ledger.reference)?.platformShareKobo, 5000);

  const none = freshWorld(MINT);
  await runFulfilment(structuredClone(none.ledger), depsFor(none, null).deps, { firstAttempt: true });
  check("no shadow decision: payment says null", none.payments.get(none.ledger.reference)?.overflowDecision === null, true);
}

{
  // A sale charged at the overflow rate is recorded as such on the ledger.
  const world = freshWorld(MINT, (w) => {
    w.ledger.payment.commissionBasis = "overflow";
    w.ledger.payment.platformFeePercent = 12;
  });
  await runFulfilment(structuredClone(world.ledger), depsFor(world, null).deps, { firstAttempt: true });
  check("overflow sale: revenue entry of kind overflow", world.revenue.get(`sale_${world.ledger.reference}`)?.kind, "overflow");
  check("overflow sale: payment says why", world.payments.get(world.ledger.reference)?.commissionBasis, "overflow");
}

console.log(`\n${total - failed}/${total} passed`);
if (failed > 0) process.exit(1);
