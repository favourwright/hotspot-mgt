"use client";

import { resolveOwnerTenantSlug } from "@/lib/owner-redirect";
import { pushTenantUrl } from "@/lib/tenant-url";
import { safeRedirect } from "@/lib/safe-redirect";
import { useErrorState } from "@/components/system/use-error-state";
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { createUserWithEmailAndPassword } from "@firebase/auth";
import { auth } from "@/lib/firebase";
import { beginSignIn, establishSession } from "@/lib/session-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

interface RegisterFormProps {
  onSuccess?: () => void;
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
      // Step 1: Create Firebase Auth user first
      const userCredential = await createUserWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;

      // Step 2: Get the ID token from the newly created user
      const idToken = await user.getIdToken();

      // Step 3: Call the API with the token and uid to create Firestore document
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ uid: user.uid, email }),
      });

      const data = await response.json();

      if (!data.success) {
        throw new Error(data.error || "Failed to complete registration");
      }

      // Step 4: Get user role from response
      const userRole = data.data?.role || "customer";

      // Force a token refresh so onIdTokenChanged re-reads the Firestore user
      // doc this request just created - otherwise AuthProvider's listener
      // (which fired the instant Auth created the user, before this doc
      // existed) leaves userRole stuck at null for the rest of the session,
      // and no role guard (e.g. superadmin -> /superadmin, onboarding's
      // superadmin redirect) will ever match.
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
