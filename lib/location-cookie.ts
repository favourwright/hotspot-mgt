/**
 * The storefront's memory of which location a visitor chose, on the
 * tenant's own host (so per tenant without naming one). Written by the
 * location switcher, read by lib/selling-location.ts. Separate from that
 * module because the switcher is a client component and that one reads
 * the database.
 */
export const LOCATION_COOKIE = "location";
export const LOCATION_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * The admin's last chosen location, shared by every admin page that works
 * on one location at a time (plans, hotspot users, generate codes), so
 * switching on one page carries to the next and survives a reload. Holds a
 * location id. Separate from LOCATION_COOKIE: an owner browsing their own
 * storefront is choosing as a customer, not as an admin.
 */
export const ADMIN_LOCATION_COOKIE = "admin-location";

/** Called from the admin pickers on every change. */
export function rememberAdminLocation(locationId: string): void {
  document.cookie =
    `${ADMIN_LOCATION_COOKIE}=${encodeURIComponent(locationId)}; path=/; ` +
    `max-age=${LOCATION_COOKIE_MAX_AGE}; samesite=lax`;
}
