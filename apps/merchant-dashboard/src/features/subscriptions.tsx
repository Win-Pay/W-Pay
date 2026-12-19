"use client";

import { useCallback, useEffect, useState } from "react";
import type { WPayApi } from "@wpay/sdk/api";
import type {
  MerchantRecord,
  SubscriptionPlanRecord,
  SubscriptionRecord,
  TransactionIntent,
} from "@wpay/types";
import { Alert, Badge, Button, Card, EmptyState, Field, Input, TransactionHash, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import { freighterAddress, signWithFreighter } from "@wpay/hooks/freighter";
import { usePanelState } from "@wpay/hooks/tabs";
import { TableRegion } from "../components/TableRegion";

export default function Subscriptions({
  api,
  merchant,
  network,
}: {
  api: WPayApi;
  merchant: MerchantRecord;
  network?: string | null;
}): React.ReactElement {
  const [plans, setPlans] = usePanelState<SubscriptionPlanRecord[]>(`m:${merchant.id}:subscriptions:plans`, []);
  const [subscriptions, setSubscriptions] = usePanelState<SubscriptionRecord[]>(`m:${merchant.id}:subscriptions:subscriptions`, []);
  const [token, setToken] = usePanelState(`m:${merchant.id}:subscriptions:token`, "");
  const [amount, setAmount] = usePanelState(`m:${merchant.id}:subscriptions:amount`, "");
  const [intervalSecs, setIntervalSecs] = usePanelState(`m:${merchant.id}:subscriptions:intervalSecs`, "2592000");
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null);
  const [intent, setIntent] = usePanelState<TransactionIntent | null>(`m:${merchant.id}:subscriptions:intent`, null);
  const [error, setError] = usePanelState<string | null>(`m:${merchant.id}:subscriptions:error`, null);
  const [notice, setNotice] = usePanelState<string | null>(`m:${merchant.id}:subscriptions:notice`, null);

  const reload = useCallback(async () => {
    try {
      const [planPage, subPage] = await Promise.all([
        api.subscriptions.listPlans(merchant.id),
        api.subscriptions.list({ merchantId: merchant.id, limit: 50 }),
      ]);
      setPlans(planPage.items);
      setSubscriptions(subPage.items);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load subscriptions");
    }
  }, [api, merchant.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function createPlan(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const plan = await api.subscriptions.createPlan({
        merchantId: merchant.id,
        token,
        amount,
        intervalSecs: Number(intervalSecs),
      });
      setIntent(plan.transaction);
      setNotice(
        plan.transaction
          ? "Plan saved. Sign the transaction to create it on chain; the indexer will link the on-chain plan id."
          : "Plan saved. Configure CONTRACT_SUBSCRIPTION_MANAGER_ID and a merchant registry id to create it on chain.",
      );
      setAmount("");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not create plan");
    } finally {
      setBusy(false);
    }
  }

  async function signPlan(): Promise<void> {
    if (!intent) return;
    setSigning(true);
    setError(null);
    try {
      const address = await freighterAddress();
      const signedXdr = await signWithFreighter(intent.xdr, intent.networkPassphrase, address);
      const submitted = await api.transactions.submit(signedXdr);
      if (submitted.status !== "SUCCESS") {
        throw new Error(`transaction ${submitted.status.toLowerCase()} (${submitted.hash})`);
      }
      setConfirmedHash(submitted.hash);
      setNotice("Plan created on chain.");
      setIntent(null);
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not sign plan transaction");
    } finally {
      setSigning(false);
    }
  }

  return (
    <div className="wp-stack">
      <Card title="Create subscription plan">
        <form onSubmit={createPlan} className="wp-stack">
          <div className="wp-grid">
            <Field label="Asset contract">
              <Input value={token} onChange={setToken} placeholder="C… token contract" required />
            </Field>
            <Field label="Amount per cycle (stroops)">
              <Input value={amount} onChange={setAmount} placeholder="5000000" required />
            </Field>
            <Field label="Interval (seconds)">
              <Input
                value={intervalSecs}
                onChange={setIntervalSecs}
                type="number"
                min="60"
                required
              />
            </Field>
          </div>
          {error ? <Alert tone="error">{error}</Alert> : null}
          {notice ? <Alert tone="success">{notice}</Alert> : null}
          {confirmedHash ? (
            <Alert tone="success">
              Confirmed transaction: <TransactionHash hash={confirmedHash} network={network} />
            </Alert>
          ) : null}
          <div className="wp-row">
            <Button type="submit" loading={busy}>
              Save plan
            </Button>
            {intent ? (
              <Button variant="secondary" loading={signing} onClick={() => void signPlan()}>
                Sign plan transaction
              </Button>
            ) : null}
          </div>
        </form>
      </Card>

      <Card title="Plans">
        {plans.length === 0 ? (
          <EmptyState title="No plans yet" />
        ) : (
          <TableRegion label="Subscription plans table" caption="Merchant subscription plans">
            <thead>
              <tr>
                <th scope="col">Amount</th>
                <th scope="col">Interval</th>
                <th scope="col">On-chain id</th>
                <th scope="col">Active</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((plan) => (
                <tr key={plan.id}>
                  <td>{formatAmount(plan.amount)}</td>
                  <td>{Math.round(plan.intervalSecs / 86_400)} days</td>
                  <td className="wp-mono">{plan.planIdOnChain ?? "pending indexer"}</td>
                  <td>
                    <Badge tone={plan.active ? "success" : "danger"}>
                      {plan.active ? "ACTIVE" : "INACTIVE"}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        )}
      </Card>

      <Card title="Subscriptions">
        {subscriptions.length === 0 ? (
          <EmptyState title="No subscribers yet" />
        ) : (
          <TableRegion label="Subscriptions table" caption="Merchant subscriptions">
            <thead>
              <tr>
                <th scope="col">Subscriber</th>
                <th scope="col">Prepaid</th>
                <th scope="col">Next due</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {subscriptions.map((subscription) => (
                <tr key={subscription.id}>
                  <td className="wp-mono">{subscription.subscriber.slice(0, 10)}…</td>
                  <td>{formatAmount(subscription.prepaid)}</td>
                  <td>{new Date(subscription.nextDueAt).toLocaleDateString()}</td>
                  <td>
                    <Badge tone={statusTone(subscription.status)}>{subscription.status}</Badge>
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

