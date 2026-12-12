/**
 * Keyset paging for a list a table header can sort (lib/table-sort.ts).
 *
 * Every paged list orders by `(created_at, id)`, newest first, behind a
 * `<millis>_<id>` cursor (lib/transactions.ts explains why both halves).
 * This adds the other orders a header asks for without giving that up:
 *
 * - **By date, either way.** The same cursor, compared the other way for
 *   oldest first.
 * - **By a value** (an amount, a retry count, a retry time): ordered by the
 *   value, then newest first among equals, so ties still have one fixed
 *   order and the cursor `v<value>_<millis>_<id>` names a position in it.
 *   Rows with no value come last whichever way (`v` with an empty value).
 *
 * A value is always a number in SQL (a time becomes epoch milliseconds,
 * truncated as a JS Date holds it), so one keyset serves every column.
 * A cursor from another order does not decode for this one and reads as
 * no cursor: page one, never a wrong page.
 */

import { asc, desc, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { byteOrder } from "@/lib/db-rows";
import type { SortDirection } from "@/lib/table-sort";

/** The two columns every paged table has. */
export interface PagedColumns {
  createdAt: AnyColumn;
  id: AnyColumn;
}

/** What a list is ordered by: its date, or a numeric value with a reader for the cursor. */
export type PageOrder<Row> =
  | { by: "date"; direction: SortDirection }
  | { by: "value"; direction: SortDirection; value: SQL; read: (row: Row) => number | null };

/** A timestamp column as epoch milliseconds, to sort by as a value. */
export function epochMillis(column: AnyColumn): SQL {
  return sql`(extract(epoch from date_trunc('milliseconds', ${column})) * 1000)::bigint`;
}

interface Position {
  value: number | null;
  createdAt: Date;
  id: string;
}

export function encodePageCursor<Row extends { createdAt: Date; id: string }>(
  order: PageOrder<Row>,
  row: Row
): string {
  const base = `${row.createdAt.getTime()}_${row.id}`;
  if (order.by === "date") return base;
  const value = order.read(row);
  return `v${value ?? ""}_${base}`;
}

function decodePageCursor<Row>(order: PageOrder<Row>, cursor: string): Position | null {
  let rest = cursor;
  let value: number | null = null;
  if (order.by === "value") {
    if (!rest.startsWith("v")) return null;
    const cut = rest.indexOf("_");
    if (cut < 1) return null;
    const raw = rest.slice(1, cut);
    value = raw === "" ? null : Number(raw);
    if (value !== null && !Number.isFinite(value)) return null;
    rest = rest.slice(cut + 1);
  } else if (rest.startsWith("v")) {
    return null;
  }
  // The first underscore, not the last: ids may contain one.
  const separator = rest.indexOf("_");
  if (separator <= 0) return null;
  const millis = Number(rest.slice(0, separator));
  const id = rest.slice(separator + 1);
  if (!Number.isFinite(millis) || !id) return null;
  return { value, createdAt: new Date(millis), id };
}

/** `ORDER BY` for `order`. */
export function pageOrderBy<Row>(table: PagedColumns, order: PageOrder<Row>): SQL[] {
  const newestFirst = [desc(table.createdAt), desc(byteOrder(table.id))];
  if (order.by === "date") {
    return order.direction === "desc" ? newestFirst : [asc(table.createdAt), asc(byteOrder(table.id))];
  }
  return [sql`${order.value} ${sql.raw(order.direction)} nulls last`, ...newestFirst];
}

/** The rows after `cursor` in `order`, or undefined when there is no usable cursor. */
export function pageAfter<Row>(table: PagedColumns, order: PageOrder<Row>, cursor: string | null | undefined): SQL | undefined {
  const at = cursor ? decodePageCursor(order, cursor) : null;
  if (!at) return undefined;
  const time = sql`${at.createdAt.toISOString()}::timestamptz`;
  const id = sql`${at.id} collate "C"`;
  const olderTie = sql`(${table.createdAt}, ${table.id} collate "C") < (${time}, ${id})`;
  if (order.by === "date") {
    return order.direction === "desc" ? olderTie : sql`(${table.createdAt}, ${table.id} collate "C") > (${time}, ${id})`;
  }
  if (at.value === null) return sql`(${order.value} is null and ${olderTie})`;
  const beyond = order.direction === "desc" ? sql`${order.value} < ${at.value}` : sql`${order.value} > ${at.value}`;
  return sql`(${beyond} or (${order.value} = ${at.value} and ${olderTie}) or ${order.value} is null)`;
}
