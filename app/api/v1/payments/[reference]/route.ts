import { and, eq, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/lib/db-schema";
import { parseRow } from "@/lib/db-rows";
import { PaymentSchema, type Payment } from "@/types/schemas";
import { paymentDocId } from "@/lib/voucher-fulfilment";
import { notFound, publicApi } from "@/lib/public-api";
import { publicPayment } from "@/lib/public-api-serializers";
import { PublicPaymentSchema } from "@/lib/api-schemas";

export const GET = publicApi(
  { scope: "payments:read", summary: "Get a payment by its reference", response: PublicPaymentSchema },
  async ({ tenantId }, { reference }: { reference: string }) => {
    // Stored at an id derived from the reference, or (written before that
    // was true) found by the reference itself. The derived id wins a tie.
    const id = paymentDocId(reference);
    const rows = await db()
      .select()
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), or(eq(payments.id, id), eq(payments.reference, reference))))
      .limit(2);
    const row = rows.find((r) => r.id === id) ?? rows[0];
    if (!row) notFound("payment");
    return { data: publicPayment(parseRow(PaymentSchema, "payments", row) as Payment), reads: 1 };
  }
);
