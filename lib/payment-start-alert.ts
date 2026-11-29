/**
 * Tells the platform when charges keep failing to start because the payment
 * provider is not answering.
 *
 * On 2026-11-27 Monnify stopped answering Knomad Pay for at least two and a
 * half minutes: one buyer tapped Pay seven times, each failed after ten
 * seconds, and they never bought. The only trace was seven lines in the
 * journal, and the first anyone heard of it was the tenant two days later.
 * This is the line that is read sooner.
 *
 * Counts only unclear failures (no answer, OUTCOME_UNKNOWN and the other
 * errors the gateway marks "retry"): a refusal is about one request, an
 * outage is about everyone's. In memory, like the rate limiter, so it starts
 * again when the process restarts; on one process that is the whole picture.
 */

/** How many unclear failures, within how long, make an outage. */
export const ALERT_THRESHOLD = 3;
export const ALERT_WINDOW_MS = 5 * 60_000;
/** Once an alert has gone, how long before another may: one per outage, not one per tap. */
export const ALERT_QUIET_MS = 30 * 60_000;

let failures: number[] = [];
let lastAlertAt = Number.NEGATIVE_INFINITY;

/**
 * Records one failure and says whether this is the one that raises the alarm.
 * Exported for the test; callers use `reportPaymentStartFailure`.
 */
export function notePaymentStartFailure(now = Date.now()): { alert: boolean; recent: number } {
  failures = failures.filter((at) => at > now - ALERT_WINDOW_MS);
  failures.push(now);
  const recent = failures.length;
  if (recent >= ALERT_THRESHOLD && now - lastAlertAt >= ALERT_QUIET_MS) {
    lastAlertAt = now;
    return { alert: true, recent };
  }
  return { alert: false, recent };
}

/** For tests. */
export function resetPaymentStartAlerts(): void {
  failures = [];
  lastAlertAt = Number.NEGATIVE_INFINITY;
}

/** Never throws: it runs on a path that is already answering a buyer with an error. */
export async function reportPaymentStartFailure(input: {
  reference: string;
  code: string;
  message: string;
}): Promise<void> {
  const { alert, recent } = notePaymentStartFailure();
  if (!alert) return;

  console.error(
    `[alert] ${recent} charge starts failed in ${ALERT_WINDOW_MS / 60_000} minutes; ` +
      `the payment provider looks down. Last: ${input.reference} ${input.code}`
  );
  try {
    // Imported here: notifications pulls in most of lib/, and this module is
    // imported by the gateway wrapper that much of lib/ imports in turn.
    const { notifyPlatformPaymentStartFailing } = await import("@/lib/notifications");
    await notifyPlatformPaymentStartFailing({
      failures: recent,
      windowMinutes: ALERT_WINDOW_MS / 60_000,
      lastCode: input.code,
      lastMessage: input.message,
    });
  } catch (error) {
    console.error(`[alert] could not send the payment-start alert: ${(error as Error).message}`);
  }
}
