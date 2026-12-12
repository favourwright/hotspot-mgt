/**
 * Tenant voucher generation, the server half. The arithmetic is in
 * lib/voucher-generation-rules.ts and the router discipline in
 * lib/voucher-batch-runner.ts; this file is the Firestore and router wiring.
 * docs/voucher-generation.md has the why.
 *
 * The shape, in one paragraph: a batch document holds every code it will
 * create, with passwords, before the router is touched. The runner puts
 * them on the router as `vc` users and lists each one in a per-router index
 * of unused codes. Nothing else in the app sees an unused code - no voucher
 * document, no count, no list - until somebody logs in with one. Then the
 * profile's on-login script stamps the expiry into the router comment, the
 * router-health cron notices that against the index, and writes an ordinary
 * voucher document (`source: "generated"`), from which point expiry,
 * close-out, reap, drift and Recreate treat it like any other login.
 */

import { createHash } from "crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import {
  creditLedger,
  credits as creditsTable,
  generatedCodes,
  generationUsage,
  platformRevenue,
  vouchers,
  voucherBatches,
} from "@/lib/db-schema";
import { byteOrder, newId } from "@/lib/db-rows";
import { readLocationRow, readPlanRow, readRouterRow } from "@/lib/fleet-rows";
import { readTenantFields, updateTenantRow } from "@/lib/tenant-row";
import { creditGrantRevenue, revenueEntryId } from "@/lib/platform-revenue";

import { AuthError } from "@/lib/auth-helpers";
import { getBillingPlanById } from "@/lib/billing-plans";
import {
  createHotspotUser,
  deleteHotspotUser,
  findHotspotUser,
  parseDataLimitBytes,
  type HotspotUser,
  type RouterConfig,
} from "@/lib/mikrotik";
import { getPlatformConfig } from "@/lib/platform-config";
import { routerLogin } from "@/lib/router-credentials";
import {
  BATCH_LEASE_MS,
  findActivations,
  generatedVoucherId,
  runBatch,
  type BatchCode,
  type BatchRouter,
  type BatchRunOutcome,
  type VoucherBatch,
} from "@/lib/voucher-batch-runner";
import {
  DEFAULT_CODE_FORMAT,
  generateCredential,
  generateCredentials,
  generationCycle,
  releaseQuota,
  reserveQuota,
  routerHasRoom,
  type GenerationCycle,
} from "@/lib/voucher-generation-rules";
import { GeneratedCodeFormatSchema, type GeneratedCodeFormat } from "@/types/schemas";

/** The credit meter generation draws on. Credits are per meter, not global. */
export const GENERATION_METER = "voucher-generation";

export class GenerationError extends AuthError {
  constructor(
    message: string,
    status = 400,
    readonly code: "quota" | "router-full" | "invalid" | "not-found" | "in-use" = "invalid"
  ) {
    super(message, status);
    this.name = "GenerationError";
  }
}

/* ------------------------------------------------------------- helpers */

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  // Times inside a batch's JSON (its codes) come back as ISO strings.
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function routerConfigOf(data: NonNullable<Awaited<ReturnType<typeof readRouterRow>>>): RouterConfig {
  return { ip: data.routerIp, ...routerLogin(data) };
}

type Q = Tx | ReturnType<typeof db>;

const theBatch = (tenantId: string, batchId: string) =>
  and(eq(voucherBatches.tenantId, tenantId), eq(voucherBatches.id, batchId));

/** A batch, locked until the transaction ends when read inside one. */
async function readBatch(tenantId: string, batchId: string, tx?: Tx): Promise<VoucherBatch | null> {
  const query = (tx ?? db()).select().from(voucherBatches).where(theBatch(tenantId, batchId));
  const [row] = tx ? await query.for("update") : await query;
  return row ? parseBatch(row) : null;
}

/** Ensures a tenant's balance row exists, then reads it locked. */
async function lockBalance(tx: Tx, tenantId: string): Promise<number> {
  await tx.insert(creditsTable).values({ tenantId, meter: GENERATION_METER, balance: 0 }).onConflictDoNothing();
  const [row] = await tx
    .select({ balance: creditsTable.balance })
    .from(creditsTable)
    .where(and(eq(creditsTable.tenantId, tenantId), eq(creditsTable.meter, GENERATION_METER)))
    .for("update");
  return row.balance;
}

/** Adds to (or, negative, takes from) a tenant's balance. Returns the new balance. */
async function addToBalance(q: Q, tenantId: string, delta: number): Promise<number> {
  const [row] = await q
    .insert(creditsTable)
    .values({ tenantId, meter: GENERATION_METER, balance: delta, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [creditsTable.tenantId, creditsTable.meter],
      set: { balance: sql`${creditsTable.balance} + ${delta}`, updatedAt: new Date() },
    })
    .returning({ balance: creditsTable.balance });
  return row.balance;
}



/** `username:batchId`. An array of these, not a map: see `readIndex`. */

