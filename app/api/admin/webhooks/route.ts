/**
 * The owner's webhook endpoints: list and create. See lib/webhooks.ts.
 * Needs the API Access addon and an unlocked account; the signing secret is
 * in this response and nowhere else.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyOwnerWithTenant } from "@/lib/auth-helpers";
import { requireUnlockedOwner } from "@/lib/billing-lock";
import { requireApiAccess } from "@/lib/api-access";
import { createWithinCapacitySql } from "@/lib/tenant-capacity";
import { assertHookUrl, checkHookHostResolves } from "@/lib/safe-fetch";
import { encryptHookSecret, generateHookSecret } from "@/lib/hook-secrets";
import { eq } from "drizzle-orm";
import { webhookEndpoints } from "@/lib/db-schema";
import { newId } from "@/lib/db-rows";
import {
  MAX_ENDPOINTS,
  endpointView,
  invalidateTenantEndpoints,
  listTenantEndpoints,
} from "@/lib/webhooks";
import { createEndpointSchema } from "@/lib/webhook-admin";
import { badRequest, hookErrorResponse } from "@/lib/decision-hook-admin";

export async function GET(request: NextRequest) {
  try {
    const { tenantId } = await verifyOwnerWithTenant(request.headers.get("authorization"));
    return NextResponse.json({ success: true, data: (await listTenantEndpoints(tenantId)).map(endpointView) });
  } catch (error) {
    return hookErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const owner = await requireUnlockedOwner(request.headers.get("authorization"));
    await requireApiAccess(owner.tenantId);

    const validation = createEndpointSchema.safeParse(await request.json());
    if (!validation.success) return badRequest(validation.error.issues[0].message);

    const url = assertHookUrl(validation.data.url).toString();
    await checkHookHostResolves(url);

    // Early answer from the cached list; the transaction below holds the line.
    if ((await listTenantEndpoints(owner.tenantId)).length >= MAX_ENDPOINTS) {
      return badRequest(`You can have up to ${MAX_ENDPOINTS} endpoints. Delete one first.`, 409);
    }

    const secret = generateHookSecret();
    const encrypted = encryptHookSecret(secret);
    const endpointId = newId();
    await createWithinCapacitySql({
      tenantId: owner.tenantId,
      resource: "webhookEndpoints",
      checks: [
        {
          counted: { table: webhookEndpoints, where: eq(webhookEndpoints.tenantId, owner.tenantId) },
          allowed: MAX_ENDPOINTS,
          fullMessage: `You can have up to ${MAX_ENDPOINTS} endpoints. Delete one first.`,
        },
      ],
      write: (tx) => tx.insert(webhookEndpoints).values({
      id: endpointId,
      tenantId: owner.tenantId,
      url,
      description: validation.data.description,
      events: [...new Set(validation.data.events)],
      secretCiphertext: encrypted.ciphertext,
      secretKeyVersion: encrypted.keyVersion,
      previousSecretCiphertext: null,
      previousSecretKeyVersion: null,
      previousSecretExpiresAt: null,
      // On from the start, unlike a decision hook: a webhook that fails
      // costs nobody a sale, and the owner wants events from now.
      active: true,
      disabledReason: null,
      failingSince: null,
      createdBy: owner.uid,
      createdAt: new Date(),
      }),
    });
    invalidateTenantEndpoints(owner.tenantId);

    const created = (await listTenantEndpoints(owner.tenantId)).find((e) => e.id === endpointId);
    return NextResponse.json({ success: true, data: { endpoint: created ? endpointView(created) : null, secret } });
  } catch (error) {
    return hookErrorResponse(error);
  }
}
