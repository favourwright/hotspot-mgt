"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { TriangleAlert } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { portalHref, type PortalSession } from "@/lib/captive-portal";
import { friendlyPortalError, portalErrorKey } from "@/lib/hotspot-errors";
import { usePrivateMacConfirm } from "@/components/portal/private-mac-confirm";

/** The sign-in attempt kept for the round trip through the router. */
const ATTEMPT_KEY = "portal-attempt";
const ATTEMPT_TTL_MS = 5 * 60_000;

interface PortalLoginProps {
  session: PortalSession;
  /** Needed to build the link to the plan list, which is its own route. */
  tenantSlug: string;
  /**
   * The tenant's `portalMacNotice` switch, on unless an owner has turned
   * it off - see components/tenant/portal-settings.tsx. Drives both the
   * quiet line above the fields and the confirm on Connect.
   */
  showMacNotice: boolean;
}

/**
 * Voucher sign-in against the router.
 *
 * A real form POST, not `fetch`: the router answers a successful login with
 * a redirect to the originally requested page, which the browser has to
 * follow. An XHR would swallow that and leave the client online but staring
 * at our page.
 *
 * PAP (plain credentials) rather than CHAP. CHAP's challenge is minted when
 * the router renders its own page and goes stale while someone is off
 * paying, which is the common path here. These are single-use, expiring
 * vouchers rather than reusable passwords -- and the longer-term plan is to
 * stop sending credentials from the client at all, logging the MAC in from
 * the server over the tunnel once a purchase completes. The router has to
 * be told to accept it: install-portal adds `http-pap` to the hotspot
 * server profile's `login-by` (lib/mikrotik.ts).
 *
 * Submitted as a top-level navigation rather than as a form POST. This page
 * is HTTPS and the router's login endpoint is plain HTTP on a LAN address
 * it can hold no certificate for, which makes a POST a *mixed form
 * submission* - Chrome blocks those outright, so the button appeared to do
 * nothing at all. A navigation to an http: URL is not mixed content, and
 * RouterOS accepts the same credentials as query parameters. The plain
 * `<form>` stays underneath for the no-JavaScript case.
 */
