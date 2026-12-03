/**
 * The overflow terms each tenant is held to, and the record of every change.
 *
 * `Tenant.overflow` holds the current terms (`TenantOverflowTerms`,
 * lib/overflow.ts): the rate and the limit as they were when the tenant was
 * told, their choice at the limit, and when charging may begin. A later edit
 * of their plan does not reach them; moving plan does, because a plan card
 * states its terms.
 *
 * `billingTermsLog` gets an entry for every change, in the same transaction:
 * the notice that gave them (lib/overflow-notice.ts), the
 * owner's own choice, and plan changes. Append-only and never deleted, because
 * a dispute is about the terms in force that month, not today's.
 */

import { db, type Tx } from "@/lib/db";
import { billingTermsLog } from "@/lib/db-schema";
import { newId } from "@/lib/db-rows";
import { lockTenantFields, setTenantFields } from "@/lib/tenant-row";
import {
  OVERFLOW_TERMS_VERSION,
  parseOverflowTerms,
  type OverflowMode,
  type TenantOverflowTerms,
} from "@/lib/overflow";

/** Who or what changed a tenant's terms. */
/** "auto": started at the limit by the purchase check (lib/overflow-notice.ts). "notice" is from before that. */
export type TermsSource = "auto" | "notice" | "owner" | "plan_change" | "signup" | "superadmin";

export interface TermsLogEntry {
  terms: TenantOverflowTerms;
  source: TermsSource;
  /** The uid that acted, or "system" for a notice or a scheduled plan change. */
  by: string;
  at: Date;
}

/** Writes the current terms and their log entry, inside the caller's transaction. */
export async function writeOverflowTerms(tx: Tx, tenantId: string, entry: TermsLogEntry): Promise<void> {
  await setTenantFields(tx, tenantId, { overflow: entry.terms, updatedAt: entry.at });
  await writeTermsLogEntry(tx, tenantId, entry);
}

/** Only the log entry, for a write that sets `overflow` itself (a plan change's update). */
export async function writeTermsLogEntry(tx: Tx, tenantId: string, entry: TermsLogEntry): Promise<void> {
  await tx.insert(billingTermsLog).values({ id: newId(), tenantId, ...entry });
}

export class OverflowNotOfferedError extends Error {}

/**
 * The owner's choice at the limit. Only for a tenant who has been given terms:
 * before that there is nothing to choose between. The rate, limit and start
 * date stay as they were told; the terms version is today's, because the
 * owner chose having read today's wording.
 */
export async function setOverflowMode(
  tenantId: string,
  mode: OverflowMode,
  by: string,
  now: Date = new Date()
): Promise<TenantOverflowTerms> {
  return db().transaction(async (tx) => {
    const current = parseOverflowTerms((await lockTenantFields(tx, tenantId))?.overflow);
    if (!current) throw new OverflowNotOfferedError("Overflow billing hasn't been offered to this business yet.");
    const terms: TenantOverflowTerms = { ...current, mode, termsVersion: OVERFLOW_TERMS_VERSION };
    await writeOverflowTerms(tx, tenantId, { terms, source: "owner", by, at: now });
    return terms;
  });
}
