"use client";

import { useErrorState } from "@/components/system/use-error-state";
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { signIn, SignInError } from "@/lib/session-client";
import { goToPostLoginDestination } from "@/lib/post-login-destination";
import { safeRedirect } from "@/lib/safe-redirect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

interface LoginFormProps {
  onSuccess?: () => void;
  onSwitchToRegister?: () => void;
  /** Hands the typed email over so the reset form opens prefilled. */
  onForgotPassword?: (email: string) => void;
}

export function LoginForm({
  onSuccess,
  onForgotPassword,
}: LoginFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useErrorState("Sign in failed");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      // Sets the session cookie, which is all that gates the app, and
      // answers with the role for the redirect below - only a hint: every
      // page re-checks it on the server.
      const account = await signIn(email, password);

      if (onSuccess) {
        onSuccess();
        return;
      }
      // A `?next=` set by the captive portal (or any page that needed a
      // sign-in first) wins over the role-based destination. Validated, not
      // trusted: an unchecked value here is an open redirect off the back of
      // our own sign-in page. See lib/safe-redirect.ts.
      const next = safeRedirect(searchParams.get("next"));
      if (next) {
        // A full page load, not router.push: `next` can point at a different
        // tenant subdomain, and a client-side navigation across origins does
        // not reliably do anything at all.
        window.location.assign(next);
        return;
      }

      // Shared with the gate on `/auth`, which bounces an already-signed-in
      // visitor to the same place this sends them.
      await goToPostLoginDestination(router, { role: account.role, tenantSlug: account.tenantSlug });
    } catch (err: unknown) {
      console.error("Login error:", err);
      setError(err instanceof SignInError ? err.message : "Failed to login. Please try again.");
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
        <Label htmlFor="login-email">Email</Label>
        <Input
          id="login-email"
          type="email"
          placeholder="m@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={loading}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="login-password">Password</Label>
          {onForgotPassword && (
            <button
              type="button"
              onClick={() => onForgotPassword(email)}
              className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Forgot password?
            </button>
          )}
        </div>
        <PasswordInput
          id="login-password"
          placeholder="Enter your password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          disabled={loading}
        />
      </div>

      <Button type="submit" className="w-full" disabled={loading}>
        {loading ? "Logging in..." : "Login"}
      </Button>
    </form>
  );
}
