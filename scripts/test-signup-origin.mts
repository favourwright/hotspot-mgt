/**
 * Reading a signup's origin off the page it came from (lib/signup-origin.ts):
 * the business from a tenant subdomain or the `/{slug}` path form, the
 * channel from the path, the venue key from a portal URL. The database half
 * (slug and key to ids) is two primary lookups and is not repeated here.
 *
 * Run: npm run test:signup-origin
 */
process.env.NEXT_PUBLIC_APP_URL = "https://ogawifi.online";

const { parseSignupPage, channelOf } = await import("../lib/signup-origin");

type Expect = { slug: string; channel: "portal" | "storefront"; locationKey: string | null } | null;
const cases: Array<[string, { host: string | null; next: string | null }, Expect]> = [
  ["portal on a subdomain, with the venue", { host: "gex.ogawifi.online", next: "/portal/plans?mac=AA&location=k1" },
    { slug: "gex", channel: "portal", locationKey: "k1" }],
  ["storefront on a subdomain, no next", { host: "gex.ogawifi.online", next: null },
    { slug: "gex", channel: "storefront", locationKey: null }],
  ["a next on another tenant's subdomain wins over the host", { host: "ogawifi.online", next: "https://starlink.ogawifi.online/portal?location=k2" },
    { slug: "starlink", channel: "portal", locationKey: "k2" }],
  ["path form on the apex", { host: "ogawifi.online", next: "/gex/portal?location=k3" },
    { slug: "gex", channel: "portal", locationKey: "k3" }],
  ["path form storefront", { host: "localhost:3000", next: "/gex/my-vouchers" },
    { slug: "gex", channel: "storefront", locationKey: null }],
  ["'/portalx' is not the portal", { host: "gex.ogawifi.online", next: "/portalx" },
    { slug: "gex", channel: "storefront", locationKey: null }],
  ["the apex with no next places nothing", { host: "ogawifi.online", next: null }, null],
  ["no host places nothing", { host: null, next: "/gex/portal" }, null],
  // A platform route parses as a candidate slug; resolveSignupOrigin then finds no such tenant.
  ["a platform path is only a candidate", { host: "ogawifi.online", next: "/onboarding" },
    { slug: "onboarding", channel: "storefront", locationKey: null }],
];

let failures = 0;
for (const [label, input, expected] of cases) {
  const page = parseSignupPage(input);
  const got: Expect = page ? { slug: page.slug, channel: channelOf(page.path), locationKey: page.locationKey } : null;
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `: got ${JSON.stringify(got)}`}`);
}
console.log(failures ? `\n${failures} failure(s)` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
