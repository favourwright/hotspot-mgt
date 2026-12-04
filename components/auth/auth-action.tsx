"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CircleCheck, TriangleAlert } from "lucide-react";

import { safeRedirect } from "@/lib/safe-redirect";
import { refreshSession } from "@/lib/session-client";
import { Button } from "@/components/system/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";

/**
 * Handles every link we email: confirm an address, change it, reset a
 * password (lib/email-identity.ts). The server spends the code
 * (/api/auth/action); this page only asks and says what happened.
 *
 * Links Firebase sent before the move carry codes the server does not know,
 * and get "expired or already used", which is true enough: ask for a new one.
 */

type Phase =
  | { kind: "working" }
  | { kind: "password"; email: string }
  | { kind: "done"; title: string; body: string; continueUrl: string | null }
  | { kind: "error"; title: string; body: string };

/** Copy per mode, so the success screen says what actually happened. */
const DONE_COPY: Record<string, { title: string; body: string }> = {
  verifyEmail: {
    title: "Email confirmed",
    body: "Thanks - we know we can reach you at this address now.",
  },
  verifyAndChangeEmail: {
    title: "Email address updated",
    body: "Your account now uses this address. Sign in with it from now on.",
  },
};

class ActionError extends Error {
  constructor(public title: string, message: string) {
    super(message);
  }
}

/**
 * One request per code per page load. Spending a code is one-way, and React
 * runs effects twice in development, so a second POST would report the
 * first one's success as "already used".
 */
const inFlight = new Map<string, Promise<{ email: string }>>();

function postAction(body: Record<string, unknown>): Promise<{ email: string }> {
  const key = JSON.stringify(body);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const request = (async () => {
    const response = await fetch("/api/auth/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!response) {
      throw new ActionError("We couldn't reach the server", "Check your connection and open the link again.");
    }
    const json = await response.json().catch(() => null);
    if (response.ok && json?.success) return json.data as { email: string };
    const message = json?.error ?? "We couldn't complete that. Ask for a new link and try again.";
    if (response.status === 410) throw new ActionError("This link has expired or was already used", message);
    if (response.status === 409) throw new ActionError("That address is taken", message);
    if (response.status === 400) throw new ActionError("This link is incomplete", message);
    throw new ActionError("Something went wrong", message);
  })();
  inFlight.set(key, request);
  return request;
}

/** A mode this page handles. Own keys only: `"constructor" in DONE_COPY` is true. */
function isKnownMode(mode: string): boolean {
  return mode === "resetPassword" || Object.hasOwn(DONE_COPY, mode);
}

