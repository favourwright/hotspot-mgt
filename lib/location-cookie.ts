/**
 * The storefront's memory of which location a visitor chose, on the
 * tenant's own host (so per tenant without naming one). Written by the
 * location switcher, read by lib/selling-location.ts. Separate from that
 * module because the switcher is a client component and that one reads
 * the database.
 */
export const LOCATION_COOKIE = "location";
export const LOCATION_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