/**
 * The router's unused codes, username to batch id.
 *
 * Stored as an array of strings rather than a map because a map key is a
 * Firestore field, and a document may hold at most 20,000 fields and 40,000
 * index entries: a busy router would hit that before the 1 MiB size limit.
 * The array field is exempted from indexing in firestore.indexes.json.
 */
/** A router's unused generated codes: username to batch id. */
async function readIndex(tenantId: string, routerId: string, q: Q = db()): Promise<Record<string, string>> {
  const rows = await q
    .select({ username: generatedCodes.username, batchId: generatedCodes.batchId })
    .from(generatedCodes)
    .where(and(eq(generatedCodes.tenantId, tenantId), eq(generatedCodes.routerId, routerId)));
  return Object.fromEntries(rows.map((r) => [r.username, r.batchId]));
}

/** Takes codes out of a router's index, only where they belong to this batch. */
async function dropFromIndex(q: Q, routerId: string, batchId: string, usernames: string[]): Promise<void> {
  if (usernames.length === 0) return;
  await q
    .delete(generatedCodes)
    .where(
      and(
        eq(generatedCodes.routerId, routerId),
        eq(generatedCodes.batchId, batchId),
        inArray(generatedCodes.username, usernames)
      )
    );
}

function parseBatch(row: typeof voucherBatches.$inferSelect): VoucherBatch {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d = row as Record<string, any>;
  return {
    id: row.id,
    tenantId: d.tenantId,
    locationId: d.locationId,
    locationName: d.locationName,
    routerId: d.routerId,
    plan: { ...d.plan, priceKobo: typeof d.plan?.priceKobo === "number" ? d.plan.priceKobo : null },
    count: d.count,
    codes: ((d.codes ?? []) as Array<Record<string, unknown>>).map((c) => ({
      username: String(c.username),
      password: String(c.password),
      status: c.status as BatchCode["status"],
      error: (c.error as string | null) ?? null,
      voucherId: (c.voucherId as string | null) ?? null,
      activatedAt: toDate(c.activatedAt),
      voidedAt: toDate(c.voidedAt),
    })),
    state: d.state,
    leaseUntil: toDate(d.leaseUntil),
    attempts: d.attempts ?? 0,
    reservation: d.reservation,
    released: d.released === true,
    createdBy: d.createdBy,
    createdAt: toDate(d.createdAt) ?? new Date(0),
    finishedAt: toDate(d.finishedAt),
  };
}

/** Firestore rejects `undefined`; every code field is written explicitly. */
function serialiseCodes(codes: BatchCode[]): Array<Record<string, unknown>> {
  return codes.map((c) => ({
    username: c.username,
    password: c.password,
    status: c.status,
    error: c.error,
    voucherId: c.voucherId,
    activatedAt: c.activatedAt,
    voidedAt: c.voidedAt,
  }));
}

/**
 * Every write of a batch's codes, with the two totals derived from them.
 * `unusedCount` and `unusedValueKobo` exist so stock on hand is one `sum()`
 * over the batches instead of reading every code of every batch; writing
 * them anywhere but here is how they would drift from the codes.
 */
function codesWrite(codes: BatchCode[], priceKobo: number | null) {
  const unused = codes.filter((c) => c.status === "unused").length;
  return {
    codes: serialiseCodes(codes),
    unusedCount: unused,
    unusedValueKobo: unused * (priceKobo ?? 0),
  };
}

/* --------------------------------------------------------------- quota */

interface QuotaContext {
  cycle: GenerationCycle;
  allowance: number | null;
  planName: string | null;
}

async function quotaContext(tenantId: string, now: Date): Promise<QuotaContext> {
  const tenant = await readTenantFields(tenantId);
  if (!tenant) throw new GenerationError("Tenant not found", 404, "not-found");

  const plan = tenant.planId ? await getBillingPlanById(tenant.planId) : null;
  // No plan means no allowance, not unlimited: credits still work.
  const allowance = plan ? plan.limits.maxGeneratedVouchers : 0;

  return {
    cycle: generationCycle(now, {
      nextBillingDate: toDate(tenant.nextBillingDate),
      billingInterval: plan?.billingInterval ?? "monthly",
      tenantCreatedAt: toDate(tenant.createdAt) ?? now,
    }),
    allowance,
    planName: plan?.name ?? null,
  };
}

export interface GenerationQuotaView {
  cycleStart: string;
  cycleEnd: string;
  /** Per cycle; null is unlimited. */
  allowance: number | null;
  usedThisCycle: number;
  credits: number;
  /** Allowance left plus credits; null is unlimited. */
  available: number | null;
  planName: string | null;
  /**
   * Codes on routers that nobody has logged in with yet, and what they sell
   * for at their batches' prices. Stock, not revenue: a printed card counts
   * as sold at first use (docs/voucher-generation.md).
   */
  stock: { unused: number; valueKobo: number };
}

