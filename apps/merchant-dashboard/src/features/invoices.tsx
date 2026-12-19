"use client";

import { useCallback, useEffect, useState } from "react";
import type { WPayApi } from "@wpay/sdk/api";
import type { InvoiceRecord, MerchantRecord } from "@wpay/types";
import { Alert, Badge, Button, Card, EmptyState, Field, Input, TransactionHash, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";
import {
  invoiceCheckoutUrl,
  resolveCheckoutBase,
  type CheckoutBaseResolution,
} from "../lib/checkout";

export default function Invoices({
  api,
  merchant,
  checkout,
  network,
}: {
  api: WPayApi;
  merchant: MerchantRecord;
  checkout?: CheckoutBaseResolution;
  network?: string | null;
}): React.ReactElement {
  const checkoutResolution = checkout ?? resolveCheckoutBase();
  const [items, setItems] = usePanelState<InvoiceRecord[]>(`m:${merchant.id}:invoices:items`, []);
  const [amount, setAmount] = usePanelState(`m:${merchant.id}:invoices:amount`, "");
  const [memo, setMemo] = usePanelState(`m:${merchant.id}:invoices:memo`, "");
  const [token, setToken] = usePanelState(`m:${merchant.id}:invoices:token`, "");
  const [days, setDays] = usePanelState(`m:${merchant.id}:invoices:days`, "7");
  const [busy, setBusy] = useState(false);
  const [error, setError] = usePanelState<string | null>(`m:${merchant.id}:invoices:error`, null);
  const [created, setCreated] = usePanelState<InvoiceRecord | null>(`m:${merchant.id}:invoices:created`, null);

  const reload = useCallback(
    () =>
      api.invoices
        .list({ merchantId: merchant.id, limit: 50 })
        .then((page) => setItems(page.items))
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "failed")),
    [api, merchant.id],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  async function create(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const invoice = await api.invoices.create({
        merchantId: merchant.id,
        token,
        amount,
        memo: memo || undefined,
        dueAt: new Date(Date.now() + Number(days) * 86_400_000),
      });
      setCreated(invoice);
      setAmount("");
      setMemo("");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not create invoice");
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string): Promise<void> {
    if (!window.confirm("Cancel this invoice? The payment link will stop accepting payments.")) {
      return;
    }
    try {
      await api.invoices.cancel(id);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not cancel invoice");
    }
  }

  const checkoutUrl = created
    ? invoiceCheckoutUrl(checkoutResolution, created.number)
    : null;

  return (
    <div className="wp-stack">
      <Card title="Create invoice">
        {checkoutResolution.error ? (
          <Alert tone="error">{checkoutResolution.error}</Alert>
        ) : null}
        <form onSubmit={create} className="wp-stack">
          <div className="wp-grid">
            <Field label="Amount (stroops)">
              <Input value={amount} onChange={setAmount} placeholder="10000000" required />
            </Field>
            <Field label="Asset contract">
              <Input
                value={token}
                onChange={setToken}
                placeholder="C… token contract id"
                required
              />
            </Field>
            <Field label="Due in (days)">
              <Input value={days} onChange={setDays} type="number" min="1" max="365" />
            </Field>
          </div>
          <Field label="Memo">
            <Input value={memo} onChange={setMemo} placeholder="PO number or description" />
          </Field>
          {error ? <Alert tone="error">{error}</Alert> : null}
          {created ? (
            <Alert tone={checkoutUrl ? "success" : "info"}>
              Invoice {created.number} created.{" "}
              {checkoutUrl ? (
                <a href={checkoutUrl}>Open checkout</a>
              ) : (
                "Checkout link unavailable until the checkout URL is configured."
              )}
            </Alert>
          ) : null}
          <Button type="submit" loading={busy}>
            Create invoice
          </Button>
        </form>
      </Card>

      <Card title="Invoices">
        {items.length === 0 ? (
          <EmptyState title="No invoices yet" />
        ) : (
          <TableRegion label="Invoices table" caption="Merchant invoices">
            <thead>
              <tr>
                <th scope="col">Number</th>
                <th scope="col">Amount</th>
                <th scope="col">Due</th>
                <th scope="col">Status</th>
                <th scope="col">Transaction</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {items.map((invoice) => (
                <tr key={invoice.id}>
                  <td className="wp-mono">{invoice.number}</td>
                  <td>{formatAmount(invoice.amount)}</td>
                  <td>{new Date(invoice.dueAt).toLocaleDateString()}</td>
                  <td>
                    <Badge tone={statusTone(invoice.status)}>{invoice.status}</Badge>
                  </td>
                  <td>
                    <TransactionHash hash={invoice.txHash} network={network} truncate />
                  </td>
                  <td>
                    {invoice.status === "OPEN" ? (
                      <Button small variant="secondary" onClick={() => void cancel(invoice.id)}>
                        Cancel
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        )}
      </Card>
    </div>
  );
}

