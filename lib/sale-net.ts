// Pure, so the dashboard's client components can use it (lib/sale-fees.ts reads the database).

/**
 * What a sale left the tenant, after the provider's fee where they bear it.
 *
 *  - no payee: not split (a sale from before Knomad Pay), the whole amount, as the
 *    transactions table has always shown it;
 *  - split, share unknown: null (unknown, not zero);
 *  - split, the tenant's part of the fee not known yet: their share, `feePending`.
 */
export function saleNet(p: {
  amount: number;
  payeeReference?: string | null;
  tenantShareKobo?: number | null;
  tenantFeeKobo?: number | null;
}): { netKobo: number | null; feeKobo: number | null; feePending: boolean } {
  if (!p.payeeReference) return { netKobo: p.amount, feeKobo: null, feePending: false };
  if (p.tenantShareKobo == null) return { netKobo: null, feeKobo: null, feePending: false };
  if (p.tenantFeeKobo == null) return { netKobo: p.tenantShareKobo, feeKobo: null, feePending: true };
  return { netKobo: p.tenantShareKobo - p.tenantFeeKobo, feeKobo: p.tenantFeeKobo, feePending: false };
}

/**
 * A sale's shares as the `Payment` records them, which is one meaning for every sale:
 * `tenantShareKobo` the tenant's share **before** the payment fee, `tenantFeeKobo` the fee
 * taken from it, `platformShareKobo` the platform's commission (plus any fee the buyer
 * paid on top). What reached the tenant is `tenantShareKobo - tenantFeeKobo` (`saleNet`).
 *
 * Knomad Pay reports the split as sent, and since 2026-12-06 a tenant who bears the fee
 * has it withheld in the split itself (`checkoutTenantFeeKobo`, fixed at checkout): the
 * split's tenant amount is already net, and the fee sits on the platform's side. Recorded
 * as sent, that double-counted the fee in the tenant's earnings and showed it as
 * platform share (starlinkkonnect, 2026-12-06). So it is moved back here. Before then
 * (`checkoutTenantFeeKobo` null) Monnify took the fee from the tenant's share itself, and
 * the split as sent already has this meaning.
 */
export function recordedSaleShares(
  split: { tenantShareKobo: number; platformShareKobo: number; tenantFeeKobo: number | null } | undefined,
  checkoutTenantFeeKobo: number | null
): { tenantShareKobo: number | null; platformShareKobo: number | null; tenantFeeKobo: number | null } {
  if (!split) return { tenantShareKobo: null, platformShareKobo: null, tenantFeeKobo: null };
  if (checkoutTenantFeeKobo === null) {
    return { tenantShareKobo: split.tenantShareKobo, platformShareKobo: split.platformShareKobo, tenantFeeKobo: split.tenantFeeKobo };
  }
  return {
    tenantShareKobo: split.tenantShareKobo + checkoutTenantFeeKobo,
    platformShareKobo: split.platformShareKobo - checkoutTenantFeeKobo,
    tenantFeeKobo: checkoutTenantFeeKobo,
  };
}