export async function getGenerationQuota(tenantId: string): Promise<GenerationQuotaView> {
  const ctx = await quotaContext(tenantId, new Date());
  const [[usage], [credit], [stock]] = await Promise.all([
    db()
      .select({ used: generationUsage.used })
      .from(generationUsage)
      .where(and(eq(generationUsage.tenantId, tenantId), eq(generationUsage.cycleKey, ctx.cycle.key))),
    db()
      .select({ balance: creditsTable.balance })
      .from(creditsTable)
      .where(and(eq(creditsTable.tenantId, tenantId), eq(creditsTable.meter, GENERATION_METER))),
    // The batches' derived totals (see codesWrite), never their codes.
    db()
      .select({
        unused: sql<number>`coalesce(sum(${voucherBatches.unusedCount}), 0)`.mapWith(Number),
        value: sql<number>`coalesce(sum(${voucherBatches.unusedValueKobo}), 0)`.mapWith(Number),
      })
      .from(voucherBatches)
      .where(eq(voucherBatches.tenantId, tenantId)),
  ]);
  const used = usage?.used ?? 0;
  const balance = credit?.balance ?? 0;
  return {
    cycleStart: ctx.cycle.start.toISOString(),
    cycleEnd: ctx.cycle.end.toISOString(),
    allowance: ctx.allowance,
    usedThisCycle: used,
    credits: balance,
    available: ctx.allowance === null ? null : Math.max(0, ctx.allowance - used) + Math.max(0, balance),
    planName: ctx.planName,
    stock: { unused: stock.unused, valueKobo: stock.value },
  };
}

/* ------------------------------------------------------------- format */

export async function getCodeFormat(tenantId: string): Promise<GeneratedCodeFormat> {
  const tenant = await readTenantFields(tenantId);
  const parsed = GeneratedCodeFormatSchema.safeParse(tenant?.generatedCodeFormat);
  return parsed.success ? parsed.data : DEFAULT_CODE_FORMAT;
}

export async function setCodeFormat(tenantId: string, format: GeneratedCodeFormat): Promise<void> {
  if ((await updateTenantRow(tenantId, { generatedCodeFormat: format })) === null) {
    throw new GenerationError("Tenant not found", 404, "not-found");
  }
}

/* ------------------------------------------------------------ creating */

/**
 * The batch id, derived from the request id the page sends. A double click
 * or a retried request names the same batch, and the transaction below
 * finds it already exists instead of charging twice.
 */
/** Adds to (or, negative, gives back to) a cycle's used allowance. */
async function addToUsage(
  q: Q,
  tenantId: string,
  cycle: { key: string; start: Date; end: Date },
  n: number
): Promise<void> {
  await q
    .insert(generationUsage)
    .values({ tenantId, cycleKey: cycle.key, cycleStart: cycle.start, cycleEnd: cycle.end, used: n })
    .onConflictDoUpdate({
      target: [generationUsage.tenantId, generationUsage.cycleKey],
      set: { used: sql`${generationUsage.used} + ${n}`, updatedAt: new Date() },
    });
}

export function batchIdFor(tenantId: string, requestId: string): string {
  return "b" + createHash("sha256").update(`${tenantId}:${requestId}`).digest("hex").slice(0, 20);
}

function assertRouterRoom(onRouter: number, count: number, max: number): void {
  if (!routerHasRoom(onRouter, count, max)) {
    throw new GenerationError(
      `This router already holds ${onRouter} unused codes, and the limit is ${max}. ` +
        `Void codes you no longer need, or generate fewer.`,
      409,
      "router-full"
    );
  }
}

