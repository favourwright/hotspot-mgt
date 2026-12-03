/**
 * The one thing a superadmin decides about each email: whether it is sent.
 *
 * Content lives in code (`lib/email-content.ts`), so this is a switch per
 * catalog key and nothing else. One Firestore document holds every entry, so
 * a send costs a single read rather than one per email type. The catalog in
 * `lib/email-catalog.ts` stays the authority on *which* keys exist - anything
 * stored here for a key that is no longer in the catalog is ignored on read.
 *
 * The document is still `emailConfig/templates`, from when each entry also
 * held a Mailtrap template UUID. It was not renamed so that nothing had to be
 * migrated, and the reading rules below carry the old meaning forward:
 *
 * - **No entry at all: off.** Under the old scheme an email nobody had set up
 *   had no template and skipped, so a new email still ships silent until a
 *   superadmin switches it on. That is the point of the page.
 * - **An old entry (it still has a `templateId` field): on only if it was
 *   enabled AND had a template.** Those are exactly the emails that were
 *   being delivered before the change, so switching to in-code rendering
 *   starts sending nothing that was not already being sent - in particular
 *   it cannot turn on both `owner.voucher_sold` and `owner.sales_digest`
 *   where only one of them used to have a template.
 * - **A new entry: its `enabled` flag.** Saving a row from the page writes
 *   `enabled` and deletes `templateId`, so each entry moves to the plain
 *   meaning the first time anyone touches it.
 *
 * Above all three: a key flagged `alwaysOn` in the catalog reads as on
 * whatever is stored, including when the read fails.
 */

import { cache } from "react";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { emailConfig } from "@/lib/db-schema";
import {
  EMAIL_CATALOG,
  isAlwaysOn,
  isEmailKey,
  type EmailKey,
} from "@/lib/email-catalog";
import type { EmailSwitch } from "@/types/schemas";

const EMAIL_CONFIG_DOC = "templates";

export type EmailSwitchMap = Record<EmailKey, EmailSwitch>;

/** jsonb keeps times as ISO strings. */
function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value);
  return null;
}

/** The reading rules in the header, as a pure function so they can be tested. */
export function readSwitch(stored: unknown): EmailSwitch {
  if (!stored || typeof stored !== "object") {
    return { enabled: false, updatedAt: null };
  }
  const entry = stored as Record<string, unknown>;
  const enabled = entry.enabled !== false;
  const legacy = "templateId" in entry;
  const hadTemplate =
    typeof entry.templateId === "string" && entry.templateId.trim().length > 0;

  return {
    enabled: legacy ? enabled && hadTemplate : enabled,
    updatedAt: toDate(entry.updatedAt),
  };
}

/** Every catalog key, always, so callers never tell "missing" from "off". */
export const getEmailSwitches = cache(async (): Promise<EmailSwitchMap> => {
  const result = {} as EmailSwitchMap;
  for (const entry of EMAIL_CATALOG) {
    result[entry.key] = readSwitch(undefined);
  }
  const forceAlwaysOn = () => {
    for (const entry of EMAIL_CATALOG) {
      if (isAlwaysOn(entry.key)) result[entry.key] = { ...result[entry.key], enabled: true };
    }
    return result;
  };

  try {
    const [row] = await db()
      .select({ templates: emailConfig.templates })
      .from(emailConfig)
      .where(eq(emailConfig.id, EMAIL_CONFIG_DOC));

    if (!row) return forceAlwaysOn();

    const stored = (row.templates ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(stored)) {
      if (isEmailKey(key)) result[key] = readSwitch(value);
    }
    return forceAlwaysOn();
  } catch (error) {
    // Never let a config read failure become a failed payment or a failed
    // webhook. Sending is best-effort, and every switch but the always-on
    // ones reads as off.
    console.error("Failed to read email switches:", error);
    return forceAlwaysOn();
  }
});

/**
 * Merge-write of one or more switches. Partial by design: the admin page saves
 * only the rows that changed, and a write must never touch a key it did not.
 */
export async function setEmailSwitches(
  updates: Partial<Record<EmailKey, boolean>>
): Promise<void> {
  const now = new Date();
  const payload: Record<string, Record<string, unknown>> = {};

  for (const [key, enabled] of Object.entries(updates)) {
    if (!isEmailKey(key) || typeof enabled !== "boolean" || isAlwaysOn(key)) continue;
    // The whole entry is replaced, which also drops a legacy `templateId` and
    // so moves the entry onto the plain reading rule (see the header).
    payload[key] = { enabled, updatedAt: now.toISOString() };
  }

  if (Object.keys(payload).length === 0) return;

  // Merged in SQL, so two superadmins saving different switches at once both land.
  await db()
    .insert(emailConfig)
    .values({ id: EMAIL_CONFIG_DOC, templates: payload, updatedAt: now })
    .onConflictDoUpdate({
      target: emailConfig.id,
      set: {
        templates: sql`coalesce(${emailConfig.templates}, '{}'::jsonb) || ${JSON.stringify(payload)}::jsonb`,
        updatedAt: now,
      },
    });
}
