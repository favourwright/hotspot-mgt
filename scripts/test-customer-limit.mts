/**
 * The customer limit against a real Firestore: who is turned away once a
 * tenant is full, and which limit emails go out as it fills. The rules alone
 * are in test-customer-limit-notice.mts and test-active-customers.mts; this
 * shows the count query, the purchase check and the notice transaction doing
 * what those rules say. Runs against the emulator and refuses to run anywhere
 * else.
 *
 *   npm run test:customer-limit
 */
import { generateKeyPairSync } from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("Refusing to run: FIRESTORE_EMULATOR_HOST is not set. Use `npm run test:customer-limit`.");
  process.exit(1);
}

// Same throwaway credential as test-capacity-race.mts: lib/firebase-admin
// needs one to initialise, and with the emulator host set it is never used.
process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-customer-limit";
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "test@demo-customer-limit.iam.gserviceaccount.com";
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

await fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-customer-limit/databases/(default)/documents`,
  { method: "DELETE" }
);

const { adminDb } = await import("../lib/firebase-admin");
const { COLLECTIONS, TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
const { checkPurchaseEligibility } = await import("../lib/purchase-eligibility");
const { getPlanUsage, getCustomerUsage, countTenantUsage } = await import("../lib/plan-usage");
const { assertWithinPlanLimit } = await import("../lib/plan-resource-limit-check");
const { checkCustomerLimitNotice, noteCustomerLimitRefusal, resetRefusalThrottle } = await import(
  "../lib/customer-limit-notice"
);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

async function makeTenant(
  id: string,
  maxCustomers: number,
  other: { maxRouters?: number | null; maxLocations?: number | null } = {}
) {
  await adminDb.collection(COLLECTIONS.BILLING_PLANS).doc(`plan-${id}`).set({
    name: "Growth",
    description: "",
    billingModel: "flat",
    monthlyFee: 0,
    platformFeePercent: 0,
    transactionFeeFlat: 0,
    billingInterval: "monthly",
    trialDays: 0,
    limits: {
      maxLocations: other.maxLocations === undefined ? 5 : other.maxLocations,
      maxRouters: other.maxRouters === undefined ? 5 : other.maxRouters,
      maxCustomers,
      maxGeneratedVouchers: null,
    },
    features: { customBranding: false, prioritySupport: false },
    includedAddons: [],
    featureList: [],
    badge: null,
    contactUrl: null,
    active: true,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  });
  await adminDb.collection(COLLECTIONS.TENANTS).doc(id).set({
    slug: id,
    planId: `plan-${id}`,
    planName: "Growth",
    status: "active",
    createdAt: now,
    nextBillingDate: null,
  });
  return { id, planId: `plan-${id}` };
}

async function addCustomer(tenantId: string, uid: string, lastPurchaseAt: Date | null) {
  await adminDb.collection(TENANT_COLLECTIONS.customers(tenantId)).doc(uid).set({
    uid,
    email: `${uid}@example.com`,
    totalVouchers: 1,
    totalSpent: 50000,
    joinedAt: lastPurchaseAt ?? daysAgo(400),
    ...(lastPurchaseAt ? { lastPurchaseAt } : {}),
  });
}

/* ---------------------------------------------------- the refusal */
{
  const tenant = await makeTenant("full", 5);
  for (let i = 0; i < 5; i++) await addCustomer(tenant.id, `active-${i}`, daysAgo(i));
  await addCustomer(tenant.id, "lapsed", daysAgo(60));
  await addCustomer(tenant.id, "before-the-field", null);

  const as = (uid: string) => checkPurchaseEligibility({ tenant, uid });

  const stranger = await as("stranger");
  check(
    "at the limit, a brand-new customer is refused with 403",
    !stranger.ok && stranger.status === 403,
    JSON.stringify(stranger)
  );
  check(
    "and is told the business is not taking new customers",
    !stranger.ok && /isn't accepting new customers/.test(stranger.reason)
  );
  check("an active customer can still buy", (await as("active-0")).ok);
  check("a customer who last bought 60 days ago can still buy", (await as("lapsed")).ok);
  check("a customer from before lastPurchaseAt can still buy", (await as("before-the-field")).ok);
}
{
  // Five on the books but two lapsed: three of five seats in use.
  const tenant = await makeTenant("room", 5);
  for (let i = 0; i < 3; i++) await addCustomer(tenant.id, `active-${i}`, daysAgo(1));
  await addCustomer(tenant.id, "lapsed-1", daysAgo(31));
  await addCustomer(tenant.id, "lapsed-2", daysAgo(90));
  check("lapsed customers do not hold a seat", (await checkPurchaseEligibility({ tenant, uid: "stranger" })).ok);
}
{
  // A downgrade can leave a tenant above its limit. Still full, not broken.
  const tenant = await makeTenant("over", 3);
  for (let i = 0; i < 5; i++) await addCustomer(tenant.id, `active-${i}`, daysAgo(1));
  const r = await checkPurchaseEligibility({ tenant, uid: "stranger" });
  check("above the limit, a new customer is still refused", !r.ok && r.status === 403);
}

/* ---------------------------------------------------- the emails */
{
  const tenant = await makeTenant("fill", 10);
  const sent: string[] = [];
  const spy = async (level: string, count: number, limit: number) => {
    sent.push(`${level}@${count}/${limit}`);
  };

  // Customers 1 to 12, checked after each, as fulfilment does.
  for (let i = 1; i <= 12; i++) {
    await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
    await checkCustomerLimitNotice(tenant.id, 10, spy);
  }
  check(
    "filling from 1 to 12 sends one approaching and one reached",
    sent.join(",") === "approaching@8/10,reached@10/10",
    sent.join(",")
  );

  const notice = (await adminDb.collection(COLLECTIONS.TENANTS).doc(tenant.id).get()).data()?.customerLimitNotice;
  check("the stamp records the level and the limit", notice?.level === "reached" && notice?.limit === 10);
  check("and when it was sent", typeof notice?.sentAt?.toDate === "function");

  // Five purchases age past 30 days: 7 of 10, below 80%.
  for (let i = 1; i <= 5; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(31));
  sent.length = 0;
  await checkCustomerLimitNotice(tenant.id, 10, spy);
  const cleared = (await adminDb.collection(COLLECTIONS.TENANTS).doc(tenant.id).get()).data()?.customerLimitNotice;
  check("dropping below 80% sends nothing and clears the stamp", sent.length === 0 && cleared === null, `${sent} ${JSON.stringify(cleared)}`);

  await addCustomer(tenant.id, "c-13", daysAgo(0));
  await checkCustomerLimitNotice(tenant.id, 10, spy);
  check("climbing back to 80% announces it again", sent.join(",") === "approaching@8/10", sent.join(","));

  // An upgrade to 20: 8 of 20 is 40%, so the stamp clears.
  sent.length = 0;
  await checkCustomerLimitNotice(tenant.id, 20, spy);
  const upgraded = (await adminDb.collection(COLLECTIONS.TENANTS).doc(tenant.id).get()).data()?.customerLimitNotice;
  check("an upgrade that frees room clears the stamp", sent.length === 0 && upgraded === null);
}
{
  // Five sales landing together right at the crossing: one email between them.
  const tenant = await makeTenant("race", 10);
  for (let i = 1; i <= 10; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
  const sent: string[] = [];
  await Promise.all(
    Array.from({ length: 5 }, () =>
      checkCustomerLimitNotice(tenant.id, 10, async (level) => {
        sent.push(level);
      })
    )
  );
  check("five simultaneous checks at the limit send one email", sent.join(",") === "reached", sent.join(","));
}

/* ---------------------------------------------------- the reminder */
const tenantDoc = (id: string) => adminDb.collection(COLLECTIONS.TENANTS).doc(id);
const noticeOf = async (id: string) => (await tenantDoc(id).get()).data()?.customerLimitNotice;
{
  // Full since four days ago, told once. A refused newcomer brings the reminder.
  const tenant = await makeTenant("still", 3);
  for (let i = 0; i < 3; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
  await tenantDoc(tenant.id).update({
    customerLimitNotice: { level: "reached", limit: 3, sentAt: daysAgo(4), reminded: false },
  });
  const sent: string[] = [];
  const spy = async (email: string, _count: number, _limit: number, since: Date | null) => {
    sent.push(`${email}:${since ? Math.round((now.getTime() - since.getTime()) / DAY) : "none"}`);
  };
  resetRefusalThrottle();
  await noteCustomerLimitRefusal(tenant.id, 3, 3, spy);
  check("a refusal four days after reached sends the reminder, dated from reached", sent.join(",") === "reminder:4", sent.join(","));
  check("and records it", (await noticeOf(tenant.id))?.reminded === true);

  resetRefusalThrottle();
  await noteCustomerLimitRefusal(tenant.id, 3, 3, spy);
  // A lapsed customer coming back takes the sale path instead; also silent.
  await checkCustomerLimitNotice(tenant.id, 3, spy);
  check("there is only one reminder, from either path", sent.length === 1, sent.join(","));
}
{
  // Told two days ago: too soon, and the throttle keeps a second look away.
  const tenant = await makeTenant("soon", 3);
  for (let i = 0; i < 3; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
  await tenantDoc(tenant.id).update({
    customerLimitNotice: { level: "reached", limit: 3, sentAt: daysAgo(2), reminded: false },
  });
  const sent: string[] = [];
  resetRefusalThrottle();
  await noteCustomerLimitRefusal(tenant.id, 3, 3, async (e) => void sent.push(e));
  check("no reminder before three days", sent.length === 0, sent.join(","));

  await tenantDoc(tenant.id).update({ "customerLimitNotice.sentAt": daysAgo(5) });
  await noteCustomerLimitRefusal(tenant.id, 3, 3, async (e) => void sent.push(e));
  check("a second refusal within the hour does not look again", sent.length === 0, sent.join(","));
  resetRefusalThrottle();
  await noteCustomerLimitRefusal(tenant.id, 3, 3, async (e) => void sent.push(e));
  check("after the hour it does, and the reminder goes", sent.join(",") === "reminder", sent.join(","));
}
{
  // Pushed over the limit by a downgrade and never told: the first refusal tells them.
  const tenant = await makeTenant("downgraded", 3);
  for (let i = 0; i < 5; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
  const sent: string[] = [];
  resetRefusalThrottle();
  await noteCustomerLimitRefusal(tenant.id, 3, 5, async (e) => void sent.push(e));
  check("a tenant over the limit with no stamp is sent reached on the first refusal", sent.join(",") === "reached", sent.join(","));
}
{
  // The real refusal starts this without waiting on it. With no email
  // switched on in the emulator nothing is delivered, but the stamp shows
  // the check ran.
  const tenant = await makeTenant("wired", 2);
  for (let i = 0; i < 2; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(0));
  await tenantDoc(tenant.id).update({
    customerLimitNotice: { level: "reached", limit: 2, sentAt: daysAgo(4), reminded: false },
  });
  resetRefusalThrottle();
  const r = await checkPurchaseEligibility({ tenant, uid: "stranger" });
  let reminded = false;
  for (let i = 0; i < 40 && !reminded; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    reminded = (await noticeOf(tenant.id))?.reminded === true;
  }
  check("a real refusal still answers 403", !r.ok && r.status === 403);
  check("and sets off the reminder check", reminded);
}

/* ---------------------------------------------------- what the panel shows */
{
  // The usage panel must show the number enforcement refuses on, not a
  // near copy of it.
  const tenant = await makeTenant("panel", 4, { maxRouters: 2, maxLocations: null });
  for (let i = 0; i < 4; i++) await addCustomer(tenant.id, `c-${i}`, daysAgo(10 - i));
  await addCustomer(tenant.id, "lapsed", daysAgo(45));
  const routers = adminDb.collection(TENANT_COLLECTIONS.routers(tenant.id));
  await routers.doc("on").set({ name: "on", active: true });
  await routers.doc("off").set({ name: "off", active: false });
  await adminDb.collection(TENANT_COLLECTIONS.locations(tenant.id)).doc("l").set({ name: "l", active: true });

  const usage = await getPlanUsage(tenant.id, tenant.planId);
  const line = (key: string) => usage.lines.find((l) => l.key === key);
  const customers = line("maxCustomers");
  check("panel: names the plan", usage.planName === "Growth");
  check("panel: counts active customers only", customers?.used === 4 && customers?.allowed === 4, JSON.stringify(customers));
  check("panel: at the limit reads as at", customers?.state === "at");
  const refused = await checkPurchaseEligibility({ tenant, uid: "stranger" });
  check("panel: at is exactly when a new customer is refused", !refused.ok && refused.status === 403);
  const freesAt = customers?.nextSeatFreesAt ? new Date(customers.nextSeatFreesAt) : null;
  check(
    "panel: the next seat frees 30 days after the oldest active purchase",
    freesAt !== null && Math.abs(freesAt.getTime() - (daysAgo(10).getTime() + 30 * DAY)) < 1000,
    String(freesAt)
  );

  const r = line("maxRouters");
  check("panel: routers count switched-off ones too", r?.used === 2 && r?.state === "at", JSON.stringify(r));
  let routerRefused = false;
  try {
    await assertWithinPlanLimit(tenant.id, "maxRouters");
  } catch {
    routerRefused = true;
  }
  check("panel: routers at is exactly when a new router is refused", routerRefused);
  check("panel: an unlimited limit reads as unlimited", line("maxLocations")?.state === "unlimited");
  check("panel: no generated-codes row without the addon", !line("maxGeneratedVouchers"));

  const counts = await countTenantUsage(tenant.id);
  check(
    "panel: the downgrade check counts the same",
    counts.customers === 4 && counts.routers === 2 && counts.locations === 1,
    JSON.stringify(counts)
  );

  // One customer ages out: the cached line the notices use catches up when
  // the settings page counts live.
  await addCustomer(tenant.id, "c-0", daysAgo(31));
  const cached = await getCustomerUsage(tenant.id, tenant.planId);
  check("notice: shares the line the panel last counted", cached?.used === 4);
  await getPlanUsage(tenant.id, tenant.planId);
  const fresh = await getCustomerUsage(tenant.id, tenant.planId);
  check("notice: and catches up once the panel counts again", fresh?.used === 3 && fresh?.state === "ok", JSON.stringify(fresh));
  const calmFreesAt = fresh?.nextSeatFreesAt ? new Date(fresh.nextSeatFreesAt) : null;
  check(
    "panel: says when the next customer stops counting even far from the limit",
    calmFreesAt !== null && Math.abs(calmFreesAt.getTime() - (daysAgo(9).getTime() + 30 * DAY)) < 1000,
    String(calmFreesAt)
  );
}

console.log(failed === 0 ? `All ${passed} cases passed.` : `\n${failed} failure(s), ${passed} passed`);
process.exit(failed === 0 ? 0 : 1);
