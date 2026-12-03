import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vouchers } from "@/lib/db-schema";
import { parseRow } from "@/lib/db-rows";
import { VoucherSchema, type Voucher } from "@/types/schemas";
import { notFound, publicApi } from "@/lib/public-api";
import { publicVoucher } from "@/lib/public-api-serializers";
import { PublicVoucherSchema } from "@/lib/api-schemas";

export const GET = publicApi(
  {
    scope: "vouchers:read",
    summary: "Get a voucher",
    description: "Never includes the password.",
    response: PublicVoucherSchema,
  },
  async ({ tenantId }, { id }: { id: string }) => {
    const [row] = await db()
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.id, id)));
    const voucher = row ? (parseRow(VoucherSchema, "vouchers", row) as Voucher) : null;
    if (!voucher) notFound("voucher");
    return { data: publicVoucher(voucher), reads: 1 };
  }
);
