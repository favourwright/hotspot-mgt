import { randomInt } from "node:crypto";
import { sql, type AnyColumn } from "drizzle-orm";
import type { ZodType } from "zod";

/**
 * Turning a Postgres row into what the Firestore code used to get from a
 * document, so the Zod schemas and their callers do not change.
 *
 * Two differences need bridging:
 *
 * - **Null for absent.** A column cannot be absent, only null. A Zod field
 *   that is `.optional()` but not `.nullable()` rejects null, where the
 *   Firestore document simply had no such field. `dropRejectedNulls` removes
 *   those, and only those.
 * - **Times inside jsonb.** jsonb has no time type, so a time nested in an
 *   object is an ISO string (`renewal.previousExpiresAt`). `reviveDates`
 *   turns the ones listed in NESTED_DATES back into Dates.
 */

/**
 * Where a time sits inside a jsonb column, per table: `column.a.b`, `*` for
 * any one map key (a key may itself contain dots), `[]` for array items.
 * Shared with the copy (scripts/pg-copy/spec.mts), which refuses a nested
 * Timestamp at a path not listed here.
 */
export const NESTED_DATES: Record<string, string[]> = {
  tenants: [
    "scheduledPlanChange.effectiveAt",
    "scheduledPlanChange.requestedAt",
    "overflow.startsAt",
    "customerLimitNotice.sentAt",
  ],
  vouchers: ["renewal.previousExpiresAt"],
  billingTermsLog: ["terms.startsAt"],
  fulfilments: ["intent.expiresAt", "intent.voucherBase.renewal.previousExpiresAt"],
  voucherBatches: ["codes.[].activatedAt", "codes.[].voidedAt"],
  emailConfig: ["templates.*.updatedAt"],
  // voucher-reap's retry list (lib/cron-jobs.ts).
  cronState: ["data.retry.[].firstFailedAt"],
};

/** Matches a concrete path, one entry per key (`[]` for an array item), against a pattern. */
export function pathMatches(pattern: string, path: string[]): boolean {
  const p = pattern.split(".");
  return p.length === path.length && p.every((seg, i) => seg === "*" || seg === path[i]);
}

/** ISO strings at the table's NESTED_DATES paths become Dates. Returns a copy. */
export function reviveDates<T extends Record<string, unknown>>(table: string, row: T): T {
  const patterns = NESTED_DATES[table];
  if (!patterns) return row;
  const walk = (value: unknown, path: string[]): unknown => {
    if (typeof value === "string" && patterns.some((p) => pathMatches(p, path))) return new Date(value);
    if (Array.isArray(value)) return value.map((v) => walk(v, [...path, "[]"]));
    if (value && typeof value === "object" && !(value instanceof Date)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, [...path, k])]));
    }
    return value;
  };
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, walk(v, [k])])) as T;
}

/** Removes null from fields whose Zod schema does not accept null, as if absent. */
export function dropRejectedNulls(
  shape: Record<string, ZodType>,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null && shape[key] && !shape[key].safeParse(null).success) continue;
    out[key] = value;
  }
  return out;
}

/** A row, parsed by the schema that used to parse its document. */
export function parseRow<S extends ZodType & { shape: Record<string, ZodType> }>(
  schema: S,
  table: string,
  row: Record<string, unknown>,
): ReturnType<S["parse"]> {
  return schema.parse(dropRejectedNulls(schema.shape, reviveDates(table, row))) as ReturnType<S["parse"]>;
}

/**
 * Ids in byte order, which is Firestore's document order; Postgres's default
 * collation sorts mixed-case ids differently. For ordering only.
 */
export const byteOrder = (column: AnyColumn) => sql`${column} collate "C"`;

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A new row id in the shape Firestore's auto-ids had (20 characters of
 * [A-Za-z0-9]), so ids made before and after the move look alike to
 * everything that stores, logs or matches them.
 */
export function newId(): string {
  let id = "";
  for (let i = 0; i < 20; i++) id += ID_CHARS[randomInt(ID_CHARS.length)];
  return id;
}

/**
 * Rows after a cursor in a `createdAt desc, id desc` list: strictly before
 * (at, id), with ids in byte order as Firestore's document names were, so a
 * cursor issued by the Firestore version lands on the same row.
 */
export function keysetBefore(timeColumn: AnyColumn, idColumn: AnyColumn, at: Date, id: string) {
  return sql`(${timeColumn}, ${idColumn} collate "C") < (${at.toISOString()}::timestamptz, ${id} collate "C")`;
}

/**
 * Whether a query failed on a UNIQUE or primary key: Postgres code 23505.
 * Drizzle wraps the driver's error, so the cause is looked at too.
 */
export function isUniqueViolation(error: unknown): boolean {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 4; e = e.cause as typeof e, i++) {
    if (e.code === "23505") return true;
  }
  return false;
}
