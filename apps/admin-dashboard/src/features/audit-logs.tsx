"use client";

import { useCallback, useEffect } from "react";
import type { AuditLogRecord, WPayApi } from "@wpay/sdk/api";
import { collectTransactionHashes } from "@wpay/shared";
import { Alert, Button, Card, EmptyState, Input, TransactionHash } from "@wpay/ui";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";

export default function AuditLogs({
  api,
  network,
}: {
  api: WPayApi;
  network?: string | null;
}): React.ReactElement {
  const [items, setItems] = usePanelState<AuditLogRecord[]>("a:audit:items", []);
  const [action, setAction] = usePanelState("a:audit:action", "");
  const [error, setError] = usePanelState<string | null>("a:audit:error", null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const page = await api.admin.auditLogs({ action: action || undefined });
      setItems(page.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load audit logs");
    }
  }, [api, action]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <Card
      title="Audit log"
      description="Append-only record of administrative and money-moving actions."
    >
      <div className="wp-row" style={{ marginBottom: 12 }}>
        <Input value={action} onChange={setAction} placeholder="Filter by action" />
        <Button small variant="secondary" onClick={() => void reload()}>
          Refresh
        </Button>
      </div>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {items.length === 0 ? (
        <EmptyState title="No audit entries" />
      ) : (
        <TableRegion label="Audit log table" caption="Administrative audit entries">

          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Action</th>
              <th scope="col">Entity</th>
              <th scope="col">Actor</th>
              <th scope="col">Metadata</th>
            </tr>
          </thead>
          <tbody>
            {items.map((entry) => {
              const hashes = collectTransactionHashes(entry.metadata);
              return (
                <tr key={entry.id}>
                  <td>{new Date(entry.createdAt).toLocaleString()}</td>
                  <td className="wp-mono">{entry.action}</td>
                  <td>
                    {entry.entity}
                    {entry.entityId ? (
                      <div className="wp-mono" title={entry.entityId}>
                        {entry.entityId.slice(0, 10)}…
                      </div>
                    ) : null}
                  </td>
                  <td className="wp-mono">
                    {entry.actorAddress ? `${entry.actorAddress.slice(0, 8)}…` : entry.actorId ?? "system"}
                  </td>
                  <td className="wp-mono" style={{ minWidth: 220, maxWidth: 320, overflowWrap: "anywhere" }}>
                    {entry.metadata ? JSON.stringify(entry.metadata) : "—"}
                    {hashes.map((hash) => (
                      <TransactionHash key={hash} hash={hash} network={network} />
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </TableRegion>
      )}
    </Card>
  );
}