export function AuthAction() {
  const params = useSearchParams();
  const [answered, setPhase] = useState<Phase>({ kind: "working" });
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");

  const mode = params.get("mode");
  const oobCode = params.get("oobCode");

  // The router hands this to us in a query string, and it ends up in a
  // navigation, so it is validated rather than trusted - the same gadget
  // lib/safe-redirect.ts exists to close on the sign-in page.
  const continueUrl = safeRedirect(params.get("continueUrl"));

  // What can be said from the URL alone, before asking the server anything.
  // Worked out during render rather than set from the effect below, so a
  // broken link shows its error on the first paint instead of after a
  // "working" flash, and the effect only ever sets what the server answers.
  const urlError: Phase | null = !mode || !oobCode
      ? {
          kind: "error",
          title: "This link is incomplete",
          body: "Open the link from your email again, or ask for a new one.",
        }
      : !(isKnownMode(mode))
        ? {
            kind: "error",
            title: "We can't handle this link",
            body: "It may be from a newer version of the app. Ask for a fresh link and try again.",
          }
        : null;
  const phase = urlError ?? answered;

  useEffect(() => {
    if (!mode || !oobCode) return;
    if (!(isKnownMode(mode))) return;

    let cancelled = false;

    (async () => {
      try {
        if (mode === "resetPassword") {
          // Resolves the account the code belongs to, and fails here rather
          // than after they have typed a new password twice.
          const { email } = await postAction({ mode, code: oobCode, check: true });
          if (!cancelled) setPhase({ kind: "password", email });
          return;
        }

        // Our copies of the address follow on the server, in the same request.
        await postAction({ mode, code: oobCode });
        // A signed-in tab on this device shows the new address or the
        // cleared notice without a reload.
        void refreshSession();
        if (!cancelled) {
          setPhase({ kind: "done", ...DONE_COPY[mode], continueUrl });
        }
      } catch (error) {
        if (cancelled) return;
        setPhase({ kind: "error", ...describe(error) });
      }
    })();

    return () => {
      cancelled = true;
    };
    // `continueUrl` is derived from params and stable for a given URL.
  }, [mode, oobCode, continueUrl]);

  const submitPassword = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      setFormError("");

      if (password.length < 6) {
        setFormError("Use at least 6 characters.");
        return;
      }
      if (password !== confirm) {
        setFormError("Those two passwords don't match.");
        return;
      }

      setSubmitting(true);
      try {
        await postAction({ mode: "resetPassword", code: oobCode!, newPassword: password });
        setPhase({
          kind: "done",
          title: "Password changed",
          body: "You can sign in with your new password now.",
          continueUrl,
        });
      } catch (error) {
        const described = describe(error);
        setFormError(described.body);
      } finally {
        setSubmitting(false);
      }
    },
    [password, confirm, oobCode, continueUrl]
  );

  if (phase.kind === "working") {
    return (
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>One moment</SurfaceCardTitle>
          <SurfaceCardDescription>Checking your link...</SurfaceCardDescription>
        </SurfaceCardHeader>
      </SurfaceCard>
    );
  }

  if (phase.kind === "password") {
    return (
      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Choose a new password</SurfaceCardTitle>
          <SurfaceCardDescription>
            For {phase.email}.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          <form onSubmit={submitPassword} className="space-y-4">
            {formError && (
              <Alert variant="destructive">
                <TriangleAlert className="size-4" />
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            )}

            <div className="space-y-2">
              <Label htmlFor="new-password">New password</Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirm-password">Confirm new password</Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <Button
              type="submit"
              tone="action"
              className="w-full"
              disabled={submitting}
            >
              {submitting ? "Saving..." : "Save new password"}
            </Button>
          </form>
        </SurfaceCardContent>
      </SurfaceCard>
    );
  }

  const isDone = phase.kind === "done";

  return (
    <SurfaceCard>
      <SurfaceCardHeader>
        <div className="flex items-start gap-3">
          {isDone ? (
            <CircleCheck className="mt-0.5 size-5 text-primary" />
          ) : (
            <TriangleAlert className="mt-0.5 size-5 text-destructive" />
          )}
          <div className="space-y-1">
            <SurfaceCardTitle>{phase.title}</SurfaceCardTitle>
            <SurfaceCardDescription>{phase.body}</SurfaceCardDescription>
          </div>
        </div>
      </SurfaceCardHeader>
      <SurfaceCardContent>
        <Button
          tone="action"
          className="w-full"
          onClick={() => {
            // `window.location`, not `router.push`: continueUrl can be a
            // different origin (a tenant subdomain), and a client-side
            // navigation across origins does not reliably do a full load.
            window.location.assign(
              (isDone && phase.continueUrl) || "/auth"
            );
          }}
        >
          {isDone && phase.continueUrl ? "Continue" : "Go to sign in"}
        </Button>
      </SurfaceCardContent>
    </SurfaceCard>
  );
}

/** What went wrong, as a title and a sentence. */
function describe(error: unknown): { title: string; body: string } {
  if (error instanceof ActionError) return { title: error.title, body: error.message };
  console.error("Auth action failed:", error);
  return {
    title: "Something went wrong",
    body: "We couldn't complete that. Ask for a new link and try again.",
  };
}
