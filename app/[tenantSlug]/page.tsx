import { notFound } from "next/navigation";
import { cookies } from "next/headers";
import { getTenant, requireTenant } from "@/lib/tenant-context";
import { indexable } from "@/lib/seo";
import { tenantHref, tenantUrl } from "@/lib/tenant-url";
import { resolveSellingLocation } from "@/lib/selling-location";
import { LOCATION_COOKIE } from "@/lib/location-cookie";
import { TenantCustomerHome } from "@/components/tenant/customer-home";

interface TenantHomeProps {
  params: Promise<{ tenantSlug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The one tenant page open to search, so a customer can find a business by
 * name. The rest (admin, vouchers, portal, profile) stay `noindex`, as does a
 * suspended tenant, whose page is a 200 saying the service is unavailable.
 */
export async function generateMetadata({ params }: TenantHomeProps) {
  const { tenantSlug } = await params;
  const tenant = await getTenant(tenantSlug);
  if (!tenant || tenant.status === "suspended") return {};

  return {
    title: `${tenant.businessName} - Buy WiFi Vouchers`,
    description: `Buy ${tenant.businessName} WiFi vouchers online and get your login instantly.`,
    ...indexable(tenantUrl(tenant.slug)),
  };
}

/**
 * The storefront shows one location's plans at a time, never a list across
 * locations: a voucher works only on its own location's router. Which one
 * comes from the link (`?location=`), then the visitor's last choice, then
 * the only one; otherwise the visitor is asked. See lib/selling-location.ts.
 *
 * The canonical stays the bare storefront (generateMetadata), so a
 * `?location=` link is not indexed as a page of its own.
 */
export default async function TenantHomePage({ params, searchParams }: TenantHomeProps) {
  const { tenantSlug } = await params;
  const requested = (await searchParams).location;

  let tenant;
  try {
    tenant = await requireTenant(tenantSlug);
  } catch {
    notFound();
  }

  const selling = await resolveSellingLocation({
    tenantId: tenant.id,
    mode: "storefront",
    requestedKey: (Array.isArray(requested) ? requested[0] : requested) ?? null,
    rememberedKey: (await cookies()).get(LOCATION_COOKIE)?.value ?? null,
  });

  const hrefFor = (key: string) =>
    `${tenantHref(tenant.slug)}?location=${encodeURIComponent(key)}`;

  const view =
    selling.kind === "known"
      ? {
          kind: "plans" as const,
          location: selling.location,
          plans: selling.plans,
          switcher: selling.choices.map((c) => ({ key: c.key, name: c.name, href: hrefFor(c.key) })),
        }
      : selling.kind === "choose"
        ? {
            kind: "choose" as const,
            items: selling.choices.map((c) => ({ ...c, href: hrefFor(c.key) })),
            notice: selling.notice
              ? "That location isn't selling plans right now. Choose where you're connecting instead."
              : null,
          }
        : { kind: "empty" as const };

  return (
    <TenantCustomerHome
      tenant={{
        id: tenant.id,
        slug: tenant.slug,
        businessName: tenant.businessName,
      }}
      view={view}
    />
  );
}