export function PortalLogin({
  session,
  tenantSlug,
  showMacNotice,
}: PortalLoginProps) {
  const [submitting, setSubmitting] = useState(false);
  const { confirm: confirmPrivateMac, dialog: privateMacDialog } =
    usePrivateMacConfirm({
      mac: session.mac,
      enabled: showMacNotice,
      continueLabel: "Connect anyway",
    });

  // Set when the code that just failed belongs to another of this tenant's
  // locations: then that, not "check the username", is the whole story.
  const [elsewhere, setElsewhere] = useState<string | null>(null);

  // Whatever RouterOS said, turned into something the customer can act on.
  // Null when the attempt did not fail, so nothing renders on a first visit.
  const failure = elsewhere
    ? {
        title: `This voucher is for ${elsewhere}`,
        body: `It only works on ${elsewhere}'s wifi.`,
        offerPlans: true,
      }
    : friendlyPortalError(session.error);

  // A wrong code comes back from the router as "invalid username" without
  // the code itself, so the attempt waits in this tab's session storage
  // (it has just been in the router URL, so nothing new is exposed) and is
  // read once, then dropped. See lib/voucher-elsewhere.ts.
  useEffect(() => {
    const raw = sessionStorage.getItem(ATTEMPT_KEY);
    sessionStorage.removeItem(ATTEMPT_KEY);
    if (!raw || !session.location) return;
    if (portalErrorKey(session.error) !== "invalid-username") return;

    let attempt: { username?: string; password?: string; at?: number };
    try {
      attempt = JSON.parse(raw);
    } catch {
      return;
    }
    if (!attempt.username || !attempt.password || Date.now() - (attempt.at ?? 0) > ATTEMPT_TTL_MS) return;

    let cancelled = false;
    fetch("/api/portal/voucher-location", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tenantSlug,
        location: session.location,
        username: attempt.username,
        password: attempt.password,
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((result) => {
        const name = result?.data?.locationName;
        if (!cancelled && typeof name === "string" && name) setElsewhere(name);
      })
      // A nicety: the generic message is still right if this fails.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.error, session.location, tenantSlug]);

  /**
   * Hands the credentials to the router as a navigation.
   *
   * Returning without preventing the default lets the plain form POST
   * through, which is the right fallback when there is no `linkLoginOnly`
   * to build a URL from.
   */
  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    if (!session.linkLoginOnly) {
      setSubmitting(true);
      return;
    }

    event.preventDefault();

    const form = new FormData(event.currentTarget);
    const username = String(form.get("username") ?? "");
    const password = String(form.get("password") ?? "");
    const url = new URL(session.linkLoginOnly);
    url.searchParams.set("username", username);
    url.searchParams.set("password", password);
    if (session.linkOrig) url.searchParams.set("dst", session.linkOrig);

    // Credentials are read before the warning opens, so what the customer
    // typed is what gets sent even if the form re-renders behind it.
    confirmPrivateMac(() => {
      setSubmitting(true);
      try {
        sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ username, password, at: Date.now() }));
      } catch {
        // Storage refused (private mode): only the nicer error is lost.
      }
      // `assign`, not `replace`: a failed login bounces back to the router's
      // own error page, and Back has to return here rather than to whatever
      // the client was originally trying to reach.
      window.location.assign(url.toString());
    });
  }

  if (!session.linkLoginOnly) {
    return (
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Connect to the network first</SurfaceCardTitle>
          <SurfaceCardDescription>
            Open this page from the Wi-Fi sign-in screen so we know which
            network to connect you to.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
      </SurfaceCard>
    );
  }

  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <SurfaceCardTitle>Have a voucher?</SurfaceCardTitle>
        <SurfaceCardDescription>
          Enter the username and password from your voucher to get online.
        </SurfaceCardDescription>
      </SurfaceCardHeader>
      <SurfaceCardContent>
        {showMacNotice && !failure && (
          /*
           * Above the fields, muted, and deliberately not an Alert: it is
           * advice to act on before typing, not a blocking error, and an
           * Alert here would compete with the one below for the same job.
           *
           * **Hidden whenever there is a failure.** The error arrives on a
           * fresh page load after the router bounced the customer back, it
           * is the thing they have to act on, and for the `offerPlans`
           * tokens it carries the only link to the plans. Three lines of
           * advice above it on a phone, inside the captive browser, push
           * that down the screen - and someone reading a sign-in error has
           * already connected, so the MAC advice is no longer the useful
           * thing to tell them.
           *
           * The wording is ours rather than the one tenants carried over
           * from their old portals, which said a private address "may stop
           * you from logging in". It does not: sign-in here is a username
           * and password posted to the router and a rotating address does
           * not block it. What it really breaks is being recognised between
           * visits, and a plan's device count. A notice that predicts a
           * failure the customer then does not hit generates the support
           * calls it was meant to prevent.
           */
          <p className="mb-4 text-xs text-muted-foreground">
            Using a private or random Wi-Fi address can make this network see
            your phone as a new device each time. If you have trouble
            connecting or staying online, turn it off for this network in your
            Wi-Fi settings.
          </p>
        )}

        {failure && (
          /*
           * Inline and persistent, deliberately not a toast. This is a form
           * error the customer has to act on - re-reading their voucher,
           * or deciding to buy - and a toast that fades after a few seconds
           * takes the instructions away mid-read, cannot be returned to, and
           * sits far from the fields it is about. Toasts are for confirming
           * something that already worked; an error that blocks the task
           * belongs next to the task.
           */
          <Alert variant="destructive" className="mb-4">
            <TriangleAlert className="size-4" />
            <AlertTitle>{failure.title}</AlertTitle>
            <AlertDescription>
              <p>{failure.body}</p>
              {failure.offerPlans && (
                /*
                 * Only when buying is actually the way out. A customer whose
                 * voucher expired needs this; one whose network is full would
                 * be sold a plan that cannot connect them either.
                 *
                 * A route now, not the `#portal-plans` anchor this used to
                 * be: the plan list is its own page. An anchor to an id that
                 * no longer exists scrolls nowhere and reads as a dead
                 * button, on the alert shown to the customers most likely to
                 * buy. The session has to ride along - see portalHref.
                 */
                <p className="mt-2">
                  <Link
                    href={portalHref(`/${tenantSlug}/portal/plans`, session)}
                    className="underline underline-offset-4"
                  >
                    See the plans
                  </Link>
                </p>
              )}
            </AlertDescription>
          </Alert>
        )}

        <form
          method="post"
          action={session.linkLoginOnly}
          onSubmit={handleSubmit}
          className="space-y-4"
        >
          {/* Where the router sends the client once login succeeds. */}
          {session.linkOrig && (
            <input type="hidden" name="dst" value={session.linkOrig} />
          )}

          <div className="space-y-2">
            <Label htmlFor="portal-username">Username</Label>
            <Input
              id="portal-username"
              name="username"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="HS-XXXXXXXX"
              required
              disabled={submitting}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="portal-password">Password</Label>
            <Input
              id="portal-password"
              name="password"
              autoComplete="off"
              autoCapitalize="none"
              placeholder="Enter voucher passcode"
              spellCheck={false}
              required
              disabled={submitting}
            />
          </div>

          <Button
            type="submit"
            tone="action"
            className="w-full"
            disabled={submitting}
          >
            {submitting ? "Connecting..." : "Connect"}
          </Button>
        </form>
        {privateMacDialog}
      </SurfaceCardContent>
    </SurfaceCard>
  );
}
