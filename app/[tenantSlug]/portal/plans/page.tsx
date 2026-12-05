import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { requireTenant } from "@/lib/tenant-context";
import { locationMatters, resolveSellingLocation } from "@/lib/selling-location";
import {
  parsePortalSession,
  portalHref,
  withDevFallback,
} from "@/lib/captive-portal";
import { getPortalCheckoutConfig } from "@/lib/portal-checkout";
import { getEntitlementState } from "@/lib/entitlements";
import { getPortalBranding } from "@/lib/portal-branding";
import { AppShell } from "@/components/system/app-shell";
import { PageContent } from "@/components/system/page-content";
import { PortalPlans } from "@/components/portal/portal-plans";
import { PortalSupport } from "@/components/portal/portal-support";
import { PortalUnavailable } from "@/components/portal/portal-unavailable";
import { PortalBrandHeader } from "@/components/portal/portal-brand-header";
import { LocationPicker } from "@/components/shared/location-picker";
import { ConnectedLocationChip } from "@/components/shared/location-chip";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/system/empty-state";
import { MapPin } from "lucide-react";

interface PortalPlansPageProps {
  params: Promise<{ tenantSlug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The plan list, split off the portal itself.
 *
 * Everything that costs a captive-portal visitor time lives here rather
 * than on the page the router drops them on: the plan grid, the checkout
 * dialog and Monnify's checkout frame. A customer with a voucher in their
 * hand never loads any of it.
 *
 * **The session query string is load-bearing.** `mac`, `link-login-only`
 * and `link-orig` reach us only on the first page the router redirects to,
 * so the link here carries them and `portalSessionQuery` is the one place
 * that builds it. Without `link-login-only` a paid-for voucher cannot be
 * handed to the router, and without `mac` the purchase carries no
 * `deviceMac`, which is what `/api/payment/verify` keys on to return the
 * credentials at all. Both fail silently.
 *
 * Deliberately has no nav, same as the portal: this renders inside the
 * cramped captive-portal browser, where every link out is a dead end until
 * the client is actually online.
 */
export default async function PortalPlansPage({
  params,
  searchParams,
}: PortalPlansPageProps) {
  const { tenantSlug } = await params;

  let tenant;
  try {
    tenant = await requireTenant(tenantSlug);
  } catch {
    notFound();
  }

  const session = withDevFallback(parsePortalSession(await searchParams));

  // Re-checked here, not inherited from the portal page. These are separate
  // requests, and a plan list that kept selling after the addon lapsed
  // would be a paywall with a hole in it.
  const entitlement = await getEntitlementState(tenant.id, "captive-portal");
  if (!entitlement.entitled) {
    console.warn(
      `[portal] ${tenantSlug} plans blocked: captive-portal ${entitlement.reason}`
    );
    return <PortalUnavailable businessName={tenant.businessName} />;
  }

  // Only the plans of the location whose router sent this visitor, never a
  // list across locations: a voucher works on its own router alone. The
  // router names its location in the redirect (`session.location`); see
  // lib/selling-location.ts for what happens when it does not.
  const [selling, branding] = await Promise.all([
    resolveSellingLocation({
      tenantId: tenant.id,
      mode: "portal",
      requestedKey: session.location,
    }),
    // No database read: the plan lookup is cached, and a tenant with
    // nothing saved skips even that.
    getPortalBranding(tenant.planId, tenant.branding),
  ]);

  const plans = selling.kind === "known" ? selling.plans : [];

  // Amount, split and customer-limit check, all resolved here rather than
  // through the authenticated checkout APIs -- a guest on the paywall has no
  // token to call those with. See lib/portal-checkout.ts.
  const checkout = await getPortalCheckoutConfig(tenant, plans);

  const plansPath = `/${tenantSlug}/portal/plans`;

  return (
    <AppShell>
      <PageContent width="prose" className="py-6">
        <PortalBrandHeader
          businessName={tenant.businessName}
          subtitle={
            selling.kind === "choose"
              ? "Which wifi are you connected to?"
              : "Pick a plan to get online"
          }
          branding={branding}
        >
          {/* Only when the router said so: "connected at" is a claim about
              this wifi, which a lone location's fallback cannot make. And
              only past one location, where it tells the buyer something. */}
          {selling.kind === "known" && session.location && locationMatters(selling) && (
            <ConnectedLocationChip name={selling.location.name} />
          )}
        </PortalBrandHeader>

        {selling.kind === "choose" ? (
          <LocationPicker
            notice={
              selling.notice
                ? "We couldn't tell which location this wifi belongs to. Choose the one you're connected to."
                : null
            }
            items={selling.choices.map((choice) => ({
              ...choice,
              href: portalHref(plansPath, { ...session, location: choice.key }),
            }))}
          />
        ) : selling.kind === "not-selling" ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MapPin />
              </EmptyMedia>
              <EmptyTitle>
                {selling.name ? `No plans at ${selling.name} yet` : "No plans here yet"}
              </EmptyTitle>
              {/* Points at the help already on the page rather than
                  adding a second way to reach it. */}
              {tenant.supportPhone && (
                <EmptyDescription>Contact {tenant.businessName} below.</EmptyDescription>
              )}
            </EmptyHeader>
          </Empty>
        ) : (
          <PortalPlans
            plans={plans}
            session={session}
            tenantSlug={tenantSlug}
            checkout={checkout}
            showMacNotice={tenant.portalMacNotice}
            locationId={selling.kind === "known" ? selling.location.id : ""}
          />
        )}

        <PortalSupport
          supportPhone={tenant.supportPhone}
          isWhatsapp={tenant.supportPhoneIsWhatsapp}
          businessName={tenant.businessName}
        />

        <p className="text-center text-sm">
          <Link
            href={portalHref(`/${tenantSlug}/portal`, session)}
            className="inline-flex items-center gap-1.5 text-muted-foreground underline-offset-4 hover:underline"
          >
            <ArrowLeft className="size-3.5" />
            Back to sign-in
          </Link>
        </p>
      </PageContent>
    </AppShell>
  );
}
