import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { sendEmail } from "@/lib/email";
import { passwordResetLink } from "@/lib/email-identity";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/client-ip";

/**
 * Sends the password reset email through our own sender, with a single-use
 * link to our own /auth/action page (lib/email-identity.ts).
 *
 * Two things this route owes:
 *
 * 1. **The same answer for everyone.** A stranger asking about an address
 *    with no account gets exactly the response an account holder gets, or
 *    the form becomes a way to find out who has an account here.
 * 2. **A rate limit,** or anyone could make our Mailtrap account mail any
 *    address on demand. Per address as well as per IP, because a whole
 *    hotspot shares one public IP and the per-IP limit has to allow for that.
 *
 * `sendEmail()` swallows failures. A reset that did not go is logged loudly,
 * since it is the one email standing between someone and their account; the
 * person sees the same answer and can ask again.
 */

export const dynamic = "force-dynamic";

const Body = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

// A venue's worth of people behind one address, forgetting passwords.
const PER_IP = { max: 10, windowMs: 15 * 60 * 1000 };
// Enough for "I didn't get it" twice, not enough to bury someone's inbox.
const PER_ADDRESS = { max: 3, windowMs: 60 * 60 * 1000 };

const SENT = { success: true } as const;

export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: "That doesn't look like a valid email address." },
      { status: 400 }
    );
  }
  const email = parsed.data.email;

  // The address is hashed for the limiter key: rate-limit.ts holds keys in
  // memory, and a list of addresses people typed is not worth keeping.
  const addressKey = createHash("sha256").update(email).digest("hex").slice(0, 32);
  const limited =
    !rateLimit(`password-reset:ip:${clientIp(request.headers)}`, PER_IP).ok ||
    !rateLimit(`password-reset:address:${addressKey}`, PER_ADDRESS).ok;
  if (limited) {
    // Said whether or not the address has an account, like everything here.
    return NextResponse.json(
      { success: false, error: "Too many attempts. Wait a few minutes and try again." },
      { status: 429 }
    );
  }

  let link: string | null;
  try {
    link = await passwordResetLink(email);
  } catch (error) {
    // The database could not make a link. Said the same way to everyone.
    console.error("[password-reset] could not make a link:", error);
    return NextResponse.json(
      { success: false, error: "We couldn't send that just now. Please try again." },
      { status: 503 }
    );
  }

  if (!link) {
    // No account. Nothing to send, and the same reply as when there is.
    return NextResponse.json(SENT);
  }

  const outcome = await sendEmail("account.password_reset", {
    to: email,
    variables: { email, reset_url: link },
  });

  if (!outcome.sent) {
    // Loud on purpose: a run of these means our sending is broken.
    console.error(
      `[password-reset] NOT SENT (${outcome.reason}${outcome.detail ? `: ${outcome.detail}` : ""})`
    );
  }

  return NextResponse.json(SENT);
}
