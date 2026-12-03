import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { reviveDates } from "@/lib/db-rows";
import { locations, plans, routers, vouchers } from "@/lib/db-schema";

/**
 * One of a tenant's locations, routers or plans by id, or null. Raw rows:
 * the routes that read them pick a few fields each, and the router row is
 * what lib/router-credentials.ts reads the login from.
 */
export async function readLocationRow(tenantId: string, id: string) {
  const [row] = await db().select().from(locations).where(and(eq(locations.tenantId, tenantId), eq(locations.id, id)));
  return row ?? null;
}

export async function readRouterRow(tenantId: string, id: string) {
  const [row] = await db().select().from(routers).where(and(eq(routers.tenantId, tenantId), eq(routers.id, id)));
  return row ?? null;
}

export async function readPlanRow(tenantId: string, id: string) {
  const [row] = await db().select().from(plans).where(and(eq(plans.tenantId, tenantId), eq(plans.id, id)));
  return row ?? null;
}

/**
 * A plan row as the plan routes have always answered with it: the fields a
 * document held (null ones left out, as absent ones were), no tenantId, and
 * times as ISO strings.
 */
export function planResponse(row: typeof plans.$inferSelect) {
  const { tenantId: _tenantId, createdAt, updatedAt, ...rest } = row;
  void _tenantId;
  return {
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null)),
    createdAt: createdAt?.toISOString(),
    updatedAt: updatedAt?.toISOString(),
  };
}

/** One voucher's row, or undefined. Raw: dates as Dates, absent fields null. */
export async function readVoucherRow(tenantId: string, id: string) {
  const [row] = await db().select().from(vouchers).where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.id, id)));
  return row;
}

/**
 * A voucher the way its document used to read: null columns left out, the
 * time inside `renewal` a Date. For code that reads a few fields loosely.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readVoucherFields(tenantId: string, id: string): Promise<Record<string, any> | undefined> {
  const row = await readVoucherRow(tenantId, id);
  if (!row) return undefined;
  return Object.fromEntries(Object.entries(reviveDates("vouchers", row)).filter(([, v]) => v !== null));
}
