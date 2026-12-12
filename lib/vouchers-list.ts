/**
 * The voucher lists, paged and counted by Firestore rather than in memory.
 *
 * `lib/transactions.ts` is the reference implementation and this is a
 * deliberate copy of it rather than a second design - same cursor shape,
 * same "totals come from aggregations", same "search is a lookup". Read that
 * file's comments first; only what differs is explained here.
 *
 * What this replaces: `/{slug}/admin/vouchers` and `/{slug}/admin/failed`
 * both called `getTenantVouchers(tenantId)` with no bound, so each page view
 * read and billed **every voucher the tenant had ever issued** and then
 * filtered the array in the browser. Unlike the per-request reads that the
 * caches now absorb, this one grows with the business rather than with
 * traffic: a tenant selling thirty vouchers a day crosses ten thousand rows
 * in under a year, and every visit to either page pays for all of them.
 *
 * Both pages share this module because they are the same query with a
 * different status, and the failed queue is the one that must not drift from
 * it: it is where a tenant goes when a customer has paid and got nothing.
 */

import { and, count, desc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { vouchers } from "@/lib/db-schema";
import { byteOrder, parseRow } from "@/lib/db-rows";
import { encodePageCursor, epochMillis, pageAfter, pageOrderBy, type PageOrder } from "@/lib/sorted-page";
import { DEFAULT_FAILED_VOUCHER_SORT, type FailedVoucherSort } from "@/lib/list-sorts";
import { VoucherSchema } from "@/types/schemas";
import { startOfTodayInDisplayZone } from "@/lib/utils";
import { Voucher } from "@/types/schemas";

type VoucherStatus = Voucher["status"];

export const VOUCHERS_PAGE_SIZE = 25;

/**
 * The failed queue is an exception list, not a history: a tenant works
 * through it rather than browsing it, and every retry is a round trip to a
 * router. A smaller page keeps "retry everything here" a reasonable thing to
 * press.
 */
export const FAILED_PAGE_SIZE = 20;

export interface VoucherFilters {
  status: VoucherStatus | null;
  /** One location's vouchers, or every location's when null. See TransactionFilters. */
  locationId: string | null;
  /** Inclusive, in the viewer's day terms - the caller resolves the zone. */
  from: Date | null;
  to: Date | null;
}

export const NO_VOUCHER_FILTERS: VoucherFilters = {
  status: null,
  locationId: null,
  from: null,
  to: null,
};

/**
 * A page boundary, as `<millis>_<documentId>` (lib/sorted-page.ts builds
 * it, with the value in front when sorting by retries or last retry).
 *
 * Same two traps as the transactions cursor, and the second one is not
 * theoretical here either: voucher ids are Firestore auto-ids, which contain
 * no underscore today, but splitting on the **first** one is what makes this
 * hold regardless of what ids look like later. See docs/architecture.md.
 *
 * The sorts are offered by the failed queue's headers (lib/list-sorts.ts);
 * the history is always newest first.
 */
function orderFor(sort: FailedVoucherSort): PageOrder<Voucher> {
  switch (sort.column) {
    case "retries":
      return { by: "value", direction: sort.direction, value: sql`${vouchers.retryCount}`, read: (v) => v.retryCount };
    case "last-retry":
      return {
        by: "value",
        direction: sort.direction,
        value: epochMillis(vouchers.lastRetryAt),
        read: (v) => v.lastRetryAt?.getTime() ?? null,
      };
    default:
      return { by: "date", direction: sort.direction };
  }
}

function applyFilters(tenantId: string, filters: VoucherFilters, extra?: SQL): SQL | undefined {
  return and(
    eq(vouchers.tenantId, tenantId),
    filters.status ? eq(vouchers.status, filters.status) : undefined,
    filters.locationId ? eq(vouchers.locationId, filters.locationId) : undefined,
    filters.from ? gte(vouchers.createdAt, filters.from) : undefined,
    filters.to ? lte(vouchers.createdAt, filters.to) : undefined,
    extra
  );
}

const toVoucher = (r: typeof vouchers.$inferSelect) => parseRow(VoucherSchema, "vouchers", r) as Voucher;

async function countVouchers(where: SQL | undefined): Promise<number> {
  const [row] = await db().select({ n: count() }).from(vouchers).where(where);
  return row.n;
}

export interface VoucherPage {
  vouchers: Voucher[];
  /** Null when this is the last page. */
  nextCursor: string | null;
}

export async function queryVouchers(params: {
  tenantId: string;
  filters: VoucherFilters;
  cursor?: string | null;
  pageSize?: number;
  /** Newest first when omitted. */
  sort?: FailedVoucherSort;
}): Promise<VoucherPage> {
  const pageSize = params.pageSize ?? VOUCHERS_PAGE_SIZE;
  const order = orderFor(params.sort ?? DEFAULT_FAILED_VOUCHER_SORT);

  // The id is the tiebreaker the cursor depends on. Two vouchers bought in
  // the same second is ordinary on a busy portal, and without it a cursor
  // that cannot break the tie repeats a row or skips one.
  const rows = await db()
    .select()
    .from(vouchers)
    .where(
      applyFilters(params.tenantId, params.filters, pageAfter(vouchers, order, params.cursor))
    )
    .orderBy(...pageOrderBy(vouchers, order))
    .limit(pageSize + 1);
  const page = rows.slice(0, pageSize).map(toVoucher);
  const hasMore = rows.length > pageSize;

  return {
    vouchers: page,
    nextCursor:
      hasMore && page.length > 0
        ? encodePageCursor(order, page[page.length - 1])
        : null,
  };
}

export interface VoucherTotals {
  /** Rows matching the filter, whatever their status. */
  count: number;
  /** Of those, the ones still running. Zero when the filter excludes them. */
  activeCount: number;
  /** Today, in the display zone, ignoring any date filter. */
  todayCount: number;
}

/**
 * The figures behind the cards, read without sending the documents.
 *
 * `activeCount` goes to zero when the list is filtered to a status that is
 * not "active", for the same reason the transactions page zeroes its
 * collected figure under a failed-only filter: a number next to a list it
 * does not describe reads as describing it.
 *
 * Today deliberately ignores the date filter - it is a fixed reference point
 * beside the filtered figures, not another view of them - but follows the
 * location, as the transactions page's does. It is a real
 * Lagos day, not the server's UTC one.
 *
 * Archived vouchers are counted. The reconciliation view in
 * `getTenantVouchersByLocation` filters them out because it is asking "what
 * should exist on the router"; this is asking "what did this business
 * sell", and an archived row is still a sale that happened.
 */
export async function getVoucherTotals(params: {
  tenantId: string;
  filters: VoucherFilters;
}): Promise<VoucherTotals> {
  const todayStart = startOfTodayInDisplayZone();

  const activeApplies =
    params.filters.status === null || params.filters.status === "active";

  const [filtered, active, today] = await Promise.all([
    countVouchers(applyFilters(params.tenantId, params.filters)),
    activeApplies
      ? countVouchers(applyFilters(params.tenantId, { ...params.filters, status: "active" }))
      : 0,
    countVouchers(
      and(
        eq(vouchers.tenantId, params.tenantId),
        params.filters.locationId ? eq(vouchers.locationId, params.filters.locationId) : undefined,
        gte(vouchers.createdAt, todayStart)
      )
    ),
  ]);

  return { count: filtered, activeCount: active, todayCount: today };
}

/** Just the row count, for the failed queue - it has no other figure. */
export async function getVoucherCount(params: {
  tenantId: string;
  filters: VoucherFilters;
}): Promise<number> {
  return countVouchers(applyFilters(params.tenantId, params.filters));
}

/**
 * Find a voucher by exactly what someone pasted in.
 *
 * A wifi username or a customer's email address, both matched whole.
 * Firestore has no substring or case-insensitive matching, so this cannot be
 * the old "search" box that filtered an array it had already downloaded -
 * that box only worked *because* the page read everything, which is the cost
 * this change exists to remove.
 *
 * Location is deliberately not searchable here: "which vouchers at this
 * location" is the location filter's job (`VoucherFilters.locationId`, by
 * id), and a lookup that silently needs the location's name typed perfectly
 * is worse than not offering it.
 */
export async function lookupVouchers(params: {
  tenantId: string;
  term: string;
}): Promise<Voucher[]> {
  const term = params.term.trim();
  if (!term) return [];

  const mine = eq(vouchers.tenantId, params.tenantId);
  const [byUsername, byEmail] = await Promise.all([
    db().select().from(vouchers).where(and(mine, eq(vouchers.username, term))).orderBy(byteOrder(vouchers.id)).limit(25),
    db()
      .select()
      .from(vouchers)
      .where(and(mine, eq(vouchers.userEmail, term.toLowerCase())))
      .orderBy(desc(vouchers.createdAt), desc(byteOrder(vouchers.id)))
      .limit(25),
  ]);

  // A username and an email can both match when someone pastes something
  // that is somehow each, so the ids are deduped rather than assumed
  // disjoint.
  const seen = new Set<string>();
  return [...byUsername, ...byEmail]
    .filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    })
    .map(toVoucher);
}
