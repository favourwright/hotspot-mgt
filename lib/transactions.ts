/**
 * The transactions list, paged and totalled by Firestore rather than in
 * memory.
 *
 * The page this feeds used to fetch every payment a tenant had ever taken
 * and filter the array in the browser. That works at twenty payments and is
 * the shape of the read-quota incident at twenty thousand, so status and
 * date are `where` clauses now, the rows arrive a page at a time behind a
 * cursor, and the totals come from aggregations that read the matching
 * documents without sending them.
 *
 * The one thing Firestore cannot do is substring search, so the page's
 * search box is a *lookup* (see `lookupTransactions`) rather than a filter:
 * an exact reference or email, answered by its own query. Pretending
 * otherwise would mean a search box that only sees the page you happen to
 * be on.
 */

import { and, count, desc, eq, gte, lte, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/lib/db-schema";
import { byteOrder, keysetBefore, parseRow } from "@/lib/db-rows";
import { PaymentSchema } from "@/types/schemas";
import { startOfTodayInDisplayZone } from "@/lib/utils";
import { Payment } from "@/types/schemas";

type PaymentStatus = Payment["status"];

export const TRANSACTIONS_PAGE_SIZE = 25;

export interface TransactionFilters {
  status: PaymentStatus | null;
  /**
   * One location's payments, or every location's when null. A scope rather
   * than a view: unlike the dates, the "today" figures follow it too, since
   * an owner looking at one site wants that site's today.
   */
  locationId: string | null;
  /** Inclusive, in the viewer's day terms - the caller resolves the zone. */
  from: Date | null;
  to: Date | null;
}

/**
 * A page boundary, as `<millis>_<documentId>`.
 *
 * The document id is half the cursor on purpose. Ordering by `createdAt`
 * alone has ties - two vouchers bought in the same second are not rare on a
 * busy portal - and a cursor that cannot tell them apart either repeats a
 * row on the next page or skips one.
 */
function encodeCursor(payment: Payment): string {
  return `${payment.createdAt.getTime()}_${payment.id}`;
}

function decodeCursor(
  cursor: string
): { createdAt: Date; id: string } | null {
  // The FIRST underscore, not the last. Payment ids are themselves
  // `hs_<millis>_<random>`, so splitting from the right put part of the id
  // into the timestamp, made it NaN, and silently dropped the cursor - the
  // next page was the first page, for ever.
  const separator = cursor.indexOf("_");
  if (separator <= 0) return null;

  const millis = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isFinite(millis) || !id) return null;

  return { createdAt: new Date(millis), id };
}

function applyFilters(tenantId: string, filters: TransactionFilters, extra?: SQL): SQL | undefined {
  return and(
    eq(payments.tenantId, tenantId),
    filters.status ? eq(payments.status, filters.status) : undefined,
    filters.locationId ? eq(payments.locationId, filters.locationId) : undefined,
    filters.from ? gte(payments.createdAt, filters.from) : undefined,
    filters.to ? lte(payments.createdAt, filters.to) : undefined,
    extra
  );
}

const toPayment = (r: typeof payments.$inferSelect) => parseRow(PaymentSchema, "payments", r) as Payment;

export interface TransactionPage {
  payments: Payment[];
  /** Null when this is the last page. */
  nextCursor: string | null;
}

export async function queryTransactions(params: {
  tenantId: string;
  filters: TransactionFilters;
  cursor?: string | null;
  pageSize?: number;
}): Promise<TransactionPage> {
  const pageSize = params.pageSize ?? TRANSACTIONS_PAGE_SIZE;

  const decoded = params.cursor ? decodeCursor(params.cursor) : null;
  // The id is the tiebreaker the cursor depends on: two payments in the
  // same millisecond would otherwise repeat a row or skip one.
  const rows = await db()
    .select()
    .from(payments)
    .where(
      applyFilters(
        params.tenantId,
        params.filters,
        decoded ? keysetBefore(payments.createdAt, payments.id, decoded.createdAt, decoded.id) : undefined
      )
    )
    .orderBy(desc(payments.createdAt), desc(byteOrder(payments.id)))
    // One more than asked for, so "is there a next page" is answered
    // without a second query or a count.
    .limit(pageSize + 1);
  const page = rows.slice(0, pageSize).map(toPayment);
  const hasMore = rows.length > pageSize;

  return {
    payments: page,
    nextCursor:
      hasMore && page.length > 0
        ? encodeCursor(page[page.length - 1])
        : null,
  };
}

