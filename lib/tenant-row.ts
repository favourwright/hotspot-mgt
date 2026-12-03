import { eq } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import { tenants } from "@/lib/db-schema";
import { reviveDates } from "@/lib/db-rows";

export type TenantRow = typeof tenants.$inferSelect;

/** A tenant's row, or null. Unparsed: callers want a few fields each. */
export async function readTenantRow(tenantId: string): Promise<TenantRow | null> {
  const [row] = await db().select().from(tenants).where(eq(tenants.id, tenantId));
  return row ?? null;
}

/**
 * Changes some of a tenant's fields and stamps updatedAt (now, unless the
 * values carry their own). Returns the slug
 * (for invalidateTenant), or null when there is no such tenant, which is
 * what Firestore's update() threw on.
 */
export async function updateTenantRow(
  tenantId: string,
  values: Partial<Omit<TenantRow, "id" | "createdAt">>
): Promise<string | null> {
  const [row] = await db()
    .update(tenants)
    .set({ updatedAt: new Date(), ...values })
    .where(eq(tenants.id, tenantId))
    .returning({ slug: tenants.slug });
  return row?.slug ?? null;
}

/**
 * A tenant's row the way its document used to read: null columns left out
 * (as fields the document never had), nested times as Dates. For the code
 * that reads a few fields with `??` and `?.`; undefined when there is no
 * tenant.
 */
export async function readTenantFields(
  tenantId: string
): Promise<TenantFields | undefined> {
  const row = await readTenantRow(tenantId);
  return row ? asTenantFields(row) : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TenantFields = Record<string, any>;

function asTenantFields(row: TenantRow): TenantFields {
  return Object.fromEntries(Object.entries(reviveDates("tenants", row)).filter(([, v]) => v !== null));
}

/**
 * The same, read inside a transaction and locked until it ends: the
 * Postgres form of reading the tenant document in a Firestore transaction,
 * so two writers of one tenant go one after the other instead of the second
 * retrying.
 */
export async function lockTenantFields(tx: Tx, tenantId: string): Promise<TenantFields | undefined> {
  const [row] = await tx.select().from(tenants).where(eq(tenants.id, tenantId)).for("update");
  return row ? asTenantFields(row) : undefined;
}

/** Changes some of a tenant's fields inside a transaction. Stamps nothing. */
export async function setTenantFields(
  tx: Tx,
  tenantId: string,
  values: Partial<Omit<TenantRow, "id" | "createdAt">>
): Promise<void> {
  await tx.update(tenants).set(values).where(eq(tenants.id, tenantId));
}
