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
