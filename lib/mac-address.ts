/**
 * The MAC check behind the captive portal's private-address warning.
 *
 * Everything private/random a phone puts on the wire carries the IEEE
 * "locally administered" bit, and a manufacturer's hardware address never
 * does - so one bit answers "is this a made-up address" with no history, no
 * timing and no router state.
 *
 * What it cannot answer is whether the address *rotates*. iOS offers Fixed
 * and Rotating, Android's default changes per network, and all three arrive
 * here looking identical. That is deliberate scope: the bit only ever drives
 * a warning, never a refusal.
 *
 * Run: npm run test:mac-address
 */

const WARNED_KEY_PREFIX = "oga:portal-mac-warned:";

/**
 * Whether this address was made up by the device rather than assigned to its
 * hardware.
 *
 * Unparseable input is not private. The portal renders with no `mac` at all
 * (a bookmark, a dev harness, a QR code), and a warning raised from garbage
 * would be noise on a page whose whole job is one form.
 */
export function isPrivateMacAddress(mac: string | null | undefined): boolean {
  const first = (mac ?? "").trim().split(/[:-]/)[0] ?? "";
  if (!/^[0-9a-f]{1,2}$/i.test(first)) return false;
  return (Number.parseInt(first, 16) & 0x02) !== 0;
}

/**
 * Whether this browser has already shown the warning for this address.
 *
 * Keyed on the MAC on purpose, which is what makes the two kinds of private
 * address behave differently with no state of our own: a Fixed address is
 * the same key every visit, so the warning is once; a Rotating one is a new
 * key each time, so it comes back exactly when it is still relevant.
 *
 * `localStorage` rather than a cookie because the portal is the only place
 * that reads it, and it is best-effort by design - several captive browsers
 * refuse storage outright. A refused write means the warning shows again,
 * which costs one tap; failing the other way would mean silently never
 * warning.
 */
export function hasAcknowledgedPrivateMac(
  mac: string | null | undefined
): boolean {
  if (!mac) return false;
  try {
    return (
      window.localStorage.getItem(WARNED_KEY_PREFIX + mac.toUpperCase()) !==
      null
    );
  } catch {
    return false;
  }
}

/** Remember that the customer chose to connect with the address as it is. */
export function acknowledgePrivateMac(mac: string | null | undefined): void {
  if (!mac) return;
  try {
    window.localStorage.setItem(WARNED_KEY_PREFIX + mac.toUpperCase(), "1");
  } catch {
    // Best-effort: see hasAcknowledgedPrivateMac.
  }
}
