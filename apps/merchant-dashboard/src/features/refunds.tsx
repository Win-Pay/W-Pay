"use client";

import { useCallback, useEffect, useState } from "react";
import type { WPayApi } from "@wpay/sdk/api";
import type { RefundRecord } from "@wpay/types";
import { Alert, Badge, Button, Card, EmptyState, TransactionHash, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { freighterAddress, signWithFreighter } from "@wpay/hooks/freighter";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";

export default function Refunds({
  api,
  merchantId,
  network,
}: {
  api: WPayApi;
  merchantId: string;
  network?: string | null;
}): React.ReactElement {
  const [items, setItems] = usePanelState<RefundRecord[]>(`m:${merchantId}:refunds:items`, []);
  const [error, setError] = usePanelState<string | null>(`m:${merchantId}:refunds:error`, null);
  const [notice, setNotice] = usePanelState<string | null>(`m:${merchantId}:refunds:notice`, null);
  const [wallet, setWallet] = usePanelState<string | null>(`m:${merchantId}:refunds:wallet`, null);
  const [approval, setApproval] = usePanelState<{
    xdr: string;
    networkPassphrase: string;
    refundId?: string;
  } | null>(`m:${merchantId}:refunds:approval`, null);
  const [submitted, setSubmitted] = usePanelState<string[]>(`m:${merchantId}:refunds:submitted`, []);
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);

  const reload = useCallback(
    () =>
      api.refunds
        .list({ merchantId, limit: 50 })
        .then((page) => setItems(page.items))
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "failed")),
    [api, merchantId],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  async function signApproval(next: {
    xdr: string;
    networkPassphrase: string;
    refundId?: string;
  }): Promise<void> {
    setSigning(true);
    setError(null);
    try {
      const address = wallet ?? (await freighterAddress());
      setWallet(address);
      const signedXdr = await signWithFreighter(next.xdr, next.networkPassphrase, address);
      const submitted = await api.transactions.submit(signedXdr);
      if (submitted.status !== "SUCCESS") {
        throw new Error(`transaction ${submitted.status.toLowerCase()} (${submitted.hash})`);
      }
      const refundId = next.refundId;
      if (refundId) {
        setSubmitted((previous) =>
          previous.includes(refundId) ? previous : [...previous, refundId],
        );
      }
      setConfirmedHash(submitted.hash);
      setNotice("Refund approval confirmed on chain.");
      setApproval(null);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not sign the approval");
    } finally {
      setSigning(false);
    }
  }

  async function approve(id: string): Promise<void> {
    try {
      const response = await api.refunds.approveIntent(id);
      await reload();
      if (!response.transaction) {
        setNotice(
          "Approval recorded. The on-chain refund id is not indexed yet, so no transaction can be signed.",
        );
        return;
      }
      const next = {
        xdr: response.transaction.xdr,
        networkPassphrase: response.transaction.networkPassphrase,
        refundId: id,
      };
      setApproval(next);
      if (wallet) {
        await signApproval(next);
      } else {
        setNotice(
          "Approval recorded. Connect the settlement wallet, then sign the approval transaction.",
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not approve refund");
    }
  }

  async function signRefundApproval(id: string): Promise<void> {
    setError(null);
    try {
      const response = await api.refunds.approveTransaction(id);
      const next = {
        xdr: response.transaction.xdr,
        networkPassphrase: response.transaction.networkPassphrase,
        refundId: id,
      };
      setApproval(next);
      if (wallet) {
        await signApproval(next);
      } else {
        setNotice(
          "Connect the settlement wallet, then sign the approval transaction.",
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "could not build the approval transaction",
      );
    }
  }

  async function reject(id: string): Promise<void> {
    if (!window.confirm("Reject this refund request? This cannot be undone.")) {
      return;
    }
    try {
      await api.refunds.reject(id, "declined by merchant");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not reject refund");
    }
  }

  async function connect(): Promise<void> {
    try {
      setWallet(await freighterAddress());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not connect wallet");
    }
  }

  return (
    <Card title="Refund requests">
      {error ? <Alert tone="error">{error}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {confirmedHash ? (
        <Alert tone="success">
          Confirmed transaction: <TransactionHash hash={confirmedHash} network={network} />
        </Alert>
      ) : null}
      <div className="wp-row" style={{ marginBottom: 12 }}>
        {wallet ? (
          <span className="wp-mono">
            Settlement wallet {wallet.slice(0, 8)}…{wallet.slice(-6)}
          </span>
        ) : (
          <Button small variant="secondary" onClick={() => void connect()}>
            Connect settlement wallet
          </Button>
        )}
        {approval ? (
          <Button small loading={signing} onClick={() => void signApproval(approval)}>
            Sign approval transaction
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <EmptyState title="No refund requests" />
      ) : (
        <TableRegion label="Refund requests table" caption="Merchant refund requests">
          <thead>
            <tr>
              <th scope="col">Amount</th>
              <th scope="col">Reason</th>
              <th scope="col">Status</th>
              <th scope="col">Requested</th>
              <th scope="col">Transaction</th>
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {items.map((refund) => (
              <tr key={refund.id}>
                <td>{formatAmount(refund.amount)}</td>
                <td>{refund.reason}</td>
                <td>
                  <Badge tone={statusTone(refund.status)}>{refund.status}</Badge>
                </td>
                <td>{new Date(refund.createdAt).toLocaleDateString()}</td>
                <td>
                  <TransactionHash hash={refund.txHash} network={network} truncate />
                </td>
                <td className="wp-row">
                  {refund.status === "PENDING" ? (
                    <>
                      <Button small onClick={() => void approve(refund.id)}>
                        Approve
                      </Button>
                      <Button small variant="secondary" onClick={() => void reject(refund.id)}>
                        Reject
                      </Button>
                    </>
                  ) : null}
                  {refund.status === "APPROVED" &&
                  refund.contractRefundId &&
                  !submitted.includes(refund.id) ? (
                    <Button
                      small
                      variant="secondary"
                      onClick={() => void signRefundApproval(refund.id)}
                    >
                      Sign approval
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      )}
    </Card>
  );
}

