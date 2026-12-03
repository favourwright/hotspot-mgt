import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { tenants } from "@/lib/db-schema";

export type TenantRow = typeof tenants.$inferSelect;

/** A tenant's row, or null. Unparsed: callers want a few fields each. */
export async function readTenantRow(tenantId: string): Promise<TenantRow | null> {
  const [row] = await db().select().from(tenants).where(eq(tenants.id, tenantId));
  return row ?? null;
}

/**
 * Changes some of a tenant's fields and stamps updatedAt. Returns the slug
 * (for invalidateTenant), or null when there is no such tenant, which is
 * what Firestore's update() threw on.
 */
export async function updateTenantRow(
  tenantId: string,
  values: Partial<Omit<TenantRow, "id" | "createdAt">>
): Promise<string | null> {
  const [row] = await db()
    .update(tenants)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(tenants.id, tenantId))
    .returning({ slug: tenants.slug });
  return row?.slug ?? null;
}
