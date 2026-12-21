"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { EffectiveFeeRate, MerchantRecord } from "@wpay/types";
import {
  Alert,
  AccountPasswordChange,
  Badge,
  Brand,
  Button,
  Card,
  PageHeader,
  Select,
  Spinner,
  Tabs,
  statusTone,
} from "@wpay/ui";
import { useSession } from "@wpay/hooks/session";
import { clearPanelState } from "@wpay/hooks/tabs";
import { LazyPanel, PanelLoading } from "../components/LazyPanel";
import Login from "../features/login";
import Onboarding from "../features/onboarding";
import { MERCHANT_TABS, type Tab } from "../lib/tabs";
import { resolveCheckoutBase, type CheckoutBaseResolution } from "../lib/checkout";

const OverviewPanel = dynamic(() => import("../features/overview"), {
  ssr: false,
  loading: () => <PanelLoading label="Overview" />,
});
const NotificationsPanel = dynamic(() => import("../features/notifications"), {
  ssr: false,
  loading: () => <PanelLoading label="Notifications" />,
});
const PaymentsPanel = dynamic(() => import("../features/payments"), {
  ssr: false,
  loading: () => <PanelLoading label="Payments" />,
});
const InvoicesPanel = dynamic(() => import("../features/invoices"), {
  ssr: false,
  loading: () => <PanelLoading label="Invoices" />,
});
const PaymentLinksPanel = dynamic(() => import("../features/payment-links"), {
  ssr: false,
  loading: () => <PanelLoading label="Payment links" />,
});
const RefundsPanel = dynamic(() => import("../features/refunds"), {
  ssr: false,
  loading: () => <PanelLoading label="Refunds" />,
});
const SettlementsPanel = dynamic(() => import("../features/settlements"), {
  ssr: false,
  loading: () => <PanelLoading label="Settlements" />,
});
const SubscriptionsPanel = dynamic(() => import("../features/subscriptions"), {
  ssr: false,
  loading: () => <PanelLoading label="Subscriptions" />,
});
const DevelopersPanel = dynamic(() => import("../features/developers"), {
  ssr: false,
  loading: () => <PanelLoading label="Developers" />,
});

