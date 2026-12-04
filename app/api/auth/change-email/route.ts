import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { AuthError, verifyAuthenticated } from "@/lib/auth-helpers";
import { changeEmailLink, checkPassword, EmailInUse, loginById, tenantIdForUser } from "@/lib/email-identity";
import { notifyVerifyEmail } from "@/lib/notifications";

/**
 * Starts a change of the account's email address.
 *
 * Nothing changes here. This mints a link, sends it to the NEW address, and
 * the change commits only when it is clicked - so an address nobody can read
 * can never become the one on the account. The old address is never asked to
 * confirm anything, because not controlling it is the commonest reason to be
 * on this page at all.
 *
 * Takes the account's password in the same request, checked here, not in a
 * dialog: without it a stolen session could move the recovery address and
 * then reset the password to complete the takeover.
 */

export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().trim().toLowerCase().email("That doesn't look like a valid email address"),
  password: z.string().min(1, "Enter your password to confirm this change.").max(128),
});

export async function POST(request: NextRequest) {
  try {
    const caller = await verifyAuthenticated(request.headers.get("authorization"));

    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: parsed.error.issues[0]?.message ?? "Invalid email" },
        { status: 400 }
      );
    }

    // 401, so the dialog asks again rather than showing a dead end.
    if (!(await checkPassword(caller.uid, parsed.data.password))) {
      throw new AuthError("That password is not right. Please try again.", 401);
    }

    const newEmail = parsed.data.email;
    const currentEmail = (await loginById(caller.uid))?.email ?? "";

    if (!currentEmail) {
      throw new AuthError("This account has no email address", 400);
    }

    if (newEmail === currentEmail.toLowerCase()) {
      return NextResponse.json(
        { success: false, error: "That is already your email address." },
        { status: 400 }
      );
    }

    let link: string;
    try {
      link = await changeEmailLink(caller.uid, currentEmail, newEmail);
    } catch (error) {
      // The common one is an address already on another account. Any other
      // failure is ours, not theirs.
      if (error instanceof EmailInUse) {
        return NextResponse.json(
          {
            success: false,
            error: "That email address is already in use on another account.",
          },
          { status: 409 }
        );
      }
      throw error;
    }

    const outcome = await notifyVerifyEmail({
      email: newEmail,
      verifyUrl: link,
      tenantId: await tenantIdForUser(caller.uid),
      previousEmail: currentEmail,
    });

    if (!outcome.sent) {
      // This one matters more than a failed verification resend: the person
      // is about to be told to check an inbox nothing was sent to.
      console.error(
        `[change-email] ${caller.uid}: not sent (${outcome.reason})`
      );
      return NextResponse.json(
        {
          success: false,
          error:
            "We couldn't send the confirmation email. Your address has not been changed - please try again.",
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      data: { pendingEmail: newEmail },
    });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: error.statusCode }
      );
    }
    console.error("change-email error:", error);
    return NextResponse.json(
      { success: false, error: "Could not start the email change" },
      { status: 500 }
    );
  }
}
