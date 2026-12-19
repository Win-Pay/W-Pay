"use client";

import { useCallback, useEffect, useState } from "react";
import type { SettlementBatchSummary, WPayApi } from "@wpay/sdk/api";
import type { TransactionIntent, UserRole } from "@wpay/types";
import { Alert, Badge, Button, Card, EmptyState, Field, Input, Textarea, TransactionHash, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { usePanelState } from "@wpay/hooks/tabs";
import { adminCapabilities, adminOnlyReason, settlementCancelDisabled } from "../lib/permissions";
import { TableRegion } from "../components/TableRegion";

export default function SettlementsPanel({
  api,
  role,
  network,
  onIntent,
}: {
  api: WPayApi;
  role?: UserRole | string | null;
  network?: string | null;
  onIntent: (
    intent: TransactionIntent,
    description: string,
    after: () => Promise<void>,
  ) => void;
}): React.ReactElement {
  const canCancel = adminCapabilities(role).settlementCancellation;
  const cancelDisabled = settlementCancelDisabled(role);
  const [items, setItems] = usePanelState<SettlementBatchSummary[]>("a:settlements:items", []);
  const [token, setToken] = usePanelState("a:settlements:token", "");
  const [periodStart, setPeriodStart] = usePanelState("a:settlements:periodStart", "");
  const [periodEnd, setPeriodEnd] = usePanelState("a:settlements:periodEnd", "");
  const [entries, setEntries] = usePanelState("a:settlements:entries", "");
  const [linkValues, setLinkValues] = usePanelState<Record<string, string>>("a:settlements:linkValues", {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = usePanelState<string | null>("a:settlements:error", null);
  const [notice, setNotice] = usePanelState<string | null>("a:settlements:notice", null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const page = await api.settlements.list({ limit: 50 });
      setItems(page.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load settlements");
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  function parseEntries(): Array<{ payee: string; amount: string; merchantId?: string }> {
    return entries
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [payee, amount, merchantId] = line.split(",").map((part) => part.trim());
        if (!payee || !amount) throw new Error("each line must be payee,amount[,merchantId]");
        return { payee, amount, merchantId: merchantId || undefined };
      });
  }

  async function create(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.settlements.createBatch({
        token,
        periodStart: new Date(periodStart).toISOString(),
        periodEnd: new Date(periodEnd).toISOString(),
        entries: parseEntries(),
      });
      setNotice(
        result.intent
          ? "Settlement batch saved. Sign the window transaction to open it on chain."
          : "Settlement batch saved. Configure the settlement contract to open it on chain.",
      );
      if (result.intent) {
        onIntent(result.intent, "Open settlement window", reload);
      }
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not create settlement batch");
    } finally {
      setBusy(false);
    }
  }

  async function link(id: string): Promise<void> {
    const windowId = (linkValues[id] ?? "").trim();
    if (!/^[1-9][0-9]*$/.test(windowId)) {
      setError("window id must be a positive integer");
      return;
    }
    try {
      await api.settlements.link(id, windowId);
      setNotice(`Batch linked to on-chain window ${windowId}.`);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not link settlement window");
    }
  }

  async function buildIntents(id: string): Promise<void> {
    try {
      const result = await api.settlements.intents(id);
      if (result.intents.length === 0) {
        setNotice(
          "No transaction was built. Configure the settlement contract and an operator wallet first.",
        );
        return;
      }
      onIntent(
        result.intents[0]!,
        result.windowIdOnChain
          ? "Add settlement entry"
          : "Open settlement window",
        reload,
      );
      if (result.intents.length > 1) {
        setNotice(
          `${result.intents.length} transactions are required for this batch. Sign them one at a time; reload after each confirmation.`,
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not build settlement intents");
    }
  }

  async function execute(id: string): Promise<void> {
    if (!window.confirm("Execute this settlement window? Funds will move on-chain.")) {
      return;
    }
    try {
      const result = await api.settlements.executeIntent(id);
      if (!result.intent) {
        setNotice("Settlement execution is not available; configure the settlement contract.");
        return;
      }
      onIntent(result.intent, "Execute settlement window", reload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not build execution intent");
    }
  }

  async function cancel(id: string): Promise<void> {
    if (!canCancel) {
      setError(adminOnlyReason("Settlement cancellation", role));
      return;
    }
    if (!window.confirm("Cancel this settlement window? It will no longer be executable.")) {
      return;
    }
    try {
      const result = await api.settlements.cancelIntent(id);
      if (!result.intent) {
        setNotice("Settlement cancellation is not available; configure the settlement contract.");
        return;
      }
      onIntent(result.intent, "Cancel settlement window", reload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not build cancellation intent");
    }
  }

  return (
    <div className="wp-stack">
      <Card
        title="Open settlement batch"
        description="Entries must pay each merchant's settlement address. Amounts are in stroops."
      >
        <form onSubmit={create} className="wp-stack">
          <div className="wp-grid">
            <Field label="Asset contract">
              <Input value={token} onChange={setToken} placeholder="C… token contract" required />
            </Field>
            <Field label="Period start">
              <Input value={periodStart} onChange={setPeriodStart} type="datetime-local" required />
            </Field>
            <Field label="Period end">
              <Input value={periodEnd} onChange={setPeriodEnd} type="datetime-local" required />
            </Field>
          </div>
          <Field
            label="Entries"
            hint="One per line: payee,amount[,merchantId]. The payee must equal the merchant settlement address."
          >
            <Textarea
              value={entries}
              onChange={setEntries}
              rows={4}
              placeholder={"G…,1000000,merchant_id"}
            />
          </Field>
          {error ? <Alert tone="error">{error}</Alert> : null}
          {notice ? <Alert tone="success">{notice}</Alert> : null}
          <Button type="submit" loading={busy}>
            Create batch
          </Button>
        </form>
      </Card>

      <Card title="Settlement windows">
        {!canCancel ? (
          <div id="settlement-cancel-admin-only" style={{ marginBottom: 12 }}>
            <Alert tone="info">
              {adminOnlyReason("Settlement cancellation", role)} Batch creation, linking and
              settlement intent preparation remain available to OPERATOR accounts.
            </Alert>
          </div>
        ) : null}
        {items.length === 0 ? (
          <EmptyState title="No settlement windows" />
        ) : (
          <TableRegion label="Settlement windows table" caption="Settlement batches">
            <thead>
              <tr>
                <th scope="col">Token</th>
                <th scope="col">Period</th>
                <th scope="col">Total</th>
                <th scope="col">Status</th>
                <th scope="col">Transaction</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id}>
                  <td className="wp-mono">{row.token.slice(0, 12)}…</td>
                  <td>
                    {new Date(row.periodStart).toLocaleDateString()} –{" "}
                    {new Date(row.periodEnd).toLocaleDateString()}
                  </td>
                  <td>{formatAmount(row.total)}</td>
                  <td>
                    <Badge tone={statusTone(row.status)}>{row.status}</Badge>
                  </td>
                  <td>
                    <TransactionHash hash={row.txHash} network={network} truncate />
                  </td>
                  <td>
                    <div className="wp-stack" style={{ gap: 6 }}>
                      <div className="wp-row">
                        <Input
                          value={linkValues[row.id] ?? ""}
                          onChange={(value) =>
                            setLinkValues((current) => ({ ...current, [row.id]: value }))
                          }
                          placeholder="window id"
                        />
                        <Button small variant="secondary" onClick={() => void link(row.id)}>
                          Link
                        </Button>
                      </div>
                      <div className="wp-row">
                        <Button small onClick={() => void buildIntents(row.id)}>
                          Build intents
                        </Button>
                        {row.status === "CLOSED" ? (
                          <Button small onClick={() => void execute(row.id)}>
                            Execute
                          </Button>
                        ) : null}
                        {row.status !== "EXECUTED" ? (
                          <Button
                            small
                            variant="danger"
                            onClick={() => void cancel(row.id)}
                            disabled={cancelDisabled}
                            title={
                              cancelDisabled
                                ? adminOnlyReason("Settlement cancellation", role)
                                : undefined
                            }
                            ariaDescribedBy={
                              cancelDisabled ? "settlement-cancel-admin-only" : undefined
                            }
                          >
                            Cancel
                          </Button>
                        ) : null}
                      </div>
                    </div>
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

