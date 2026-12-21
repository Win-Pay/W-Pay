"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import type { AdminMerchantRecord, HealthStatus } from "@wpay/sdk/api";
import type { TransactionIntent } from "@wpay/types";
import {
  Alert,
  AccountPasswordChange,
  Badge,
  Brand,
  Button,
  Card,
  PageHeader,
  Spinner,
  Stat,
  Tabs,
  TransactionHash,
} from "@wpay/ui";
import { useSession } from "@wpay/hooks/session";
import { clearPanelState } from "@wpay/hooks/tabs";
import { LazyPanel, PanelLoading } from "../components/LazyPanel";
import Login from "../features/login";
import { ADMIN_TABS, type Tab } from "../lib/tabs";
import type { PendingIntent } from "../lib/types";
import { adminCapabilities, adminOnlyReason, roleBadge } from "../lib/permissions";

const MerchantsPanel = dynamic(() => import("../features/merchants"), {
  ssr: false,
  loading: () => <PanelLoading label="Merchants" />,
});
const NotificationsPanel = dynamic(() => import("../features/notifications"), {
  ssr: false,
  loading: () => <PanelLoading label="Notifications" />,
});
const AuditLogsPanel = dynamic(() => import("../features/audit-logs"), {
  ssr: false,
  loading: () => <PanelLoading label="Audit logs" />,
});
const IndexerPanel = dynamic(() => import("../features/indexer"), {
  ssr: false,
  loading: () => <PanelLoading label="Indexer" />,
});
const TreasuryPanel = dynamic(() => import("../features/treasury"), {
  ssr: false,
  loading: () => <PanelLoading label="Treasury" />,
});
const SettlementsPanel = dynamic(() => import("../features/settlements"), {
  ssr: false,
  loading: () => <PanelLoading label="Settlements" />,
});
const IntentSignerPanel = dynamic(() => import("../features/intent-signer"), {
  ssr: false,
  loading: () => <PanelLoading label="Transaction signer" />,
});

