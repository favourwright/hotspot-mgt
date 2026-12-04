/**
 * How many rows of a router's /admin/users need attention, counted by
 * router-health every tick, and the platform told when that does not clear.
 *
 * The owner sees "N users need attention" only when they open the page. The
 * false ones on gex (2026-12-04) were found because a tenant sent a
 * screenshot. This counts the same rows with the page's own logic
 * (`mergeRows` in lib/hotspot-users.ts) so that a router stuck above zero
 * reaches the platform operator first: `routers.attentionSince` marks when
 * it went above zero, and once that is an hour old one
 * `platform.router_attention` email goes out (`attentionAlertedAt`).
 * Back to zero clears both, so the next time is a new alert.
 *
 * Bounded, unlike the page: the vouchers read are the ones that can still
 * produce drift soon (active, failed, or ended in the last two days), at
 * most 2,000 per router. A voucher that ended longer ago and is still
 * enabled on the router shows on the page but not here.
 */
import { and, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { plans as plansTable, routers as routersTable, vouchers } from "@/lib/db-schema";
import { parseRow } from "@/lib/db-rows";
import { VoucherSchema, type Voucher } from "@/types/schemas";
import type { HotspotUser } from "@/lib/mikrotik";
import { mergeRows, type RowClock } from "@/lib/hotspot-users";

/** How long a router may stay above zero before the platform hears. */
export const ATTENTION_ALERT_AFTER_MS = 60 * 60 * 1000;

const RECENT_MS = 2 * 24 * 60 * 60 * 1000;
const VOUCHER_LIMIT = 2000;

export interface RouterAttention {
  count: number;
  /** `USERNAME: reason`, the first few, for the email. */
  samples: string[];
}

export async function countRouterAttention(
  tenantId: string,
  locationIds: string[],
  users: HotspotUser[],
  rowClock: RowClock,
  now: Date
): Promise<RouterAttention> {
  if (locationIds.length === 0) return { count: 0, samples: [] };
  const since = new Date(now.getTime() - RECENT_MS);

  const [voucherRows, planRows] = await Promise.all([
    db()
      .select()
      .from(vouchers)
      .where(
        and(
          eq(vouchers.tenantId, tenantId),
          inArray(vouchers.locationId, locationIds),
          isNull(vouchers.archivedAt),
          or(
            inArray(vouchers.status, ["active", "failed"]),
            gt(vouchers.expiresAt, since),
            gt(vouchers.createdAt, since)
          )
        )
      )
      .orderBy(desc(vouchers.createdAt))
      .limit(VOUCHER_LIMIT),
    db()
      .select({
        id: plansTable.id,
        routerDurationValue: plansTable.routerDurationValue,
        routerDurationUnit: plansTable.routerDurationUnit,
      })
      .from(plansTable)
      .where(and(eq(plansTable.tenantId, tenantId), inArray(plansTable.locationId, locationIds))),
  ]);

  const rows = mergeRows(
    users,
    voucherRows.map((r) => parseRow(VoucherSchema, "vouchers", r) as Voucher),
    planRows.map((p) => ({ ...p, routerDurationUnit: p.routerDurationUnit as "h" | "d" })),
    now,
    rowClock
  ).filter((r) => r.drift !== null);

  return {
    count: rows.length,
    samples: rows.slice(0, 10).map((r) => `${r.username}: ${r.drift}`),
  };
}

/** What to do with this tick's count, given what is stored. Pure. */
export function attentionTransition(
  stored: { attentionSince: Date | null; attentionAlertedAt: Date | null },
  count: number,
  now: Date
): { attentionSince: Date | null; attentionAlertedAt: Date | null; alert: boolean } {
  if (count === 0) return { attentionSince: null, attentionAlertedAt: null, alert: false };
  const since = stored.attentionSince ?? now;
  const due =
    !stored.attentionAlertedAt && now.getTime() - since.getTime() >= ATTENTION_ALERT_AFTER_MS;
  return {
    attentionSince: since,
    attentionAlertedAt: due ? now : stored.attentionAlertedAt,
    alert: due,
  };
}

export async function storeRouterAttention(
  tenantId: string,
  routerId: string,
  count: number,
  next: { attentionSince: Date | null; attentionAlertedAt: Date | null }
): Promise<void> {
  await db()
    .update(routersTable)
    .set({ attentionCount: count, ...next })
    .where(and(eq(routersTable.tenantId, tenantId), eq(routersTable.id, routerId)));
}