export default function MerchantDashboard(): React.ReactElement {
  const session = useSession();
  const [merchants, setMerchants] = useState<MerchantRecord[]>([]);
  const [merchantId, setMerchantId] = useState<string>("");
  const [tab, setTab] = useState<Tab>("overview");
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [checkout, setCheckout] = useState<CheckoutBaseResolution | null>(null);
  const [network, setNetwork] = useState<string | null>(null);
  const [effectiveFee, setEffectiveFee] = useState<EffectiveFeeRate | null>(null);
  const [feeRateError, setFeeRateError] = useState<string | null>(null);
  const [loadingFeeRate, setLoadingFeeRate] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  useEffect(() => {
    setCheckout(resolveCheckoutBase());
  }, []);

  const merchant = useMemo(
    () => merchants.find((entry) => entry.id === merchantId) ?? null,
    [merchants, merchantId],
  );

  const loadMerchants = useCallback(async () => {
    if (!session.token) return;
    setError(null);
    try {
      const principal = await session.api.auth.me();
      session.setUser({
        id: principal.id,
        email: principal.email,
        role: principal.role,
        stellarAddress: principal.stellarAddress,
        displayName: session.user?.displayName ?? null,
        emailVerified: session.user?.emailVerified ?? false,
      });
      const page = await session.api.merchants.list({ limit: 100 });
      setMerchants(page.items);
      setMerchantId((current) => current || page.items[0]?.id || "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load merchants");
    } finally {
      setLoaded(true);
    }
  }, [session.api, session.token]);

  useEffect(() => {
    void loadMerchants();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.token]);

  useEffect(() => {
    if (!session.token) return;
    let active = true;
    void session.api
      .health()
      .then((health) => {
        if (active) setNetwork(health.networkPassphrase ?? health.network ?? null);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [session.api, session.token]);

  useEffect(() => {
    let active = true;
    setEffectiveFee(null);
    setFeeRateError(null);
    if (!session.token || !merchantId) return;
    setLoadingFeeRate(true);
    void session.api.merchants
      .effectiveFee(merchantId)
      .then((rate) => {
        if (active) setEffectiveFee(rate);
      })
      .catch((cause: unknown) => {
        if (active) {
          setFeeRateError(cause instanceof Error ? cause.message : "could not load current fee rate");
        }
      })
      .finally(() => {
        if (active) setLoadingFeeRate(false);
      });
    return () => {
      active = false;
    };
  }, [merchantId, session.api, session.token]);

  if (session.configError) {
    return (
      <main className="dash-shell">
        <Card title="Backend not configured">
          <Alert tone="error">{session.configError}</Alert>
        </Card>
      </main>
    );
  }

  if (session.restoring) {
    return (
      <main className="dash-shell">
        <Card title="Restoring session">
          <div className="wp-row">
            <Spinner />
            <span className="wp-muted">Checking your saved sign-in…</span>
          </div>
        </Card>
      </main>
    );
  }

  if (!session.token) {
    return <Login session={session} />;
  }

  return (
    <>
      <nav className="wp-nav">
        <div className="wp-nav-inner">
          <Brand />
          <div className="wp-row">
            <span className="wp-muted">{session.user?.email ?? "merchant"}</span>
            {session.user && !session.user.email.endsWith("@wpay.local") ? (
              <Button variant="secondary" small onClick={() => setChangingPassword((value) => !value)}>
                Change password
              </Button>
            ) : null}
            <Button variant="secondary" small onClick={() => {
              clearPanelState();
              session.logout();
            }}>
              Sign out
            </Button>
          </div>
        </div>
      </nav>

      <main className="dash-shell">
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
          title="Merchant operations"
          description="Live payments, settlements, and developer integrations from the W-Pay API."
          actions={
            merchants.length > 1 ? (
              <Select
                value={merchantId}
                onChange={setMerchantId}
                ariaLabel="Active merchant"
                options={merchants.map((entry) => ({ value: entry.id, label: entry.name }))}
              />
            ) : undefined
          }
        />

        {error ? <Alert tone="error">{error}</Alert> : null}
        {feeRateError ? <Alert tone="error">{feeRateError}</Alert> : null}
        {checkout && !checkout.ok ? <Alert tone="error">{checkout.error}</Alert> : null}

        {!loaded ? (
          <Card title="Loading merchant account…">Contacting the W-Pay API.</Card>
        ) : merchant ? (
          <>
            <div className="wp-row" style={{ margin: "8px 0 20px" }}>
              <Badge tone={statusTone(merchant.status)}>{merchant.status}</Badge>
              <span className="wp-mono">{merchant.settlementAddress}</span>
              <Badge tone="neutral">
                {effectiveFee
                  ? `${effectiveFee.feeBps} bps ${effectiveFee.source === "fee_manager" ? "on-chain" : "fallback"} fee`
                  : loadingFeeRate
                    ? "loading fee rate"
                    : "fee rate unavailable"}
              </Badge>
              <Badge tone="neutral">
                {merchant.registryId ? `registry #${merchant.registryId}` : "not on chain"}
              </Badge>
            </div>

            <Tabs<Tab>
              label="Merchant sections"
              idPrefix="merchant"
              className="dash-tabs"
              tabClassName="dash-tab"
              tabs={MERCHANT_TABS.map((entry) => ({
                id: entry,
                label: entry[0]!.toUpperCase() + entry.slice(1),
              }))}
              value={tab}
              onChange={setTab}
            >
            {tab === "overview" ? (
              <LazyPanel>
                <OverviewPanel api={session.api} merchantId={merchant.id} />
              </LazyPanel>
            ) : null}
            {tab === "notifications" ? (
              <LazyPanel>
                <NotificationsPanel api={session.api} merchantId={merchant.id} />
              </LazyPanel>
            ) : null}
            {tab === "payments" ? (
              <LazyPanel>
                <PaymentsPanel api={session.api} merchantId={merchant.id} network={network} />
              </LazyPanel>
            ) : null}
            {tab === "invoices" ? (
              <LazyPanel>
                <InvoicesPanel
                  api={session.api}
                  merchant={merchant}
                  network={network}
                  checkout={checkout ?? undefined}
                />
              </LazyPanel>
            ) : null}
            {tab === "links" ? (
              <LazyPanel>
                <PaymentLinksPanel
                  api={session.api}
                  merchant={merchant}
                  checkout={checkout ?? undefined}
                />
              </LazyPanel>
            ) : null}
            {tab === "refunds" ? (
              <LazyPanel>
                <RefundsPanel api={session.api} merchantId={merchant.id} network={network} />
              </LazyPanel>
            ) : null}
            {tab === "settlements" ? (
              <LazyPanel>
                <SettlementsPanel api={session.api} merchantId={merchant.id} network={network} />
              </LazyPanel>
            ) : null}
            {tab === "subscriptions" ? (
              <LazyPanel>
                <SubscriptionsPanel api={session.api} merchant={merchant} network={network} />
              </LazyPanel>
            ) : null}
            {tab === "developers" ? (
              <LazyPanel>
                <DevelopersPanel api={session.api} merchantId={merchant.id} />
              </LazyPanel>
            ) : null}
            </Tabs>
          </>
        ) : (
          <Onboarding session={session} onCreated={loadMerchants} />
        )}
      </main>
    </>
  );
}
