"use client";

import dynamic from "next/dynamic";
import QrBoundary from "../components/QrBoundary";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PublicInvoiceRecord, PublicPaymentLinkRecord } from "@wpay/types";
import { Alert, Badge, Brand, Button, Card, Field, Input, statusTone } from "@wpay/ui";
import { formatAmount } from "@wpay/hooks/format";
import type { FreighterLike } from "@wpay/hooks/freighter";
import { useSession } from "@wpay/hooks/session";
import AssetSummary from "../components/AssetSummary";
import { transactionExplorerUrl } from "@wpay/shared";
import { assetLabel, formatDate, shortAddress } from "../lib/checkout";
import {
  clearPendingCheckout,
  readPendingCheckout,
  savePendingCheckout,
} from "../lib/checkout-recovery";
import { safeHttpUrl } from "../lib/safe-url";

const CheckoutQr = dynamic(() => import("../components/CheckoutQr"), {
  ssr: false,
  loading: () => (
    <div className="checkout-qr">
      <p className="wp-muted" role="status">
        Loading QR code…
      </p>
    </div>
  ),
});

/** Stored values predate the scheme check, so unsafe ones stay plain text. */
function MerchantWebsite({ url }: { url: string }): React.ReactElement {
  const href = safeHttpUrl(url);
  if (!href) return <span className="wp-muted">{url}</span>;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {url}
    </a>
  );
}

type Phase = "idle" | "signing" | "submitting" | "confirming" | "confirmed";

