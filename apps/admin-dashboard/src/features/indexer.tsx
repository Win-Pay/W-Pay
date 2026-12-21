"use client";

import { useCallback, useEffect, useState } from "react";
import type { IndexerFailureRecord, IndexerStatusRecord, WPayApi } from "@wpay/sdk/api";
import { Alert, Button, Card, EmptyState, Stat, TransactionHash } from "@wpay/ui";
import type { UserRole } from "@wpay/types";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";
import IndexerConsistencyPanel from "./indexer-consistency";
import IndexerReplayPanel from "./indexer-replay";

export default function IndexerPanel({
  api,
  network,
  role,
  contracts = [],
}: {
  api: WPayApi;
  network?: string | null;
  role?: UserRole | string | null;
  contracts?: string[];
}): React.ReactElement {
  const [status, setStatus] = usePanelState<IndexerStatusRecord | null>("a:indexer:status", null);
  const [failures, setFailures] = usePanelState<IndexerFailureRecord[]>("a:indexer:failures", []);
  const [error, setError] = usePanelState<string | null>("a:indexer:error", null);
  const [notice, setNotice] = usePanelState<string | null>("a:indexer:notice", null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const markChanged = useCallback(() => setRefreshKey((current) => current + 1), []);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [nextStatus, failurePage] = await Promise.all([
        api.admin.indexerStatus(),
        api.admin.indexerFailures(),
      ]);
      setStatus(nextStatus);
      setFailures(failurePage.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load indexer status");
    }
  }, [api, setError, setFailures, setStatus]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function resolve(id: string): Promise<void> {
    if (resolvingId) return;
    setResolvingId(id);
    setError(null);
    setNotice(null);
    try {
      await api.admin.resolveIndexerFailure(id);
      markChanged();
      setNotice(`Indexer failure ${id} marked resolved.`);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not resolve failure");
    } finally {
      setResolvingId(null);
    }
  }

  return (
    <div className="wp-stack">
      <Card
        title="Indexer status"
        description="Contract checkpoints and unresolved event failures."
      >
        <div className="wp-row" style={{ marginBottom: 12 }}>
          <Button small variant="secondary" onClick={() => void reload()}>
            Refresh
          </Button>
        </div>
        {error ? <Alert tone="error">{error}</Alert> : null}
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        <div className="admin-grid">
          <Stat label="Unresolved failures" value={status?.unresolvedFailures ?? "…"} />
          <Stat label="Tracked contracts" value={status?.checkpoints.length ?? "…"} />
        </div>
        {status && status.checkpoints.length > 0 ? (
          <div style={{ marginTop: 16 }}>
            <TableRegion label="Indexer checkpoints table" caption="Indexer contract checkpoints">
              <thead>
                <tr>
                  <th scope="col">Contract</th>
                  <th scope="col">Last ledger</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {status.checkpoints.map((checkpoint) => (
                  <tr key={checkpoint.contractId}>
                    <td className="wp-mono">{checkpoint.contractId.slice(0, 14)}…</td>
                    <td>{checkpoint.lastLedger}</td>
                    <td>{new Date(checkpoint.updatedAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          </div>
        ) : (
          <EmptyState title="No checkpoints" description="The indexer writes one per contract after each batch." />
        )}
      </Card>

      <IndexerConsistencyPanel api={api} refreshKey={refreshKey} />

      <Card title="Unresolved events">
        {failures.length === 0 ? (
          <EmptyState title="No failures" description="All observed events were ingested." />
        ) : (
          <TableRegion label="Indexer failures table" caption="Unresolved indexer events">
            <thead>
              <tr>
                <th scope="col">Contract</th>
                <th scope="col">Ledger</th>
                <th scope="col">Kind</th>
                <th scope="col">Reason</th>
                <th scope="col">Transaction</th>
                <th scope="col">Attempts</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {failures.map((failure) => (
                <tr key={failure.id}>
                  <td className="wp-mono">{failure.contractId.slice(0, 10)}…</td>
                  <td>{failure.ledger}</td>
                  <td>{failure.kind}</td>
                  <td>{failure.reason}</td>
                  <td>
                    <TransactionHash hash={failure.txHash} network={network} truncate />
                  </td>
                  <td>{failure.attempts}</td>
                  <td>
                    <Button
                      small
                      variant="secondary"
                      onClick={() => void resolve(failure.id)}
                      loading={resolvingId === failure.id}
                      disabled={resolvingId !== null}
                    >
                      Mark resolved
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        )}
      </Card>

      <IndexerReplayPanel
        api={api}
        role={role}
        contracts={contracts}
        onReplayed={markChanged}
      />
    </div>
  );
}