export async function createBatch(params: {
  tenantId: string;
  createdBy: { uid: string; email: string | null };
  locationId: string;
  planId: string;
  count: number;
  requestId: string;
}): Promise<{ batchId: string; created: boolean }> {
  const { tenantId, locationId, planId, count } = params;
  const limits = (await getPlatformConfig()).voucherGeneration;

  if (!Number.isInteger(count) || count < 1 || count > limits.maxBatchSize) {
    throw new GenerationError(`A batch can hold between 1 and ${limits.maxBatchSize} codes.`);
  }

  const batchId = batchIdFor(tenantId, params.requestId);
  if (await readBatch(tenantId, batchId)) return { batchId, created: false };

  const [location, plan] = await Promise.all([
    readLocationRow(tenantId, locationId),
    readPlanRow(tenantId, planId),
  ]);
  if (!location || location.active === false) {
    throw new GenerationError("That location is not available.", 404, "not-found");
  }
  if (!plan || plan.locationId !== locationId) {
    throw new GenerationError("That plan does not belong to this location.", 404, "not-found");
  }
  if (plan.active === false) {
    throw new GenerationError("That plan is switched off. Switch it on to generate codes for it.");
  }
  const routerId = location.routerId as string | undefined;
  const router = routerId ? await readRouterRow(tenantId, routerId) : undefined;
  if (!routerId || !router || router.active === false) {
    throw new GenerationError("This location has no active router to put the codes on.");
  }

  // An early answer only: the transaction below re-counts, including codes
  // still on their way to the router, which is what the limit holds to.
  const index = await readIndex(tenantId, routerId);
  assertRouterRoom(Object.keys(index).length, count, limits.maxUnusedPerRouter);

  const format = await getCodeFormat(tenantId);
  const credentials = generateCredentials(format, count, new Set(Object.keys(index)));
  const now = new Date();
  const ctx = await quotaContext(tenantId, now);

  const codes: BatchCode[] = credentials.map((c) => ({
    username: c.username,
    password: c.password,
    status: "pending",
    error: null,
    voucherId: null,
    activatedAt: null,
    voidedAt: null,
  }));

  const created = await db().transaction(async (tx) => {
    // First, and always: one batch at a time per tenant, so two cannot both
    // count the router, the allowance or the credits before either is
    // recorded. The Firestore version queued on a write to the code index.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`generation:${tenantId}`}, 0))`);

    if (await readBatch(tenantId, batchId, tx)) return false;
    const [[usageRow], creditBalance, unusedNow, minting] = await Promise.all([
      tx
        .select({ used: generationUsage.used })
        .from(generationUsage)
        .where(and(eq(generationUsage.tenantId, tenantId), eq(generationUsage.cycleKey, ctx.cycle.key))),
      lockBalance(tx, tenantId),
      readIndex(tenantId, routerId, tx),
      tx
        .select({ count: voucherBatches.count, unusedCount: voucherBatches.unusedCount })
        .from(voucherBatches)
        .where(
          and(
            eq(voucherBatches.tenantId, tenantId),
            eq(voucherBatches.state, "minting"),
            eq(voucherBatches.routerId, routerId)
          )
        ),
    ]);

    // Codes a batch has reserved but not yet indexed count against the
    // router too, or batches started back to back each see the router as it
    // was before the last one and together go past the limit.
    const inFlight = minting.reduce((sum, b) => sum + Math.max(0, b.count - b.unusedCount), 0);
    assertRouterRoom(Object.keys(unusedNow).length + inFlight, count, limits.maxUnusedPerRouter);

    const reservation = reserveQuota(
      {
        allowance: ctx.allowance,
        usedThisCycle: usageRow?.used ?? 0,
        credits: creditBalance,
      },
      count
    );
    if (!reservation) {
      throw new GenerationError(
        "Not enough generation quota left. Generate fewer codes, wait for your next billing cycle, or ask us for top-up credits.",
        409,
        "quota"
      );
    }

    if (reservation.fromAllowance > 0) {
      await addToUsage(tx, tenantId, ctx.cycle, reservation.fromAllowance);
    }
    if (reservation.fromCredits > 0) {
      await addToBalance(tx, tenantId, -reservation.fromCredits);
      await tx.insert(creditLedger).values({
        id: newId(),
        tenantId,
        meter: GENERATION_METER,
        delta: -reservation.fromCredits,
        kind: "consume",
        batchId,
        by: params.createdBy,
        note: null,
        createdAt: new Date(),
      });
    }

    await tx.insert(voucherBatches).values({
      id: batchId,
      tenantId,
      locationId,
      locationName: location.name ?? "Location",
      routerId,
      plan: {
        id: plan.id,
        name: plan.name,
        priceKobo: typeof plan.price === "number" ? plan.price : null,
        duration: plan.duration,
        dataLimit: plan.dataLimit ?? null,
        sharedUsers: plan.sharedUsers ?? null,
        mikrotikProfile: plan.mikrotikProfile,
        routerDurationValue: plan.routerDurationValue ?? null,
        routerDurationUnit: plan.routerDurationUnit ?? null,
      },
      count,
      format,
      ...codesWrite(codes, typeof plan.price === "number" ? plan.price : null),
      state: "minting",
      leaseUntil: null,
      attempts: 0,
      reservation: { ...reservation, cycleKey: ctx.cycle.key },
      released: false,
      createdBy: params.createdBy,
      createdAt: now,
      finishedAt: null,
    });
    return true;
  });

  return { batchId, created };
}

/* ------------------------------------------------------------- running */

function routerPort(config: RouterConfig): BatchRouter {
  return {
    find: async (username) => {
      const r = await findHotspotUser(config, username);
      return r.success
        ? { success: true, data: r.data ? { comment: r.data.comment, password: r.data.password } : null }
        : { success: false, error: r.error };
    },
    create: (user) => createHotspotUser(config, user),
  };
}

/**
 * Takes the batch's lease, if nobody holds a live one, and counts the
 * attempt. Null when it is finished or somebody else is running it.
 */
async function claimBatch(tenantId: string, batchId: string): Promise<VoucherBatch | null> {
  return db().transaction(async (tx) => {
    const batch = await readBatch(tenantId, batchId, tx);
    if (!batch || batch.state !== "minting") return null;
    const now = Date.now();
    if (batch.leaseUntil && batch.leaseUntil.getTime() > now) return null;
    const attempts = batch.attempts + 1;
    await tx
      .update(voucherBatches)
      .set({ leaseUntil: new Date(now + BATCH_LEASE_MS), attempts })
      .where(theBatch(tenantId, batchId));
    return { ...batch, attempts };
  });
}

