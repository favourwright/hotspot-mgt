"use client";

import { LinkStatusToast } from "@/components/shared/link-status-toast";
import { useState } from "react";
import dynamic from "next/dynamic";
import { Clock, Database, Smartphone, Wifi } from "lucide-react";

import { Amount } from "@/components/system/amount";
import { Button } from "@/components/system/button";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardFooter,
  SurfaceCardHeader,
  SurfaceCardDescription,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/system/empty-state";
/**
 * Loaded on demand, and mounted only once somebody has opened it.
 *
 * It used to be a static import rendered unconditionally with `open={false}`,
 * which meant its body ran on mount - including, in the Paystack days, a
 * payment script fetched from a third-party host on every single portal
 * visit, over a hotspot link the customer had not paid for yet. Nobody who
 * was about to type a voucher code needed any of it.
 *
 * `ssr: false` because the dialog is inert until clicked and rendering it on
 * the server buys nothing. Kept mounted after the first open (`everOpened`)
 * rather than torn down on close, so closing still animates out.
 */
const PortalCheckoutDialog = dynamic(
  () =>
    import("@/components/portal/portal-checkout-dialog").then(
      (m) => m.PortalCheckoutDialog
    ),
  { ssr: false }
);
import { formatDeviceLimit, formatNaira } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import { authUrlWithNext } from "@/lib/safe-redirect";
import type { PortalSession } from "@/lib/captive-portal";
import { usePrivateMacConfirm } from "@/components/portal/private-mac-confirm";
import type { PortalCheckoutConfig } from "@/lib/portal-checkout";
import type { Plan } from "@/types/schemas";

interface PortalPlansProps {
  plans: Plan[];
  session: PortalSession;
  tenantSlug: string;
  checkout: PortalCheckoutConfig;
  /** The tenant's `portalMacNotice` switch - see usePrivateMacConfirm. */
  showMacNotice: boolean;
  /**
   * The location this page is selling for. Sent with the purchase instead
   * of each plan's own, so the server refuses a plan from anywhere else
   * (lib/purchase-eligibility.ts) rather than trusting the list it came from.
   */
  locationId: string;
}

/**
 * The plan grid on the captive portal.
 *
 * Buying requires an account, the same as everywhere else in the app. That
 * used to be impossible here: the assumption was that someone behind a
 * paywall cannot sign up, because the confirmation email is on the far side
 * of the internet they are trying to buy.
 *
 * That assumption does not hold for this app. Registration is plain
 * email and password with no verification step and no OAuth popup, and it
 * only talks to this app, which the walled garden every install writes
 * already allows (lib/hotspot-portal.ts). A visitor with no data really can
 * create an account from this page.
 *
 * They are sent to `/auth` on this same host, carrying the current URL in
 * `?next=`, so the router session in the query string (`mac`,
 * `link-login-only`, `link-orig`) survives the round trip.
 */
export function PortalPlans({
  plans,
  session,
  tenantSlug,
  checkout,
  showMacNotice,
  locationId,
}: PortalPlansProps) {
  const { user, loading: authLoading } = useAuth();
  const [selectedPlan, setSelectedPlan] = useState<Plan | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  // Latches on the first open and never resets, so the dialog stays mounted
  // for its close animation and a second purchase costs no second chunk.
  const [everOpened, setEverOpened] = useState(false);
  // Bumped on every open so the dialog starts each purchase fresh.
  const [checkoutSession, setCheckoutSession] = useState(0);
  const { confirm: confirmPrivateMac, dialog: privateMacDialog } =
    usePrivateMacConfirm({
      mac: session.mac,
      enabled: showMacNotice,
      continueLabel: "Continue to buy",
    });

  const openCheckout = (plan: Plan) => {
    if (!user) {
      // Full page load rather than router.push: this leaves the tenant's
      // portal route for a host-neutral one, and carries the session query
      // string through so they land back exactly where they were.
      window.location.assign(authUrlWithNext(window.location.href));
      return;
    }
    // Before paying, not after: a portal purchase logs this device straight
    // in, so the moment to change the address setting is before the money
    // moves. Signed-out buyers are asked on their return, when they tap Buy
    // again.
    confirmPrivateMac(() => {
      setSelectedPlan(plan);
      setEverOpened(true);
      setCheckoutSession((n) => n + 1);
      setCheckoutOpen(true);
    });
  };

  if (plans.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Wifi />
          </EmptyMedia>
          <EmptyTitle>No plans available</EmptyTitle>
          <EmptyDescription>
            This network doesn&apos;t have any plans on sale yet.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const pricing = selectedPlan ? checkout.amounts[selectedPlan.id] : undefined;

  return (
    <>
      <LinkStatusToast />

      <div className="grid gap-3 sm:grid-cols-2">
        {plans.map((plan) => (
          <SurfaceCard key={plan.id} tone="sunken" className="flex flex-col">
            <SurfaceCardHeader>
              <SurfaceCardTitle className="text-base">
                {plan.name}
              </SurfaceCardTitle>
              <SurfaceCardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1.5">
                  <Clock className="size-3.5 shrink-0" />
                  {plan.duration}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Database className="size-3.5 shrink-0" />
                  {plan.dataLimit || "Unlimited"}
                </span>
                {formatDeviceLimit(plan.sharedUsers) && (
                  <span className="inline-flex items-center gap-1.5">
                    <Smartphone className="size-3.5 shrink-0" />
                    {formatDeviceLimit(plan.sharedUsers)}
                  </span>
                )}
              </SurfaceCardDescription>
            </SurfaceCardHeader>
            <SurfaceCardContent inset={false} className="flex-1">
              <Amount
                value={formatNaira(plan.price)}
                className="text-2xl font-semibold tracking-tight"
              />
            </SurfaceCardContent>
            <SurfaceCardFooter>
              <Button
                tone="accent"
                className="w-full"
                disabled={authLoading}
                onClick={() => openCheckout(plan)}
              >
                {user ? "Buy now" : "Sign in to buy"}
              </Button>
            </SurfaceCardFooter>
          </SurfaceCard>
        ))}
      </div>

      {privateMacDialog}

      {everOpened && (
        <PortalCheckoutDialog
          key={checkoutSession}
          open={checkoutOpen}
          onOpenChange={setCheckoutOpen}
          plan={selectedPlan}
          session={session}
          tenantSlug={tenantSlug}
          locationId={locationId}
          amount={pricing ?? selectedPlan?.price ?? 0}
        />
      )}
    </>
  );
}
