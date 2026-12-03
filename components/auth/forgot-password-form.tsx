"use client";

import { useErrorState } from "@/components/system/use-error-state";
import { useState } from "react";
import { ArrowLeft, MailCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

interface ForgotPasswordFormProps {
  /** Prefills from whatever was already typed into the login form. */
  initialEmail?: string;
  onBackToLogin: () => void;
}

export function ForgotPasswordForm({
  initialEmail = "",
  onBackToLogin,
}: ForgotPasswordFormProps) {
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useErrorState("Couldn't send reset link");
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      // The route answers the same whether or not the address has an
      // account: telling a stranger which addresses are registered here
      // would make this form an account-enumeration oracle.
      const response = await fetch("/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });

      if (response.ok) {
        setSent(true);
        return;
      }
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(data?.error ?? "Couldn't send reset link. Please try again.");
    } catch (routeError) {
      console.error("Password reset failed:", routeError);
      setError("We couldn't reach the server. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  if (sent) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <span className="grid size-10 place-items-center rounded-lg bg-sunken">
            <MailCheck className="size-5" />
          </span>
          <div className="space-y-1">
            <p className="font-medium">Check your inbox</p>
            <p className="text-sm text-muted-foreground">
              If an account exists for{" "}
              <span className="font-medium text-foreground">{email}</span>,
              we&apos;ve sent a link to reset its password. The link expires in
              an hour.
            </p>
          </div>
        </div>

        <div className="flex gap-2 max-md:flex-col">
          <Button type="button" variant="ghost" onClick={onBackToLogin}>
            <ArrowLeft />
            Back to login
          </Button>
          <Button
            type="button"
            variant="outline"
            className="md:flex-1"
            onClick={() => setSent(false)}
          >
            Use a different email
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <p className="text-sm text-muted-foreground">
        Enter the email you signed up with and we&apos;ll send you a link to
        set a new password.
      </p>

      <div className="space-y-2">
        <Label htmlFor="reset-email">Email</Label>
        <Input
          id="reset-email"
          type="email"
          autoComplete="email"
          placeholder="m@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={loading}
        />
      </div>

      <div className="flex max-md:flex-col gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={onBackToLogin}
          disabled={loading}
        >
          <ArrowLeft />
          Back to login
        </Button>
        <Button type="submit" className="md:flex-1" disabled={loading}>
          {loading ? "Sending..." : "Send reset link"}
        </Button>
      </div>
    </form>
  );
}