/**
 * Runs the batch if it needs running and nobody else is. Safe to call from
 * anywhere, any number of times; the losers of a race return null.
 */
export async function runBatchIfDue(
  tenantId: string,
  batchId: string
): Promise<BatchRunOutcome | null> {
  const batch = await claimBatch(tenantId, batchId);
  if (!batch) return null;

  const format = await getCodeFormat(tenantId);
  const taken = new Set(batch.codes.map((c) => c.username));

  return runBatch(batch, {
    now: () => new Date(),
    loadRouter: async () => {
      const router = await readRouterRow(tenantId, batch.routerId);
      return router ? routerPort(routerConfigOf(router)) : null;
    },
    indexUnused: async (usernames) => {
      if (usernames.length === 0) return;
      // The newest batch wins a username, as the last entry did in the array.
      await db()
        .insert(generatedCodes)
        .values(usernames.map((username) => ({ tenantId, routerId: batch.routerId, username, batchId })))
        .onConflictDoUpdate({
          target: [generatedCodes.routerId, generatedCodes.username],
          set: { batchId, tenantId },
        });
    },
    saveProgress: async (codes, patch) => {
      await db()
        .update(voucherBatches)
        .set({ ...codesWrite(codes, batch.plan.priceKobo), ...patch })
        .where(theBatch(tenantId, batchId));
    },
    release: async (failed) => {
      await releaseBatchQuota(tenantId, batchId, failed);
    },
    regenerate: () => {
      for (;;) {
        const c = generateCredential(format);
        if (!taken.has(c.username)) {
          taken.add(c.username);
          return c;
        }
      }
    },
  });
}

/** Gives back what failed codes cost, once, in the same transaction as the flag. */
async function releaseBatchQuota(tenantId: string, batchId: string, failed: number): Promise<void> {
  await db().transaction(async (tx) => {
    const [row] = await tx
      .select({ released: voucherBatches.released, reservation: voucherBatches.reservation })
      .from(voucherBatches)
      .where(theBatch(tenantId, batchId))
      .for("update");
    if (!row || row.released) return;
    const reservation = row.reservation as VoucherBatch["reservation"];
    const back = releaseQuota(reservation, failed);

    if (back.fromAllowance > 0) {
      await tx
        .update(generationUsage)
        .set({ used: sql`${generationUsage.used} - ${back.fromAllowance}`, updatedAt: new Date() })
        .where(and(eq(generationUsage.tenantId, tenantId), eq(generationUsage.cycleKey, reservation.cycleKey)));
    }
    if (back.fromCredits > 0) {
      await addToBalance(tx, tenantId, back.fromCredits);
      await tx.insert(creditLedger).values({
        id: newId(),
        tenantId,
        meter: GENERATION_METER,
        delta: back.fromCredits,
        kind: "release",
        batchId,
        by: null,
        note: `${failed} code(s) could not be put on the router`,
        createdAt: new Date(),
      });
    }
    await tx.update(voucherBatches).set({ released: true }).where(theBatch(tenantId, batchId));
  });
}

/* ------------------------------------------------------- reading batches */

export interface BatchSummary {
  id: string;
  locationId: string;
  locationName: string;
  planName: string;
  count: number;
  state: VoucherBatch["state"];
  counts: Record<BatchCode["status"], number>;
  createdAt: string;
  createdByEmail: string | null;
}

function summarise(batch: VoucherBatch): BatchSummary {
  const counts: Record<BatchCode["status"], number> = {
    pending: 0,
    unused: 0,
    active: 0,
    void: 0,
    failed: 0,
  };
  for (const c of batch.codes) counts[c.status] += 1;
  return {
    id: batch.id,
    locationId: batch.locationId,
    locationName: batch.locationName,
    planName: batch.plan.name,
    count: batch.count,
    state: batch.state,
    counts,
    createdAt: batch.createdAt.toISOString(),
    createdByEmail: batch.createdBy?.email ?? null,
  };
}

export interface BatchDetail extends BatchSummary {
  plan: VoucherBatch["plan"];
  codes: Array<{
    username: string;
    password: string;
    status: BatchCode["status"];
    error: string | null;
    activatedAt: string | null;
  }>;
}

export async function getBatch(tenantId: string, batchId: string): Promise<BatchDetail | null> {
  const batch = await readBatch(tenantId, batchId);
  return batch ? detailOf(batch) : null;
}

/**
 * The newest batches with every code in them, for the one codes table the
 * owner works from. A batch document already carries its codes, so this
 * costs one read per batch and nothing more.
 *
 * `locationId` narrows it in the query, not after: the list stops at `max`,
 * so filtering the newest thirty in the browser would show a quieter site's
 * older batches as missing.
 */
