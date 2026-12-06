import type { Payment } from "@/types/schemas";
import { formatNaira } from "@/lib/utils";
import { saleNet } from "@/lib/sale-net";

/**
 * The tenant's share of a sale as it reached them: after the payment provider's fee
 * where they bear it (lib/sale-net.ts), with the fee, or that it is still to come.
 */
export function SaleShare({ payment }: { payment: Payment }) {
  const net = saleNet(payment);
  if (net.netKobo === null) return <>N/A</>;
  return (
    <>
      {formatNaira(net.netKobo)}
      {net.feePending ? (
        <span className="block text-xs text-muted-foreground" title="The payment provider's fee, taken from your share, is not reported yet">Payment fee pending</span>
      ) : net.feeKobo ? (
        <span className="block text-xs text-muted-foreground" title="The payment fee on this sale, taken from your share">Payment fee {formatNaira(net.feeKobo)}</span>
      ) : null}
    </>
  );
}
