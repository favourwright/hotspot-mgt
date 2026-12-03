import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  applyEmailChange,
  applyEmailVerification,
  applyPasswordReset,
  peekPasswordReset,
} from "@/lib/email-identity";
import { sendEmail } from "@/lib/email";
import { clientIp } from "@/lib/client-ip";
import { rateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Spends a link we emailed (lib/email-identity.ts), for the page at
 * /auth/action. No session needed: the link is the proof, and it is often
 * opened on another device, signed out.
 *
 * `check` only reads a reset link, so the page can show whose password it is
 * about to set before asking for one.
 */
const Body = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("verifyEmail"), code: z.string().min(1).max(200) }),
  z.object({ mode: z.literal("verifyAndChangeEmail"), code: z.string().min(1).max(200) }),
  z.object({
    mode: z.literal("resetPassword"),
    code: z.string().min(1).max(200),
    check: z.boolean().optional(),
    newPassword: z.string().min(6, "Password must be at least 6 characters").max(128).optional(),
  }),
]);

/** Guessing a 256-bit token is hopeless; this only stops a loop hammering the table. */
const PER_ADDRESS = { max: 30, windowMs: 10 * 60_000 };

const INVALID = "This link has expired or has already been used. Ask for a new one.";

export async function POST(request: NextRequest) {
  if (!rateLimit(`auth-action:ip:${clientIp(request.headers)}`, PER_ADDRESS).ok) {
    return NextResponse.json({ success: false, error: "Too many attempts. Wait a few minutes and try again." }, { status: 429 });
  }
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: parsed.error.issues[0]?.message ?? "This link is incomplete." },
      { status: 400 }
    );
  }
  const body = parsed.data;

  try {
    if (body.mode === "resetPassword") {
      if (body.check || !body.newPassword) {
        const email = await peekPasswordReset(body.code);
        return email
          ? NextResponse.json({ success: true, data: { email } })
          : NextResponse.json({ success: false, error: INVALID }, { status: 410 });
      }
      const outcome = await applyPasswordReset(body.code, body.newPassword);
      return outcome.ok
        ? NextResponse.json({ success: true, data: { email: outcome.email } })
        : NextResponse.json({ success: false, error: INVALID }, { status: 410 });
    }

    const outcome =
      body.mode === "verifyEmail" ? await applyEmailVerification(body.code) : await applyEmailChange(body.code);
    if (!outcome.ok) {
      return NextResponse.json(
        {
          success: false,
          error: outcome.reason === "in-use" ? "That email address is now in use on another account." : INVALID,
        },
        { status: outcome.reason === "in-use" ? 409 : 410 }
      );
    }

    if (outcome.previousEmail) {
      // The old address is told, never asked (lib/email-identity.ts).
      await sendEmail("account.email_changed", {
        to: outcome.previousEmail,
        variables: { previous_email: outcome.previousEmail, new_email: outcome.email },
      });
    }
    return NextResponse.json({ success: true, data: { email: outcome.email } });
  } catch (error) {
    console.error("[auth/action]", error);
    return NextResponse.json({ success: false, error: "Something went wrong. Please try the link again." }, { status: 500 });
  }
}
