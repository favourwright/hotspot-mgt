"use client";

import { resolveOwnerTenantSlug } from "@/lib/owner-redirect";
import { pushTenantUrl } from "@/lib/tenant-url";
import { safeRedirect } from "@/lib/safe-redirect";
import { useErrorState } from "@/components/system/use-error-state";
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { signInWithCustomToken, signInWithEmailAndPassword } from "@firebase/auth";
import { auth } from "@/lib/firebase";
import { beginSignIn, establishSession } from "@/lib/session-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

interface RegisterFormProps {
  onSuccess?: () => void;
}

type SignupAnswer =
  | { ok: true; token: string }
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
async function requestSignup(email: string, password: string): Promise<SignupAnswer> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = await response.json().catch(() => null);
      if (body?.success && typeof body.data?.token === "string") {
        return { ok: true, token: body.data.token };
      }
      // A clear refusal (4xx), or the account made with no token: no retry.
      if (response.status < 500 || body?.code === "TOKEN_FAILED") {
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

    if (!auth) {
      setError("Authentication not initialized");
      setLoading(false);
      return;
    }

    // Held until the cookie exists: the auth listener fires the instant
    // Firebase creates the account, and a browser that is signed in with no
    // session yet is the one case that must not be read as a dead session.
    const signUpDone = beginSignIn();

    try {
      // The server makes the login, the profile and the claims in one
      // request (app/api/auth/signup/route.ts), so there is no moment where
      // this browser is signed in to an account with no profile. Doing it
      // here in two steps is what left five gex buyers unable to buy on
      // 2026-11-29: Firebase made the login and the second call never
      // arrived.
      const signup = await requestSignup(email, password);

      let user;
      let userRole: string = "customer";
      if (signup.ok) {
        user = (await signInWithCustomToken(auth, signup.token)).user;
      } else if (signup.code === "EMAIL_EXISTS" || signup.code === "TOKEN_FAILED") {
        // Usually our own earlier try, whose answer was lost on the way back,
        // so the password is the one just typed. Signing in with it is the
        // honest test: a wrong password means somebody else's address.
        try {
          user = (await signInWithEmailAndPassword(auth, email, password)).user;
        } catch {
          throw new Error("An account with this email already exists");
        }
        // The sign-in path: re-syncs claims and resolves the role this
        // account really has, exactly as the login form does.
        const resolved = await fetch("/api/auth/register", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${await user.getIdToken()}`,
          },
          body: JSON.stringify({ uid: user.uid }),
        })
          .then((response) => response.json())
          .catch(() => null);
        userRole = resolved?.data?.role || "customer";
      } else {
        throw new Error(signup.error);
      }

      // Fresh, so the cookie below is minted from a token that carries the
      // claims the server just set.
      const freshToken = await user.getIdToken(true);

      // Mint the server-readable session cookie so admin/superadmin pages
      // can verify this account server-side, not just in client state.
      await establishSession(freshToken);

      // Deliberately not awaited, and deliberately allowed to fail silently.
      //
      // Confirming an email blocks nothing here: the very next thing this
      // function does may be returning a customer to the captive portal to
      // pay, and that customer is behind the paywall with no route to their
      // inbox at all. Waiting on - or failing over - an email they cannot
      // read would end a purchase for no gain. The notice on their account
      // pages picks it up later, once they are online.
      fetch("/api/auth/send-verification", {
        method: "POST",
        headers: { Authorization: `Bearer ${freshToken}` },
      }).catch((error) =>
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
          const slug = await resolveOwnerTenantSlug();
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
      // Firebase auth errors carry a string `code`; anything else has none.
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "auth/email-already-in-use") {
        setError("An account with this email already exists");
      } else if (code === "auth/invalid-email") {
        setError("Invalid email address");
      } else {
        setError(
          err instanceof Error && err.message ? err.message : "Failed to register. Please try again."
        );
      }
    } finally {
      signUpDone();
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
        <Input
          id="register-password"
          type="password"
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
        <Input
          id="register-confirm-password"
          type="password"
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
