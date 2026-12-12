"use client";

import { resolveOwnerTenantSlug } from "@/lib/owner-redirect";
import { pushTenantUrl } from "@/lib/tenant-url";
import { safeRedirect } from "@/lib/safe-redirect";
import { useErrorState } from "@/components/system/use-error-state";
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { refreshSession, signIn } from "@/lib/session-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

interface RegisterFormProps {
  onSuccess?: () => void;
}

type SignupAnswer =
  | { ok: true }
  | { ok: false; code: string; error: string };

/** Waits between tries when the answer is lost or the server has a bad moment. */
const SIGNUP_WAITS_MS = [1_000, 3_000];

/**
 * POST /api/auth/signup, tried again when no clear answer comes back. Safe to
 * repeat: a try that did create the account makes the next one answer
 * EMAIL_EXISTS, which the caller signs in through. The behind-the-paywall
 * connection this runs on drops requests often enough that one try is not
 * enough.
 */
async function requestSignup(email: string, password: string, next: string | null): Promise<SignupAnswer> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // `next` is where this page returns to, for the account's signup
        // origin only (lib/signup-origin.ts); the host comes with the request.
        body: JSON.stringify({ email, password, next }),
      });
      const body = await response.json().catch(() => null);
      // The session cookie came with this answer: the browser is signed in.
      if (body?.success) return { ok: true };
      // A clear refusal (4xx): no retry.
      if (response.status < 500) {
        return {
          ok: false,
          code: body?.code ?? "UNKNOWN",
          error: body?.error ?? "Failed to register. Please try again.",
        };
      }
    } catch {
      // No answer at all: the request may or may not have arrived.
    }
    const wait = SIGNUP_WAITS_MS[attempt];
    if (wait === undefined) {
      return {
        ok: false,
        code: "NO_ANSWER",
        error: "We couldn't reach the server. Check your connection and try again.",
      };
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export function RegisterForm({ onSuccess }: RegisterFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useErrorState("Sign up failed");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    if (password !== confirmPassword) {
      setError("Passwords do not match");
      return;
    }

    if (password.length < 6) {
      setError("Password must be at least 6 characters");
      return;
    }

    setLoading(true);

    try {
      // The server makes the login, the profile and the session in one
      // request (app/api/auth/signup/route.ts), so there is no moment where
      // this browser is signed in to an account with no profile. Doing it in
      // two steps is what left five gex buyers unable to buy on 2026-11-29.
      const signup = await requestSignup(
        email,
        password,
        searchParams.get("next") ?? searchParams.get("redirect")
      );

      let userRole: string = "customer";
      let tenantSlug: string | null = null;
      if (signup.ok) {
        await refreshSession();
      } else if (signup.code === "EMAIL_EXISTS") {
        // Usually our own earlier try, whose answer was lost on the way back,
        // so the password is the one just typed. Signing in with it is the
        // honest test: a wrong password means somebody else's address.
        try {
          const account = await signIn(email, password);
          userRole = account.role;
          tenantSlug = account.tenantSlug;
        } catch {
          throw new Error("An account with this email already exists");
        }
      } else {
        throw new Error(signup.error);
      }

      // Deliberately not awaited, and deliberately allowed to fail silently.
      //
      // Confirming an email blocks nothing here: the very next thing this
      // function does may be returning a customer to the captive portal to
      // pay, and that customer is behind the paywall with no route to their
      // inbox at all. Waiting on - or failing over - an email they cannot
      // read would end a purchase for no gain. The notice on their account
      // pages picks it up later, once they are online.
      fetch("/api/auth/send-verification", { method: "POST" }).catch((error) =>
        console.error("Verification email could not be queued:", error)
      );

      if (onSuccess) {
        onSuccess();
      } else {
      // A `?next=` set by the captive portal (or any page that needed a
      // sign-in first) wins over the role-based destination. Validated, not
      // trusted: an unchecked value here is an open redirect off the back of
      // our own sign-up page. See lib/safe-redirect.ts.
      const next = safeRedirect(searchParams.get("next"));
      if (next) {
        // A full page load, not router.push: `next` can point at a different
        // tenant subdomain, and a client-side navigation across origins does
        // not reliably do anything at all.
        window.location.assign(next);
        return;
      }

        // Redirect based on role
        if (userRole === "superadmin") {
          router.push("/superadmin");
        } else if (userRole === "owner") {
          // Only reachable when an existing owner account re-registers --
          // a fresh sign-up has no tenant yet and falls through to `/`.
          const slug = tenantSlug ?? (await resolveOwnerTenantSlug());
          if (slug) {
            pushTenantUrl(router, slug, "/admin");
          } else {
            router.push("/");
          }
        } else {
          // Customer - go to home
          router.push("/");
        }
      }
    } catch (err: unknown) {
      console.error("Registration error:", err);
      setError(err instanceof Error && err.message ? err.message : "Failed to register. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2">
        <Label htmlFor="register-email">Email</Label>
        <Input
          id="register-email"
          type="email"
          placeholder="m@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={loading}
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="register-password">Password</Label>
        <PasswordInput
          id="register-password"
          placeholder="At least 6 characters"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          disabled={loading}
          minLength={6}
        />
        <p className="text-xs text-muted-foreground">
          Must be at least 6 characters
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="register-confirm-password">Confirm Password</Label>
        <PasswordInput
          id="register-confirm-password"
          placeholder="Re-enter your password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
          disabled={loading}
        />
      </div>

      <Button type="submit" className="w-full" disabled={loading}>
        {loading ? "Creating account..." : "Create Account"}
      </Button>
    </form>
  );
}