export async function listBatchDetails(
  tenantId: string,
  options: { locationId?: string | null; max?: number } = {}
): Promise<BatchDetail[]> {
  const rows = await db()
    .select()
    .from(voucherBatches)
    .where(
      and(
        eq(voucherBatches.tenantId, tenantId),
        options.locationId ? eq(voucherBatches.locationId, options.locationId) : undefined
      )
    )
    .orderBy(desc(voucherBatches.createdAt), desc(byteOrder(voucherBatches.id)))
    .limit(options.max ?? 30);
  return rows.map(parseBatch).map(detailOf);
}

/** A batch as the batch filter lists it: no codes, so a search stays light. */
export interface BatchOption {
  id: string;
  planName: string;
  locationName: string;
  count: number;
  createdAt: string;
}

export const BATCH_OPTION_RESULTS = 20;

/**
 * Batches for the codes list's filter, newest first, across every batch
 * rather than only the ones the page loaded. With a term: plan or location
 * name containing it. Reads no `codes`, which is most of a batch row.
 */
export async function searchBatchOptions(
  tenantId: string,
  options: { term?: string | null; locationId?: string | null } = {}
): Promise<BatchOption[]> {
  const planName = sql<string>`${voucherBatches.plan}->>'name'`;
  const q = options.term?.trim().toLowerCase();
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const rows = await db()
    .select({
      id: voucherBatches.id,
      planName,
      locationName: voucherBatches.locationName,
      count: voucherBatches.count,
      createdAt: voucherBatches.createdAt,
    })
    .from(voucherBatches)
    .where(
      and(
        eq(voucherBatches.tenantId, tenantId),
        options.locationId ? eq(voucherBatches.locationId, options.locationId) : undefined,
        like
          ? sql`(lower(${planName}) like ${like} or lower(${voucherBatches.locationName}) like ${like})`
          : undefined
      )
    )
    .orderBy(desc(voucherBatches.createdAt), desc(byteOrder(voucherBatches.id)))
    .limit(BATCH_OPTION_RESULTS);
  return rows.map((r) => ({ ...r, planName: r.planName ?? "", createdAt: r.createdAt.toISOString() }));
}

function detailOf(batch: VoucherBatch): BatchDetail {
  return {
    ...summarise(batch),
    plan: batch.plan,
    codes: batch.codes.map((c) => ({
      username: c.username,
      password: c.password,
      status: c.status,
      error: c.error,
      activatedAt: c.activatedAt?.toISOString() ?? null,
    })),
  };
}

/** Whether a batch is minting with a lapsed lease, i.e. a dead run to pick up. */
export function batchNeedsResume(batch: Pick<VoucherBatch, "state" | "leaseUntil">, now = new Date()): boolean {
  return batch.state === "minting" && (!batch.leaseUntil || batch.leaseUntil.getTime() <= now.getTime());
}

/* ------------------------------------------------------------ voiding */

/**
 * Withdraws unused codes: deletes each from the router, marks it void and
 * drops it from the index. A code somebody has already logged in with is
 * refused rather than voided - it is a live login by then, managed from the
 * Users page like any other. The quota is not given back: a code that was
 * printed may already have been handed out, and void-then-regenerate would
 * otherwise be a way to mint for free.
 *
 * Router first, then the record, one code at a time, so a router that stops
 * answering halfway leaves every code either still unused or truly void.
 */
export async function voidCodes(params: {
  tenantId: string;
  batchId: string;
  usernames: string[] | "all-unused";
}): Promise<{ voided: number; skipped: number; error: string | null }> {
  const { tenantId, batchId } = params;
  const batch = await readBatch(tenantId, batchId);
  if (!batch) throw new GenerationError("Batch not found", 404, "not-found");
  if (batch.state === "minting") {
    throw new GenerationError("This batch is still being put on the router. Try again once it finishes.", 409, "in-use");
  }

  const wanted =
    params.usernames === "all-unused"
      ? batch.codes.filter((c) => c.status === "unused").map((c) => c.username)
      : params.usernames;
  const wantedSet = new Set(wanted);

  const router = await readRouterRow(tenantId, batch.routerId);
  const config = router ? routerConfigOf(router) : null;

  const voided: string[] = [];
  let skipped = 0;
  let error: string | null = null;

  for (const code of batch.codes) {
    if (!wantedSet.has(code.username)) continue;
    if (code.status !== "unused") {
      skipped++;
      continue;
    }
    if (config) {
      const found = await findHotspotUser(config, code.username);
      if (!found.success) {
        error = found.error ?? "The router could not be reached";
        break;
      }
      if (found.data) {
        // Used since the cron last looked: the on-login script has replaced
        // our marker with an expiry. Leave it to activation.
        if ((found.data.comment ?? "").slice(0, 2).toLowerCase() !== "vc") {
          skipped++;
          continue;
        }
        const removed = await deleteHotspotUser(config, code.username);
        if (!removed.success) {
          error = removed.error ?? "The router refused to delete the code";
          break;
        }
      }
    }
    voided.push(code.username);
  }

  if (voided.length > 0) {
    const voidedSet = new Set(voided);
    await db().transaction(async (tx) => {
      const fresh = await readBatch(tenantId, batchId, tx);
      if (!fresh) return;
      const now = new Date();
      const codes = fresh.codes.map((c) =>
        voidedSet.has(c.username) && c.status === "unused" ? { ...c, status: "void" as const, voidedAt: now } : c
      );
      await tx.update(voucherBatches).set(codesWrite(codes, fresh.plan.priceKobo)).where(theBatch(tenantId, batchId));
      await dropFromIndex(tx, batch.routerId, batchId, voided);
    });
  }

  return { voided: voided.length, skipped, error };
}

