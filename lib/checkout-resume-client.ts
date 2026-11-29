/**
 * The browser's half of resuming a checkout (lib/checkout-resume.ts): when
 * /api/purchase/initiate answers PROVIDER_UNAVAILABLE it hands back the
 * reference it could not start, and the next tap on Pay for the same plan
 * sends it back. The server decides whether it may really be resumed; this
 * only remembers it.
 *
 * Session storage, so it survives the dialog closing and the page reloading,
 * which is what a buyer does during an outage, and is gone with the tab.
 * Storage that cannot be used (private mode, a captive-portal sheet) just
 * means a new checkout, as before.
 */

const PREFIX = "checkout-resume:";

function key(tenantSlug: string, planId: string, locationId: string): string {
  return `${PREFIX}${tenantSlug}:${locationId}:${planId}`;
}

export function resumableCheckout(tenantSlug: string, planId: string, locationId: string): string | null {
  try {
    return sessionStorage.getItem(key(tenantSlug, planId, locationId));
  } catch {
    return null;
  }
}

/** After any answer: keep the reference the server says may be resumed, or drop it. */
export function rememberCheckoutAnswer(
  tenantSlug: string,
  planId: string,
  locationId: string,
  resumeReference: unknown
): void {
  try {
    const k = key(tenantSlug, planId, locationId);
    if (typeof resumeReference === "string" && resumeReference) {
      sessionStorage.setItem(k, resumeReference);
    } else {
      sessionStorage.removeItem(k);
    }
  } catch {
    // Nothing to remember it in: the next tap starts a new checkout.
  }
}