export default function CheckoutPage(): React.ReactElement {
  const session = useSession();
  const { api } = session;
  const [number, setNumber] = useState("");
  const [invoice, setInvoice] = useState<PublicInvoiceRecord | null>(null);
  const [link, setLink] = useState<PublicPaymentLinkRecord | null>(null);
  const [wallet, setWallet] = useState<string | null>(null);
  const walletProvider = useRef<FreighterLike | null>(null);
  const [networkPassphrase, setNetworkPassphrase] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [ledger, setLedger] = useState<number | null>(null);

  const expired = useMemo(
    () =>
      Boolean(invoice && invoice.status === "OPEN" && new Date(invoice.dueAt).getTime() < Date.now()),
    [invoice],
  );
  const paid = invoice?.status === "PAID";
  const awaitingConfirm = Boolean(txHash) && phase === "confirming";
  const explorer = txHash
    ? transactionExplorerUrl(txHash, networkPassphrase ?? invoice?.asset?.network ?? null)
    : null;

  // Poll open invoices so a payer sees on-chain settlement without refreshing.
  useEffect(() => {
    if (!invoice || invoice.status !== "OPEN" || expired || busy) return;
    if (phase === "signing" || phase === "submitting" || phase === "confirming") return;
    let active = true;
    const timer = window.setInterval(() => {
      void api.invoices
        .public(invoice.number)
        .then((latest) => {
          if (!active || latest.status === "OPEN") return;
          setInvoice(latest);
          if (latest.txHash) setTxHash(latest.txHash);
          if (latest.status === "PAID") {
            setPhase("confirmed");
            clearPendingCheckout(latest.number);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [api, busy, expired, invoice, phase]);

  // A restored or ambiguous transaction stays recoverable: retry confirmation
  // with the same hash instead of asking for another wallet signature.
  useEffect(() => {
    if (!invoice || invoice.status !== "OPEN" || !txHash || phase !== "confirming" || busy) {
      return;
    }
    const timer = window.setTimeout(() => {
      void confirmExisting(txHash);
    }, 4000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice, txHash, phase, busy]);

  async function lookupNumber(value: string): Promise<void> {
    setError(null);
    setTxHash(null);
    setLedger(null);
    setPhase("idle");
    setInvoice(null);
    setBusy(true);
    try {
      const found = await api.invoices.public(value.trim().toUpperCase());
      setInvoice(found);
      if (found.status === "PAID" || found.paidAt) {
        clearPendingCheckout(found.number);
        if (found.txHash) setTxHash(found.txHash);
        setPhase("confirmed");
        return;
      }
      if (found.txHash) setTxHash(found.txHash);
      const pending = found.status === "OPEN" ? readPendingCheckout(found.number) : null;
      if (pending) {
        setTxHash(pending.txHash);
        setPhase("confirming");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "invoice lookup failed");
    } finally {
      setBusy(false);
    }
  }

  async function lookup(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!number.trim()) {
      setError("Enter an invoice number.");
      return;
    }
    await lookupNumber(number);
  }

  // The extension and merchant apps link here with ?invoice=NUMBER, and
  // payment links use ?link=SLUG. A link is only redeemed when the payer
  // explicitly continues, so prefetching never burns a limited redemption.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preset = params.get("invoice");
    if (preset) {
      setNumber(preset);
      void lookupNumber(preset);
      return;
    }
    const slug = params.get("link");
    if (!slug) return;
    setBusy(true);
    api.paymentLinks
      .public(slug)
      .then((found) => {
        setLink(found);
        setError(found.redeemable ? null : "This payment link is no longer accepting payments.");
      })
      .catch((cause: unknown) =>
        setError(cause instanceof Error ? cause.message : "payment link lookup failed"),
      )
      .finally(() => setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function redeemLink(): Promise<void> {
    if (!link) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.paymentLinks.redeem(link.slug);
      setInvoice(created);
      setNumber(created.number);
      setLink(null);
      window.history.replaceState(null, "", `?invoice=${encodeURIComponent(created.number)}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "could not start checkout");
    } finally {
      setBusy(false);
    }
  }

  async function connect(): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      const { connectFreighter } = await import("@wpay/hooks/freighter");
      const connected = await connectFreighter();
      walletProvider.current = connected.wallet;
      setWallet(connected.address);
    } catch (cause) {
      walletProvider.current = null;
      setError(cause instanceof Error ? cause.message : "could not connect wallet");
    } finally {
      setBusy(false);
    }
  }

  function disconnect(): void {
    walletProvider.current = null;
    setWallet(null);
    setPhase("idle");
    setError(null);
  }

  async function confirmExisting(hash: string): Promise<void> {
    if (!invoice) return;
    setBusy(true);
    setError(null);
    setPhase("confirming");
    try {
      const confirmed = await api.invoices.confirmPayment(invoice.number, hash);
      setInvoice({
        ...invoice,
        ...confirmed,
        memo: invoice.memo,
        reference: confirmed.memo ?? invoice.reference,
      });
      if (confirmed.txHash) setTxHash(confirmed.txHash);
      clearPendingCheckout(invoice.number);
      setPhase("confirmed");
    } catch (cause) {
      // The transaction is already on chain; never ask for a second signature.
      setPhase("confirming");
      setError(cause instanceof Error ? cause.message : "confirmation failed");
    } finally {
      setBusy(false);
    }
  }

  async function pay(): Promise<void> {
    if (!invoice) return;
    if (expired) {
      setError("This invoice has passed its due date. Ask the merchant for a new invoice.");
      return;
    }
    if (txHash && phase === "confirming") {
      await confirmExisting(txHash);
      return;
    }
    setBusy(true);
    setError(null);
    setTxHash(null);
    setLedger(null);
    let signedHash: string | null = null;
    try {
      const [{ assertFreighterNetwork, connectFreighter }, { transactionHashFromXdr }] = await Promise.all([
        import("@wpay/hooks/freighter"),
        import("@wpay/sdk/soroban"),
      ]);
      let walletApi = walletProvider.current;
      let payer = wallet;
      if (!walletApi || !payer) {
        const connected = await connectFreighter();
        walletProvider.current = connected.wallet;
        walletApi = connected.wallet;
        payer = connected.address;
        setWallet(payer);
      }

      setPhase("signing");
      const intent = await api.invoices.payIntent(invoice.number, payer);
      setNetworkPassphrase(intent.networkPassphrase);
      await assertFreighterNetwork(intent.networkPassphrase, walletApi);
      const signed = await walletApi.signTransaction(intent.xdr, {
        networkPassphrase: intent.networkPassphrase,
        address: payer,
      });

      // Derive the hash before submitting: if the submit response is lost but
      // the transaction landed, confirmation can still target the real tx.
      signedHash = transactionHashFromXdr(signed.signedTxXdr, intent.networkPassphrase);
      setTxHash(signedHash);
      savePendingCheckout(invoice.number, signedHash);

      setPhase("submitting");
      let submitted: { hash: string; status: string; ledger?: number | null };
      try {
        submitted = await api.transactions.submit(signed.signedTxXdr);
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : "submit failed";
        throw new Error(
          `submission status is unknown (${reason}); the signed transaction will be checked on chain`,
        );
      }
      setTxHash(submitted.hash);
      savePendingCheckout(invoice.number, submitted.hash);
      setLedger(submitted.ledger ?? null);
      if (submitted.status === "FAILED") {
        // The ledger rejected it, so a fresh intent is safe.
        signedHash = null;
        clearPendingCheckout(invoice.number);
        setTxHash(null);
        setPhase("idle");
        throw new Error(`transaction failed on chain (${submitted.hash})`);
      }
      if (submitted.status !== "SUCCESS") {
        throw new Error(
          `transaction is ${submitted.status.toLowerCase()} (${submitted.hash}); retry confirmation`,
        );
      }

      setPhase("confirming");
      const confirmed = await api.invoices.confirmPayment(invoice.number, submitted.hash);
      setInvoice({
        ...invoice,
        ...confirmed,
        memo: invoice.memo,
        reference: confirmed.memo ?? invoice.reference,
      });
      if (confirmed.txHash) setTxHash(confirmed.txHash);
      clearPendingCheckout(invoice.number);
      setPhase("confirmed");
    } catch (cause) {
      setPhase(signedHash ? "confirming" : "idle");
      setError(cause instanceof Error ? cause.message : "payment failed");
    } finally {
      setBusy(false);
    }
  }

  if (session.configError) {
    return (
      <main className="wp-container checkout-shell">
        <div className="checkout-brand">
          <Brand />
        </div>
        <Card title="Checkout unavailable">
          <Alert tone="error">{session.configError}</Alert>
          <p className="wp-muted">
            This deployment is missing NEXT_PUBLIC_API_URL. An operator must point it at the
            public W-Pay API before invoices can be paid.
          </p>
        </Card>
      </main>
    );
  }

  const steps = [
    { key: "invoice", label: "Invoice", done: Boolean(invoice) },
    { key: "wallet", label: "Wallet", done: Boolean(wallet) },
    {
      key: "sign",
      label: "Sign & submit",
      done: phase === "confirming" || phase === "confirmed",
    },
    { key: "confirmed", label: "Confirmed", done: paid || phase === "confirmed" },
  ];

  return (
    <main className="wp-container checkout-shell">
      <div className="checkout-brand">
        <Brand />
        <div className="wp-row">
          <Badge tone="neutral">Stellar · Soroban</Badge>
          <Link href="/landing" className="checkout-link">
            About W-Pay
          </Link>
        </div>
      </div>

      <ol className="checkout-steps" aria-label="Payment progress">
        {steps.map((step) => (
          <li key={step.key} data-done={step.done} aria-current={step.done ? "step" : undefined}>
            <span aria-hidden>{step.done ? "✓" : "•"}</span> {step.label}
          </li>
        ))}
      </ol>

      <Card>
        <form onSubmit={lookup} className="wp-stack">
          <Field label="Invoice number" hint="Example: INV-202611-A1B2C3D4E5F60718">
            <Input value={number} onChange={setNumber} placeholder="INV-…" required />
          </Field>
          <Button type="submit" loading={busy && !invoice}>
            Find invoice
          </Button>
        </form>
      </Card>

      {link && !invoice ? (
        <div className="checkout-gap">
          <Card>
            <div className="checkout-merchant">
              <div className="checkout-avatar" aria-hidden>
                {(link.merchantName ?? "W").slice(0, 1).toUpperCase()}
              </div>
              <div>
                <div className="wp-label">Paying</div>
                <strong>{link.merchantName}</strong>
                {link.merchantWebsite ? (
                  <div>
                    <MerchantWebsite url={link.merchantWebsite} />
                  </div>
                ) : null}
                {link.description ? <p className="wp-muted">{link.description}</p> : null}
              </div>
              <Badge tone={link.redeemable ? "neutral" : "danger"}>
                {link.redeemable ? "Payment link" : "Unavailable"}
              </Badge>
            </div>

            <div className="checkout-amount-row">
              <div>
                <div className="wp-label">Amount due</div>
                <div className="checkout-amount">{formatAmount(link.amount)}</div>
                <div className="wp-muted">
                  <AssetSummary asset={link.asset} />
                </div>
              </div>
              <div className="checkout-meta">
                {link.expiresAt ? (
                  <div>
                    <span className="wp-label">Expires</span>
                    <span>{formatDate(link.expiresAt)}</span>
                  </div>
                ) : null}
                {link.maxUses !== null ? (
                  <div>
                    <span className="wp-label">Remaining</span>
                    <span>{Math.max(link.maxUses - link.uses, 0)} / {link.maxUses}</span>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="checkout-actions">
              <Button onClick={redeemLink} loading={busy} disabled={!link.redeemable || busy}>
                Continue to payment
              </Button>
            </div>
            <p className="wp-muted">
              Continuing creates an invoice for this payment, valid for 24 hours.
            </p>
          </Card>
        </div>
      ) : null}

      {error ? (
        <div className="checkout-gap">
          <Alert tone="error">{error}</Alert>
          {invoice && invoice.status === "OPEN" && !expired ? (
            <div className="checkout-actions">
              <Button
                variant="secondary"
                onClick={() =>
                  txHash && phase === "confirming" ? void confirmExisting(txHash) : void pay()
                }
                loading={busy}
              >
                {txHash && phase === "confirming" ? "Retry confirmation" : "Retry payment"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {invoice ? (
        <div className="checkout-gap">
          <Card>
            <div className="checkout-merchant">
              <div className="checkout-avatar" aria-hidden>
                {(invoice.merchantName ?? "W").slice(0, 1).toUpperCase()}
              </div>
              <div>
                <div className="wp-label">Paying</div>
                <strong>{invoice.merchantName ?? "W-Pay merchant"}</strong>
                {invoice.merchantWebsite ? (
                  <div>
                    <MerchantWebsite url={invoice.merchantWebsite} />
                  </div>
                ) : null}
                {invoice.merchantDescription ? (
                  <p className="wp-muted">{invoice.merchantDescription}</p>
                ) : null}
              </div>
              <Badge tone={statusTone(invoice.status)}>{invoice.status}</Badge>
            </div>

            <div className="checkout-amount-row">
              <div>
                <div className="wp-label">Amount due</div>
                <div className="checkout-amount">{formatAmount(invoice.amount)}</div>
                <div className="wp-muted">
                  {invoice.asset ? (
                    <AssetSummary asset={invoice.asset} />
                  ) : (
                    assetLabel(invoice.token)
                  )}{" "}
                  · {invoice.number}
                </div>
              </div>
              <div className="checkout-meta">
                <div>
                  <span className="wp-label">Due</span>
                  <span>{formatDate(invoice.dueAt)}</span>
                </div>
                {invoice.memo ? (
                  <div>
                    <span className="wp-label">Memo</span>
                    <span className="wp-mono">{invoice.memo}</span>
                  </div>
                ) : null}
                {invoice.reference && invoice.reference !== invoice.memo ? (
                  <div>
                    <span className="wp-label">Reference</span>
                    <span className="wp-mono">{invoice.reference}</span>
                  </div>
                ) : null}
              </div>
            </div>

            {invoice.status === "OPEN" && !expired ? (
              <QrBoundary>
                <CheckoutQr number={invoice.number} />
              </QrBoundary>
            ) : null}

            {invoice.fee && invoice.net ? (
              <dl className="checkout-breakdown">
                <div>
                  <dt>Invoice amount</dt>
                  <dd>{formatAmount(invoice.amount)}</dd>
                </div>
                <div>
                  <dt>
                    Platform fee ({(invoice.feeBps / 100).toFixed(2)}%)
                    <span className="wp-muted"> included, deducted from merchant proceeds</span>
                  </dt>
                  <dd>{formatAmount(invoice.fee)}</dd>
                </div>
                <div>
                  <dt>Merchant receives</dt>
                  <dd>{formatAmount(invoice.net)}</dd>
                </div>
              </dl>
            ) : null}

            {expired ? (
              <div className="checkout-gap-sm">
                <Alert tone="error">
                  This invoice expired on {formatDate(invoice.dueAt)}. Ask the merchant for a new
                  invoice.
                </Alert>
              </div>
            ) : null}

            {!paid && invoice.status !== "OPEN" && !expired ? (
              <div className="checkout-gap-sm">
                <Alert tone="info">This invoice is {invoice.status.toLowerCase()} and cannot be paid.</Alert>
              </div>
            ) : null}

            <div className="checkout-actions">
              {wallet ? (
                <div className="checkout-wallet">
                  <span className="wp-mono" title={wallet}>
                    Wallet {shortAddress(wallet)}
                  </span>
                  <Button variant="secondary" small onClick={disconnect}>
                    Disconnect
                  </Button>
                </div>
              ) : (
                <Button variant="secondary" onClick={connect}>
                  Connect wallet
                </Button>
              )}
              <Button
                onClick={pay}
                loading={busy && Boolean(invoice) && phase !== "idle"}
                disabled={
                  !wallet || invoice.status !== "OPEN" || expired || busy || awaitingConfirm
                }
              >
                Pay invoice
              </Button>
            </div>

            {awaitingConfirm || (busy && phase !== "idle" && phase !== "confirmed") ? (
              <div className="checkout-gap-sm">
                <p className="wp-muted" role="status">
                  {phase === "signing"
                    ? "Waiting for your wallet to sign the transaction…"
                    : phase === "submitting"
                      ? "Submitting the signed transaction to Stellar…"
                      : "Confirming payment on chain."}
                </p>
                {awaitingConfirm && txHash ? (
                  <p className="checkout-pending-hash">
                    <span className="wp-mono" title={txHash}>
                      {txHash}
                    </span>
                  </p>
                ) : null}
              </div>
            ) : null}
          </Card>
        </div>
      ) : null}

      {paid || phase === "confirmed" ? (
        <div className="checkout-gap">
          <Alert tone="success">
            {txHash
              ? `Payment confirmed on chain: ${txHash}`
              : "This invoice has already been paid."}
          </Alert>
          <Card title="Payment receipt">
            <dl className="checkout-breakdown">
              <div>
                <dt>Merchant</dt>
                <dd>{invoice?.merchantName ?? "W-Pay merchant"}</dd>
              </div>
              <div>
                <dt>Amount paid</dt>
                <dd>{invoice ? formatAmount(invoice.amount) : "—"}</dd>
              </div>
              {invoice?.fee && invoice.net ? (
                <>
                  <div>
                    <dt>Platform fee</dt>
                    <dd>{formatAmount(invoice.fee)}</dd>
                  </div>
                  <div>
                    <dt>Merchant receives</dt>
                    <dd>{formatAmount(invoice.net)}</dd>
                  </div>
                </>
              ) : null}
              <div>
                <dt>Paid</dt>
                <dd>{formatDate(invoice?.paidAt ?? null)}</dd>
              </div>
              {txHash ? (
                <div>
                  <dt>Transaction</dt>
                  <dd className="wp-mono" title={txHash}>
                    {txHash}
                    {ledger ? <span className="wp-muted"> · ledger {ledger}</span> : null}
                  </dd>
                </div>
              ) : null}
            </dl>
            {explorer ? (
              <a
                className="checkout-explorer"
                href={explorer}
                target="_blank"
                rel="noreferrer noopener"
              >
                View transaction on Stellar Expert ↗
              </a>
            ) : null}
          </Card>
        </div>
      ) : null}

      <p className="checkout-footer">
        Payments settle on the Stellar network. Contract addresses are configured by the operator;
        this app never claims a payment succeeded without a network response.{" "}
        <Link href="/landing">Learn more about W-Pay</Link>.
      </p>
    </main>
  );
}