/* ---------------------------------------------------------- activation */

/**
 * Called by router-health with the router's user list it already fetched.
 * Turns every unused code somebody has logged in with into an ordinary
 * voucher document, and takes it out of the index. Returns how many.
 *
 * One read when the router has no unused codes (the index document), which
 * is every router of every tenant that never generated anything.
 */
export async function activateGeneratedCodes(
  tenantId: string,
  routerId: string,
  users: HotspotUser[],
  parseExpiry: (comment: string | undefined) => Date | null
): Promise<number> {
  const index = await readIndex(tenantId, routerId);
  if (Object.keys(index).length === 0) return 0;

  const found = findActivations(index, users, parseExpiry);
  if (found.length === 0) return 0;

  const byBatch = new Map<string, typeof found>();
  for (const a of found) {
    if (!byBatch.has(a.batchId)) byBatch.set(a.batchId, []);
    byBatch.get(a.batchId)!.push(a);
  }

  let activated = 0;
  for (const [batchId, items] of byBatch) {
    activated += await db().transaction(async (tx) => {
      const batch = await readBatch(tenantId, batchId, tx);
      const done: string[] = [];
      if (!batch) {
        // The batch is gone; the entries are stale. Drop them.
        await dropFromIndex(tx, routerId, batchId, items.map((i) => i.username));
        return 0;
      }
      const writes: Array<typeof vouchers.$inferInsert> = [];

      const now = new Date();
      const expiryOf = new Map(items.map((i) => [i.username, i.expiresAt]));
      const codes = batch.codes.map((c) => {
        const expiresAt = expiryOf.get(c.username);
        if (!expiresAt || c.status !== "unused") return c;
        const voucherId = generatedVoucherId(batchId, c.username);
        // The batch row is locked for this transaction, and the code's own
        // status is what guards against writing a second voucher - it is no
        // longer "unused" afterwards.
        writes.push({
          id: voucherId,
          source: "generated",
          batchId,
          generatedAt: batch.createdAt,
          userId: null,
          userEmail: null,
          planId: batch.plan.id,
          planName: batch.plan.name,
          // First use is when a printed card counts as sold. Summed by
          // getTenantStats beside `payments`, never written into it.
          cashSaleKobo: batch.plan.priceKobo,
          locationId: batch.locationId,
          locationName: batch.locationName,
          tenantId,
          username: c.username,
          password: c.password,
          deviceMac: null,
          duration: batch.plan.duration,
          dataLimit: batch.plan.dataLimit || null,
          sharedUsers: batch.plan.sharedUsers || null,
          dataLimitBytes: parseDataLimitBytes(batch.plan.dataLimit),
          renewalOf: null,
          status: expiresAt.getTime() > now.getTime() ? "active" : "expired",
          reference: "",
          retryCount: 0,
          // First use, which is when this credential entered circulation as
          // far as every count and list is concerned.
          createdAt: now,
          expiresAt,
        });
        done.push(c.username);
        return { ...c, status: "active" as const, voucherId, activatedAt: now };
      });

      // Entries for codes no longer unused (voided meanwhile, say) are
      // stale too, and are dropped with the rest.
      const drop = items.map((i) => i.username);
      for (const v of writes) {
        const { id: _id, ...replace } = v;
        await tx.insert(vouchers).values(v).onConflictDoUpdate({ target: vouchers.id, set: replace });
      }
      await tx.update(voucherBatches).set(codesWrite(codes, batch.plan.priceKobo)).where(theBatch(tenantId, batchId));
      await dropFromIndex(tx, routerId, batchId, drop);
      return done.length;
    });
  }
  return activated;
}

/** Batches on this router whose run died, for router-health to finish. */
export async function resumeStalledBatches(tenantId: string, routerId: string): Promise<number> {
  // Equality on state only, routerId filtered in memory: a second equality
  // would want a composite index for a handful of documents.
  const rows = await db()
    .select()
    .from(voucherBatches)
    .where(
      and(eq(voucherBatches.tenantId, tenantId), eq(voucherBatches.state, "minting"), eq(voucherBatches.routerId, routerId))
    )
    .limit(20);
  let resumed = 0;
  for (const row of rows) {
    const batch = parseBatch(row);
    if (!batchNeedsResume(batch)) continue;
    if (await runBatchIfDue(tenantId, batch.id)) resumed++;
  }
  return resumed;
}

