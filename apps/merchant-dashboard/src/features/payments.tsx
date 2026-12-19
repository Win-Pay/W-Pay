"use client";

import type { WPayApi } from "@wpay/sdk/api";
import type { PaymentRecord } from "@wpay/types";
import {
  Badge,
  Card,
  EmptyState,
  PaginationControls,
  Spinner,
  TransactionHash,
  statusTone,
} from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { usePagination } from "@wpay/hooks";
import { TableRegion } from "../components/TableRegion";

export default function Payments({
  api,
  merchantId,
  network,
}: {
  api: WPayApi;
  merchantId: string;
  network?: string | null;
}): React.ReactElement {
  const page = usePagination<PaymentRecord>(
    (query) => api.payments.list({ merchantId, ...query }),
    [api, merchantId],
    { limit: 50 },
  );

  return (
    <Card title="Payments">
      {page.loading ? (
        <div className="wp-row" role="status">
          <Spinner />
          <span className="wp-muted">Loading payments…</span>
        </div>
      ) : page.items.length === 0 && !page.error ? (
        <EmptyState
          title="No payments yet"
          description="Payments appear here as soon as they are created."
        />
      ) : (
        <>
          {page.items.length > 0 ? (
            <TableRegion label="Payments table" caption="Merchant payments">
              <thead>
                <tr>
                  <th scope="col">Created</th>
                  <th scope="col">Amount</th>
                  <th scope="col">Fee</th>
                  <th scope="col">Refunded</th>
                  <th scope="col">Status</th>
                  <th scope="col">Payer</th>
                  <th scope="col">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((payment) => (
                  <tr key={payment.id}>
                    <td>{new Date(payment.createdAt).toLocaleString()}</td>
                    <td>{formatAmount(payment.amount)}</td>
                    <td>{formatAmount(payment.fee)}</td>
                    <td>{formatAmount(payment.refunded)}</td>
                    <td>
                      <Badge tone={statusTone(payment.status)}>{payment.status}</Badge>
                    </td>
                    <td className="wp-mono">{payment.payerAddress.slice(0, 8)}…</td>
                    <td>
                      <TransactionHash hash={payment.txHash} network={network} truncate />
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          ) : null}
          <PaginationControls
            itemCount={page.items.length}
            hasMore={page.hasMore}
            loading={page.loading}
            loadingMore={page.loadingMore}
            error={page.error}
            onLoadMore={page.loadMore}
            onRetry={page.retry}
            onRefresh={page.refresh}
          />
        </>
      )}
    </Card>
  );
}
