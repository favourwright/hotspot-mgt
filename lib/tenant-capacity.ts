/**
 * Creating something a tenant may only have so many of, without two
 * simultaneous requests both fitting into the last seat.
 *
 * Every limit on how many of a thing a tenant holds (routers, locations, the
 * one decision hook, webhook endpoints, active API keys) used to be a count
 * followed by a separate write. Two requests that counted before either wrote
 * both passed. For routers a connection test sat between the two, so the
 * window was seconds wide, not milliseconds.
 *
 * Here the count and the write happen in one transaction that first takes a
 * transaction-scoped advisory lock per tenant and resource. A second create
 * waits at the lock until the first commits; under READ COMMITTED its count,
 * taken after the wait, includes the first one's row. A count alone would
 * not do: nothing stops a row being inserted beside it.
 *
 * Every create of a limited resource must go through here, including the
 * ones with no limit on the tenant's plan: an unlimited create that skipped
 * the lock would still race a limited one after a plan change.
 */

import { count, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { AuthError } from "@/lib/auth-helpers";
import { db, type Tx } from "@/lib/db";

export type CapacityResource =
  | "routers"
  | "locations"
  | "hooks"
  | "webhookEndpoints"
  | "apiKeys"
  /** Customer-limit seats near the limit (lib/customer-seats.ts). */
  | "customerSeats";

/** An `AuthError`, so every route's existing error mapping returns its status. */
export class CapacityError extends AuthError {
  constructor(message: string, status: number = 409) {
    super(message, status);
    this.name = "CapacityError";
  }
}

/** Pure, so the boundary can be tested without a database: `null` is unlimited, never zero. */
export function hasRoom(current: number, allowed: number | null): boolean {
  return allowed === null || current < allowed;
}

export interface CapacityCheck {
  /** The rows the limit is measured against. */
  counted: { table: PgTable; where: SQL | undefined };
  /** `null` is unlimited. */
  allowed: number | null;
  fullMessage: string;
  fullStatus?: number;
}

/**
 * Runs `write` in a transaction only if every check has room, counted inside
 * that transaction after the lock is held. `extra` is for checks that are not
 * a count (one location per router, say): it runs after the lock and before
 * `write`, and throws to refuse.
 */
export async function createWithinCapacity<T>(params: {
  tenantId: string;
  resource: CapacityResource;
  checks: CapacityCheck[];
  extra?: (tx: Tx) => Promise<void>;
  write: (tx: Tx) => Promise<T>;
}): Promise<T> {
  return db().transaction(async (tx) => {
    // First, and always: this is what puts two creates in a queue.
    const key = `capacity:${params.tenantId}:${params.resource}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);

    for (const check of params.checks) {
      if (check.allowed === null) continue;
      const [row] = await tx.select({ n: count() }).from(check.counted.table).where(check.counted.where);
      if (!hasRoom(row.n, check.allowed)) {
        throw new CapacityError(check.fullMessage, check.fullStatus ?? 409);
      }
    }
    if (params.extra) await params.extra(tx);
    return params.write(tx);
  });
}
