/**
 * How many emails went out each day, so the superadmin emails page can show
 * today's count against the provider's daily sending limit, the way a tenant
 * sees their customers against their plan's limit.
 *
 * Mailtrap drops anything past its daily limit with an error and nothing
 * retries (`sendEmail` never throws), so without this the first sign of the
 * limit was a customer who never got their voucher. One document per UTC day,
 * `emailUsage/{YYYY-MM-DD}`, holding counters only: one write per send, and
 * the page reads seven documents.
 *
 * Counted per recipient, which is how the provider counts: a platform alert to
 * three addresses is three emails. `dropped` is a send refused for the daily
 * limit; `failed` is any other refusal.
 */
import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS } from "@/lib/firebase-collections";

export type EmailUsageOutcome = "sent" | "dropped" | "failed";

export interface EmailUsageDay {
  /** YYYY-MM-DD, UTC. */
  day: string;
  sent: number;
  dropped: number;
  failed: number;
}

export function usageDayKey(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** The provider's words when the day's quota is used up (docs/open-items.md). */
export function isDailyLimitError(error: string | undefined): boolean {
  return Boolean(error && /daily sending limit/i.test(error));
}

/**
 * Adds to today's counters. Never throws and never delays the caller more than
 * one write: the count is bookkeeping, and an email must not fail because of it.
 */
export async function recordEmailUsage(outcome: EmailUsageOutcome, recipients: number, at = new Date()): Promise<void> {
  if (recipients <= 0) return;
  const day = usageDayKey(at);
  try {
    await adminDb
      .collection(COLLECTIONS.EMAIL_USAGE)
      .doc(day)
      .set({ day, [outcome]: FieldValue.increment(recipients), updatedAt: at }, { merge: true });
  } catch (error) {
    console.error(`[email] usage for ${day} not recorded:`, error instanceof Error ? error.message : error);
  }
}

/** The last `days` days, oldest first, today last; a day with no sends reads as zeros. */
export async function getEmailUsage(days = 7, now = new Date()): Promise<EmailUsageDay[]> {
  const keys = Array.from({ length: days }, (_, i) => usageDayKey(new Date(now.getTime() - (days - 1 - i) * 86_400_000)));
  const count = (v: unknown) => (typeof v === "number" && v > 0 ? v : 0);
  try {
    const refs = keys.map((k) => adminDb.collection(COLLECTIONS.EMAIL_USAGE).doc(k));
    const snaps = await adminDb.getAll(...refs);
    return snaps.map((snap, i) => {
      const data = snap.data() ?? {};
      return { day: keys[i], sent: count(data.sent), dropped: count(data.dropped), failed: count(data.failed) };
    });
  } catch (error) {
    console.error("[email] usage not read:", error instanceof Error ? error.message : error);
    return keys.map((day) => ({ day, sent: 0, dropped: 0, failed: 0 }));
  }
}