/* ------------------------------------------------------------- credits */

export interface CreditLedgerEntry {
  id: string;
  delta: number;
  /** `purchase` is credits a tenant bought online; `grant` is a superadmin's. */
  kind: "grant" | "purchase" | "consume" | "release" | "deduct";
  batchId: string | null;
  note: string | null;
  byEmail: string | null;
  /** Kobo the platform was paid off-platform for a manual grant; null if none. */
  amountReceivedKobo: number | null;
  createdAt: string;
}

/**
 * A superadmin changes a tenant's credit balance: a grant after a bank
 * transfer while online payments are down, a goodwill top-up, or a
 * correction. Later, the payment service posts a grant with a provider
 * reference here, and nothing else changes. A balance may not go negative.
 *
 * `amountReceivedKobo` is what the tenant paid for a manual grant, by
 * transfer or cash, so the platform's income from top-ups is on record
 * while it cannot be a payment. Grants only: a deduct is a correction, not
 * a refund. An online top-up must never set it, because its money will be
 * in `payments` and would be counted twice.
 */
export async function adjustCredits(params: {
  tenantId: string;
  delta: number;
  note: string;
  by: { uid: string; email: string | null };
  amountReceivedKobo?: number | null;
}): Promise<number> {
  const { tenantId, delta } = params;
  const amountReceivedKobo = params.amountReceivedKobo ?? null;
  if (!Number.isInteger(delta) || delta === 0) throw new GenerationError("Enter a whole number of credits.");
  if (amountReceivedKobo !== null && (delta < 0 || !Number.isInteger(amountReceivedKobo) || amountReceivedKobo <= 0)) {
    throw new GenerationError("An amount received goes with a grant, and must be more than zero.");
  }
  if (!(await readTenantFields(tenantId))) throw new GenerationError("Tenant not found", 404, "not-found");
  return db().transaction(async (tx) => {
    const balance = await lockBalance(tx, tenantId);
    const next = balance + delta;
    if (next < 0) {
      throw new GenerationError(`That would leave ${next} credits. The balance is ${balance}.`);
    }
    await addToBalance(tx, tenantId, delta);
    const entryId = newId();
    if (amountReceivedKobo !== null) {
      // Money the platform was paid, so it goes on the revenue ledger too,
      // in this transaction (lib/platform-revenue.ts).
      await tx.insert(platformRevenue).values({
        id: revenueEntryId("credit-grant", entryId),
        ...creditGrantRevenue({ ledgerEntryId: entryId, tenantId, amountReceivedKobo, at: new Date() }),
      });
    }
    await tx.insert(creditLedger).values({
      id: entryId,
      tenantId,
      meter: GENERATION_METER,
      delta,
      kind: delta > 0 ? "grant" : "deduct",
      batchId: null,
      by: params.by,
      note: params.note,
      amountReceivedKobo,
      source: { kind: "manual" },
      createdAt: new Date(),
    });
    return next;
  });
}

/**
 * Credits a tenant bought online, added inside the transaction that applies
 * their billing charge (lib/billing-charges.ts), so the charge, the balance,
 * the ledger entry and the revenue entry all move together. Reads before it
 * writes, so call it before the caller's own writes. The ledger entry's id
 * is the charge reference: one purchase can only ever add its credits once.
 */
export async function addPurchasedCredits(
  tx: Tx,
  params: { tenantId: string; credits: number; reference: string; email: string }
): Promise<number> {
  const { tenantId, credits, reference } = params;
  const balance = await addToBalance(tx, tenantId, credits);
  await tx
    .insert(creditLedger)
    .values({
      id: `charge_${reference}`,
      tenantId,
      meter: GENERATION_METER,
      delta: credits,
      kind: "purchase",
      batchId: null,
      by: { uid: null, email: params.email },
      note: `Paid online, ${reference}`,
      // Not `amountReceivedKobo`: that is for money taken off-platform. This
      // one's money is the billing charge, whose revenue entry counts it.
      amountReceivedKobo: null,
      source: { kind: "purchase", reference },
      createdAt: new Date(),
    })
    .onConflictDoNothing();
  return balance;
}

export async function listCreditLedger(tenantId: string, max = 50): Promise<CreditLedgerEntry[]> {
  const rows = await db()
    .select()
    .from(creditLedger)
    .where(eq(creditLedger.tenantId, tenantId))
    .orderBy(desc(creditLedger.createdAt), desc(byteOrder(creditLedger.id)))
    .limit(max);
  return rows.map((d) => ({
    id: d.id,
    delta: d.delta,
    kind: d.kind as CreditLedgerEntry["kind"],
    batchId: d.batchId,
    note: d.note,
    byEmail: (d.by as { email?: string | null } | null)?.email ?? null,
    amountReceivedKobo: d.amountReceivedKobo,
    createdAt: d.createdAt.toISOString(),
  }));
}