export interface TransactionTotals {
  /** Rows matching the filter, whatever their status. */
  count: number;
  /** Kobo actually collected: successful charges only. */
  collectedKobo: number;
  /** Today, in the display zone, ignoring any date filter. */
  todayCount: number;
  todayCollectedKobo: number;
  /**
   * What those successful charges left the tenant: their share after the
   * provider's fee where they bear it (lib/sale-fees.ts). A fee still
   * unreported counts their share as split; `feesPending` says how many.
   */
  earnedKobo: number;
  feesPending: number;
}

/**
 * The figures behind the cards, read without sending the documents.
 *
 * Money totals count successful charges only, however the list is filtered.
 * A pending row summed into revenue reads as money that has not arrived, and
 * a failed one as money that never will.
 *
 * Today deliberately ignores the date filter: it is a fixed reference point
 * next to the filtered figures, not another view of them. It does follow the
 * location, which says whose figures these are rather than which window of
 * them. It is also a real
 * Lagos day rather than the server's UTC one - see
 * `startOfTodayInDisplayZone`.
 */
export async function getTransactionTotals(params: {
  tenantId: string;
  filters: TransactionFilters;
}): Promise<TransactionTotals> {
  const todayStart = startOfTodayInDisplayZone();

  // When the list is filtered to a status that is not "success", there is
  // no money to total - showing the all-time collected figure next to a
  // list of failed charges reads as though those charges collected it.
  const collectedApplies =
    params.filters.status === null || params.filters.status === "success";

  const total = sql<number>`coalesce(sum(${payments.amount}), 0)`.mapWith(Number);
  // The same rule as `saleNet`: an unsplit sale is all the tenant's, as the
  // table shows it; a split one is their share less their part of the fee.
  const earned = sql<number>`coalesce(sum(case when ${payments.payeeReference} is null then ${payments.amount}
    else coalesce(${payments.tenantShareKobo}, 0) - coalesce(${payments.tenantFeeKobo}, 0) end), 0)`.mapWith(Number);
  const feesPending = sql<number>`count(*) filter (where ${payments.payeeReference} is not null
    and ${payments.tenantShareKobo} is not null and ${payments.tenantFeeKobo} is null)`.mapWith(Number);
  const [[filtered], collected, [today]] = await Promise.all([
    db().select({ n: count() }).from(payments).where(applyFilters(params.tenantId, params.filters)),
    collectedApplies
      ? db()
          .select({ total, earned, feesPending })
          .from(payments)
          .where(applyFilters(params.tenantId, { ...params.filters, status: "success" }))
      : null,
    db()
      .select({ n: count(), total })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, params.tenantId),
          params.filters.locationId ? eq(payments.locationId, params.filters.locationId) : undefined,
          eq(payments.status, "success"),
          gte(payments.createdAt, todayStart)
        )
      ),
  ]);

  return {
    count: filtered.n,
    collectedKobo: collected ? collected[0].total : 0,
    todayCount: today.n,
    todayCollectedKobo: today.total,
    earnedKobo: collected ? collected[0].earned : 0,
    feesPending: collected ? collected[0].feesPending : 0,
  };
}

/**
 * Find a payment by exactly what someone pasted in.
 *
 * A payment reference or a customer's email address, both matched whole.
 * Firestore has no substring or case-insensitive matching, so a partial
 * email finds nothing - which is why the field says "lookup" and not
 * "search", and why it returns rows rather than filtering the page.
 */
export async function lookupTransactions(params: {
  tenantId: string;
  term: string;
}): Promise<Payment[]> {
  const term = params.term.trim();
  if (!term) return [];

  const mine = eq(payments.tenantId, params.tenantId);
  const [byReference, byEmail] = await Promise.all([
    db().select().from(payments).where(and(mine, eq(payments.reference, term))).orderBy(byteOrder(payments.id)).limit(25),
    db()
      .select()
      .from(payments)
      .where(and(mine, eq(payments.userEmail, term.toLowerCase())))
      .orderBy(desc(payments.createdAt), desc(byteOrder(payments.id)))
      .limit(25),
  ]);

  // Both can match when someone pastes something that is somehow each, so
  // the ids are deduped rather than assumed disjoint.
  const seen = new Set<string>();
  return [...byReference, ...byEmail]
    .filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    })
    .map(toPayment);
}