export default function AdminDashboard(): React.ReactElement {
  const session = useSession();
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [merchants, setMerchants] = useState<AdminMerchantRecord[]>([]);
  const [tab, setTab] = useState<Tab>("merchants");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ description: string; hash: string } | null>(
    null,
  );
  const [pending, setPending] = useState<PendingIntent | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);

  const capabilities = adminCapabilities(session.user?.role);
  const isStaff = capabilities.staff;
  const badge = roleBadge(session.user?.role);
  const network = health?.networkPassphrase ?? health?.network ?? null;

  const load = useCallback(async () => {
    if (!session.token || !isStaff) return;
    try {
      const [healthStatus, merchantPage] = await Promise.all([
        session.api.health(),
        session.api.admin.merchants(),
      ]);
      setHealth(healthStatus);
      setMerchants(merchantPage.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load admin data");
    }
  }, [isStaff, session.api, session.token]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!session.restoring && session.token && session.user && !isStaff) {
      session.logout();
    }
  }, [isStaff, session.restoring, session.token, session.user, session.logout]);

  if (session.configError) {
    return (
      <main className="admin-shell">
        <Card title="Backend not configured">
          <Alert tone="error">{session.configError}</Alert>
        </Card>
      </main>
    );
  }

  if (session.restoring) {
    return (
      <main className="admin-shell">
        <Card title="Restoring session">
          <div className="wp-row">
            <Spinner />
            <span className="wp-muted">Checking your saved sign-in…</span>
          </div>
        </Card>
      </main>
    );
  }

  if (!session.token || !isStaff) {
    return <Login session={session} />;
  }

  const queueIntent = (
    intent: TransactionIntent,
    description: string,
    after?: () => void | Promise<void>,
  ): void => {
    setPending({ intent, description, after });
    setNotice(`${description} transaction built. Review and sign it with the operator wallet.`);
  };

  async function setStatus(id: string, action: "approve" | "suspend"): Promise<void> {
    try {
      const result =
        action === "approve"
          ? await session.api.merchants.approve(id)
          : await session.api.merchants.suspend(id);
      if (result.transaction) {
        queueIntent(result.transaction, `Merchant ${action}`, load);
      } else {
        setNotice(`Merchant ${action}d in the API. No on-chain registry is configured.`);
        await load();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "action failed");
    }
  }

  async function emergency(action: "pause" | "unpause"): Promise<void> {
    if (!capabilities.emergencyControls) {
      setError(adminOnlyReason("Emergency contract controls", session.user?.role));
      return;
    }
    if (
      action === "pause" &&
      !window.confirm(
        "Pause all contracts? New payments, settlements and refunds will be blocked until unpaused.",
      )
    ) {
      return;
    }
    try {
      const transaction =
        action === "pause" ? await session.api.admin.pause() : await session.api.admin.unpause();
      queueIntent(transaction, `Emergency ${action}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `${action} failed`);
    }
  }

  return (
    <>
      <nav className="wp-nav">
        <div className="wp-nav-inner">
          <Brand />
          <div className="wp-row">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <span className="wp-muted">{session.user?.email}</span>
            {session.user && !session.user.email.endsWith("@wpay.local") ? (
              <Button variant="secondary" small onClick={() => setChangingPassword((value) => !value)}>
                Change password
              </Button>
            ) : null}
            <Button small variant="secondary" onClick={() => {
              clearPanelState();
              session.logout();
            }}>
              Sign out
            </Button>
          </div>
        </div>
      </nav>

      <main className="admin-shell">
        {changingPassword ? (
          <div style={{ marginBottom: 20 }}>
            <AccountPasswordChange
              onChangePassword={async (currentPassword, newPassword) => {
                await session.api.auth.changePassword({ currentPassword, newPassword });
                session.logout();
              }}
              onCancel={() => setChangingPassword(false)}
            />
          </div>
        ) : null}
        <PageHeader
          title="Platform administration"
          description="Merchant onboarding, incident controls and indexed state."
          actions={
            <div className="wp-row">
              <Button
                variant="danger"
                onClick={() => void emergency("pause")}
                disabled={!capabilities.emergencyControls}
                title={
                  capabilities.emergencyControls
                    ? undefined
                    : adminOnlyReason("Emergency contract controls", session.user?.role)
                }
                ariaDescribedBy={
                  capabilities.emergencyControls ? undefined : "emergency-controls-reason"
                }
              >
                Pause all
              </Button>
              <Button
                variant="secondary"
                onClick={() => void emergency("unpause")}
                disabled={!capabilities.emergencyControls}
                title={
                  capabilities.emergencyControls
                    ? undefined
                    : adminOnlyReason("Emergency contract controls", session.user?.role)
                }
                ariaDescribedBy={
                  capabilities.emergencyControls ? undefined : "emergency-controls-reason"
                }
              >
                Unpause
              </Button>
            </div>
          }
        />

        {!capabilities.emergencyControls ? (
          <div id="emergency-controls-reason" style={{ marginBottom: 20 }}>
            <Alert tone="info">
              Pause all and Unpause are restricted to ADMIN accounts. You are signed in as{" "}
              {session.user?.role}; these emergency controls are disabled. Merchants, audit logs,
              indexer, treasury overview and settlement batch preparation remain available.
            </Alert>
          </div>
        ) : null}

        {error ? <Alert tone="error">{error}</Alert> : null}
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        {confirmation ? (
          <Alert tone="success">
            {confirmation.description} confirmed on chain:{" "}
            <TransactionHash hash={confirmation.hash} network={network} />
          </Alert>
        ) : null}

        <div className="wp-grid" style={{ marginBottom: 20 }}>
          <Stat
            label="API"
            value={health?.status ?? "…"}
            hint={health ? `uptime ${health.uptimeSeconds}s` : "loading"}
          />
          <Stat label="Database" value={health?.database ?? "…"} />
          <Stat label="Soroban" value={health?.soroban ?? "…"} />
          <Stat
            label="Contracts configured"
            value={health ? Object.keys(health.contracts).length : 0}
            hint="configured in this deployment"
          />
        </div>

        {pending ? (
          <div style={{ marginBottom: 20 }}>
            <LazyPanel active>
              <IntentSignerPanel
                api={session.api}
                intent={pending.intent}
                description={pending.description}
                onSigned={(hash) => {
                  setNotice(null);
                  setConfirmation({ description: pending.description, hash });
                  setPending(null);
                  void pending.after?.();
                }}
                onDismiss={() => setPending(null)}
              />
            </LazyPanel>
          </div>
        ) : null}

        <Tabs<Tab>
          label="Admin sections"
          idPrefix="admin"
          className="admin-tabs"
          tabClassName="admin-tab"
          tabs={ADMIN_TABS.map((entry) => ({
            id: entry,
            label: entry[0]!.toUpperCase() + entry.slice(1),
          }))}
          value={tab}
          onChange={setTab}
        >
          {tab === "merchants" ? (
            <LazyPanel>
              <MerchantsPanel merchants={merchants} onStatus={setStatus} />
            </LazyPanel>
          ) : null}
          {tab === "notifications" ? (
            <LazyPanel>
              <NotificationsPanel api={session.api} />
            </LazyPanel>
          ) : null}
          {tab === "audit" ? (
            <LazyPanel>
              <AuditLogsPanel api={session.api} network={network} />
            </LazyPanel>
          ) : null}
          {tab === "indexer" ? (
            <LazyPanel>
              <IndexerPanel
                api={session.api}
                network={network}
                role={session.user?.role}
                contracts={Object.entries(health?.contracts ?? {})
                  .filter(([, configured]) => configured)
                  .map(([name]) => name)}
              />
            </LazyPanel>
          ) : null}
          {tab === "treasury" ? (
            <LazyPanel>
              <TreasuryPanel
                api={session.api}
                role={session.user?.role}
                onIntent={(intent, after) => queueIntent(intent, "Treasury withdrawal", after)}
              />
            </LazyPanel>
          ) : null}
          {tab === "settlements" ? (
            <LazyPanel>
              <SettlementsPanel
                api={session.api}
                role={session.user?.role}
                network={network}
                onIntent={(intent, description, after) => queueIntent(intent, description, after)}
              />
            </LazyPanel>
          ) : null}
        </Tabs>
      </main>
    </>
  );
}
