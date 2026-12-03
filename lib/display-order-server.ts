import { and, eq, type SQL } from "drizzle-orm";
import { adminDb } from "@/lib/firebase-admin";
import { db } from "@/lib/db";
import { billingPlans, plans } from "@/lib/db-schema";

/**
 * Writing the order a person dragged a list into. The rules for reading it
 * back are in `lib/display-order.ts`.
 */

/**
 * The ids sent do not match the list as it stands: a plan was added, deleted
 * or archived since the page loaded, possibly in another tab. Writing the
 * order anyway would leave the newcomer with no position, or give a deleted
 * one a position nobody can see, so the caller is told to reload instead.
 */
export class StaleOrderError extends Error {
  constructor() {
    super("The list changed since this page loaded. Refresh and try again.");
    this.name = "StaleOrderError";
  }
}

/** The most ids one order may carry. Lists here hold a handful. */
export const MAX_ORDERED_ITEMS = 200;

/**
 * Give every document `scope` matches its position in `ids`.
 *
 * `scope` is the whole list being ordered - a location's plans, the active
 * billing plans - and `ids` must name exactly those documents, each once.
 * Read and written in one transaction, so an add or delete landing between
 * the check and the write retries rather than slipping through. Only
 * documents whose position actually changed are written.
 */
export async function writeDisplayOrder(
  scope: FirebaseFirestore.Query,
  ids: readonly string[]
): Promise<void> {
  if (new Set(ids).size !== ids.length) throw new StaleOrderError();

  await adminDb.runTransaction(async (tx) => {
    const snapshot = await tx.get(scope);
    if (snapshot.size !== ids.length) throw new StaleOrderError();

    const byId = new Map(snapshot.docs.map((doc) => [doc.id, doc]));
    if (ids.some((id) => !byId.has(id))) throw new StaleOrderError();

    ids.forEach((id, index) => {
      const doc = byId.get(id)!;
      if (doc.get("sortOrder") !== index) {
        tx.update(doc.ref, { sortOrder: index });
      }
    });
  });
}

/**
 * The position for a document joining the end of `scope`'s list: one past
 * the highest there, or 0 for an empty list.
 *
 * `null` when any document in the list has no position yet - a list nobody
 * has reordered. Unplaced documents sort after every placed one, so a
 * newcomer given a number would jump to the top of such a list; left
 * unplaced, it takes its fallback place among the others until the owner
 * first reorders, which places everything.
 */
export async function nextDisplayPosition(
  scope: FirebaseFirestore.Query
): Promise<number | null> {
  const snapshot = await scope.get();
  let highest = -1;
  for (const doc of snapshot.docs) {
    const value = doc.get("sortOrder");
    if (typeof value !== "number") return null;
    if (value > highest) highest = value;
  }
  return highest + 1;
}

/* -------------------------------------------------------------- Postgres */

/**
 * The Postgres versions, for tables that have moved off Firestore
 * (docs/plans/supabase-migration.md). Tenant plans still use the Firestore
 * versions above until they move; these then replace them.
 *
 * A scope is a table with an `id` and a `sortOrder`, and the condition that
 * picks out the list being ordered.
 */
export interface OrderScope {
  table: typeof plans | typeof billingPlans;
  where: SQL | undefined;
}

/**
 * Give every row `scope` matches its position in `ids`, under the same rules
 * as `writeDisplayOrder`. The rows are locked for the check and the write, so
 * an edit landing in between waits rather than slipping through. Only rows
 * whose position actually changed are written.
 */
export async function writeDisplayOrderSql(scope: OrderScope, ids: readonly string[]): Promise<void> {
  if (new Set(ids).size !== ids.length) throw new StaleOrderError();
  const { table } = scope;

  await db().transaction(async (tx) => {
    const rows = await tx
      .select({ id: table.id, sortOrder: table.sortOrder })
      .from(table)
      .where(scope.where)
      .for("update");
    if (rows.length !== ids.length) throw new StaleOrderError();

    const byId = new Map(rows.map((r) => [r.id, r.sortOrder]));
    if (ids.some((id) => !byId.has(id))) throw new StaleOrderError();

    for (const [index, id] of ids.entries()) {
      if (byId.get(id) !== index) {
        await tx.update(table).set({ sortOrder: index }).where(and(eq(table.id, id), scope.where));
      }
    }
  });
}

/** The Postgres `nextDisplayPosition`: one past the highest, 0 when empty, null when any row is unplaced. */
export async function nextDisplayPositionSql(scope: OrderScope): Promise<number | null> {
  const rows = await db().select({ sortOrder: scope.table.sortOrder }).from(scope.table).where(scope.where);
  let highest = -1;
  for (const { sortOrder } of rows) {
    if (sortOrder === null) return null;
    if (sortOrder > highest) highest = sortOrder;
  }
  return highest + 1;
}
