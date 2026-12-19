"use client";

import { useEffect } from "react";
import type { WPayApi } from "@wpay/sdk/api";
import { Alert, Badge, Card, EmptyState, TransactionHash, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";

export default function Settlements({
  api,
  merchantId,
  network,
}: {
  api: WPayApi;
  merchantId: string;
  network?: string | null;
}): React.ReactElement {
  const [items, setItems] = usePanelState<
    Array<{
      id: string;
      token: string;
      periodStart: string;
      periodEnd: string;
      status: string;
      total: string;
      txHash?: string | null;
    }>
  >(`m:${merchantId}:settlements:items`, []);
  const [error, setError] = usePanelState<string | null>(`m:${merchantId}:settlements:error`, null);

  useEffect(() => {
    api.settlements
      .list({ merchantId, limit: 50 })
      .then((page) => setItems(page.items))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "failed"));
  }, [api, merchantId]);

  return (
    <Card
      title="Settlement batches"
      description="On-chain settlement windows that include this merchant. Operators open, close and execute them."
    >
      {error ? <Alert tone="error">{error}</Alert> : null}
      {items.length === 0 ? (
        <EmptyState
          title="No settlement batches"
          description="Batches created by the platform operator appear here."
        />
      ) : (
        <TableRegion label="Settlement batches table" caption="Merchant settlement batches">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Period</th>
              <th scope="col">Total</th>
              <th scope="col">Status</th>
              <th scope="col">Transaction</th>
            </tr>
          </thead>
          <tbody>
            {items.map((entry) => (
              <tr key={entry.id}>
                <td className="wp-mono">{entry.token.slice(0, 12)}…</td>
                <td>
                  {new Date(entry.periodStart).toLocaleDateString()} –{" "}
                  {new Date(entry.periodEnd).toLocaleDateString()}
                </td>
                <td>{formatAmount(entry.total)}</td>
                <td>
                  <Badge tone={statusTone(entry.status)}>{entry.status}</Badge>
                </td>
                <td>
                  <TransactionHash hash={entry.txHash} network={network} truncate />
                </td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      )}
    </Card>
  );
}

