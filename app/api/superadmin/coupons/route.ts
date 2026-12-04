/**
 * Promo code CRUD. Superadmin only.
 *
 * Codes are never hard-deleted while they may have been redeemed - a
 * deactivated code still explains why a tenant's fee is waived. Deletion is
 * reserved for one that nobody ever used.
 */

import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { coupons } from "@/lib/db-schema";
import { verifySuperAdmin, handleAuthError } from "@/lib/auth-helpers";
import { listCoupons, normalizeCouponCode } from "@/lib/coupons";
import { z } from "zod";

const createSchema = z.object({
  code: z
    .string()
    .trim()
    .min(3, "Code must be at least 3 characters")
    .max(32, "Code must be at most 32 characters")
    .regex(
      /^[A-Za-z0-9-]+$/,
      "Code can only contain letters, numbers and hyphens"
    ),
  description: z.string().trim().max(200).default(""),
  discountType: z.enum(["percent", "amount"]).default("percent"),
  /** Percent (1-100) or kobo. Checked against its type below. */
  discountValue: z.number().int().positive(),
  durationDays: z
    .number()
    .int()
    .min(1, "Duration must be at least a day")
    .max(730, "Duration must be at most 730 days"),
  maxRedemptions: z.number().int().positive().nullable().default(null),
  expiresAt: z.string().datetime().nullable().default(null),
  active: z.boolean().default(true),
}).refine(
  (data) => data.discountType !== "percent" || data.discountValue <= 100,
  { message: "A percentage discount can't be more than 100", path: ["discountValue"] }
);

const updateSchema = z.object({
  code: z.string().min(1),
  description: z.string().trim().max(200).optional(),
  maxRedemptions: z.number().int().positive().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  active: z.boolean().optional(),
});

export async function GET(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));
    return NextResponse.json({ success: true, data: await listCoupons() });
  } catch (error) {
    console.error("List coupons error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

export async function POST(request: NextRequest) {
  try {
    const caller = await verifySuperAdmin(request.headers.get("authorization"));

    const validation = createSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const {
      code,
      description,
      discountType,
      discountValue,
      durationDays,
      maxRedemptions,
      expiresAt,
      active,
    } = validation.data;
    const normalized = normalizeCouponCode(code);

    // The code is the primary key, so the insert is the uniqueness check:
    // nothing to race, and no way for two codes to differ only by case.
    const now = new Date();
    const inserted = await db()
      .insert(coupons)
      .values({
        code: normalized,
        description,
        discountType,
        discountValue,
        durationDays,
        maxRedemptions,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        active,
        timesRedeemed: 0,
        createdBy: caller.uid,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ code: coupons.code });
    if (inserted.length === 0) {
      return NextResponse.json(
        { success: false, error: "That code already exists" },
        { status: 409 }
      );
    }

    return NextResponse.json({ success: true, data: { code: normalized } });
  } catch (error) {
    console.error("Create coupon error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

/**
 * Edit a code, or switch it off.
 *
 * `durationDays` and the discount itself are deliberately not editable.
 * Changing either would silently mean two tenants who redeemed the same code
 * got different deals, and the waiver documents already record what each one
 * was actually given. Make a new code instead.
 */
export async function PATCH(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));

    const validation = updateSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { code, ...patch } = validation.data;

    const update: Partial<typeof coupons.$inferInsert> = { updatedAt: new Date() };
    if (patch.description !== undefined) update.description = patch.description;
    if (patch.maxRedemptions !== undefined)
      update.maxRedemptions = patch.maxRedemptions;
    if (patch.active !== undefined) update.active = patch.active;
    if (patch.expiresAt !== undefined)
      update.expiresAt = patch.expiresAt ? new Date(patch.expiresAt) : null;

    const updated = await db()
      .update(coupons)
      .set(update)
      .where(eq(coupons.code, normalizeCouponCode(code)))
      .returning({ code: coupons.code });
    if (updated.length === 0) {
      return NextResponse.json(
        { success: false, error: "Coupon not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Update coupon error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));

    const { searchParams } = new URL(request.url);
    const code = searchParams.get("code");
    if (!code) {
      return NextResponse.json(
        { success: false, error: "Code is required" },
        { status: 400 }
      );
    }

    const key = normalizeCouponCode(code);
    const [coupon] = await db()
      .select({ timesRedeemed: coupons.timesRedeemed })
      .from(coupons)
      .where(eq(coupons.code, key));

    if (!coupon) {
      return NextResponse.json(
        { success: false, error: "Coupon not found" },
        { status: 404 }
      );
    }

    // A redeemed code is the only record of why somebody's fee is waived.
    // Switching it off stops new redemptions and keeps that record.
    if (coupon.timesRedeemed > 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "This code has been redeemed, so it can't be deleted. Deactivate it instead.",
        },
        { status: 409 }
      );
    }

    // Only an unredeemed code is deleted, checked again in the delete itself
    // so a redemption landing in between cannot be lost.
    await db().delete(coupons).where(and(eq(coupons.code, key), eq(coupons.timesRedeemed, 0)));

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Delete coupon error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
