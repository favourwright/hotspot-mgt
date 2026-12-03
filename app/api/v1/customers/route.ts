import { z } from "zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers as customersTable } from "@/lib/db-schema";
import { byteOrder, parseRow } from "@/lib/db-rows";
import { TenantCustomerSchema, type TenantCustomer } from "@/types/schemas";
import { listQuery, publicApi } from "@/lib/public-api";
import { publicCustomer } from "@/lib/public-api-serializers";
import { PublicCustomerSchema } from "@/lib/api-schemas";

export const GET = publicApi(
  {
    scope: "customers:read",
    summary: "List customers",
    description:
      "Newest first by when they first bought, paged by cursor. `externalId` is only on the single-customer endpoint, to keep a list to one read per customer.",
    list: true,
    query: z.object(listQuery),
    response: z.array(PublicCustomerSchema),
  },
  async ({ tenantId, query }) => {
    // Keyset on (joinedAt, uid), uid in byte order as Firestore's document
    // name was, so ties cannot repeat or skip a row and cursors issued
    // before the move still work.
    let after = undefined;
    if (query.cursor) {
      const sep = query.cursor.indexOf("_");
      const at = new Date(Number(query.cursor.slice(0, sep))).toISOString();
      const uid = query.cursor.slice(sep + 1);
      after = sql`(${customersTable.joinedAt}, ${customersTable.uid} collate "C") < (${at}::timestamptz, ${uid} collate "C")`;
    }
    const rows = await db()
      .select()
      .from(customersTable)
      .where(and(eq(customersTable.tenantId, tenantId), after))
      .orderBy(desc(customersTable.joinedAt), desc(byteOrder(customersTable.uid)))
      .limit(query.limit + 1);
    const customers = rows
      .slice(0, query.limit)
      .map((r) => parseRow(TenantCustomerSchema, "customers", r) as TenantCustomer);
    const last = customers[customers.length - 1];
    return {
      data: customers.map((c) => publicCustomer(c)),
      nextCursor: rows.length > query.limit && last ? `${last.joinedAt.getTime()}_${last.uid}` : null,
      reads: Math.max(1, rows.length),
    };
  }
);
