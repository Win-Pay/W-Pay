/**
 * Exercises the indexer projections against a real PostgreSQL database.
 * Skipped when DATABASE_URL is absent, matching the API integration suite.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair, StrKey, nativeToScVal } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient } from "@wpay/database";
import { Indexer, applyProjection } from "./indexer";
import type { Projection } from "./decode";

const hasDatabase = Boolean(process.env.DATABASE_URL);
const prisma = new PrismaClient();

const run = `idx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const baseRegistry = BigInt(Date.now()) * 1000n;

const created = {
  merchants: [] as string[],
  payments: [] as string[],
  invoices: [] as string[],
  refunds: [] as string[],
  escrows: [] as string[],
  plans: [] as string[],
  subscriptions: [] as string[],
  windows: [] as string[],
  failures: [] as string[],
  checkpoints: [] as string[],
};

function address(): string {
  return Keypair.random().publicKey();
}

async function merchant(registryId: bigint | null = null, label = "m") {
  const owner = address();
  const row = await prisma.merchant.create({
    data: {
      ownerAddress: owner,
      settlementAddress: owner,
      name: `${run}-${label}`,
      registryId,
      status: registryId ? "ACTIVE" : "PENDING",
    },
  });
  created.merchants.push(row.id);
  return row;
}

async function apply(projection: Projection): Promise<boolean> {
  return prisma.$transaction((tx) => applyProjection(tx, projection));
}

describe.skipIf(!hasDatabase)("indexer projections", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({ where: { id: { in: created.refunds } } });
    await prisma.payment.deleteMany({ where: { id: { in: created.payments } } });
    await prisma.invoice.deleteMany({ where: { id: { in: created.invoices } } });
    await prisma.escrow.deleteMany({ where: { id: { in: created.escrows } } });
    await prisma.subscription.deleteMany({ where: { id: { in: created.subscriptions } } });
    await prisma.subscriptionPlan.deleteMany({ where: { id: { in: created.plans } } });
    await prisma.settlementWindow.deleteMany({ where: { id: { in: created.windows } } });
    await prisma.indexerFailure.deleteMany({
      where: {
        OR: [{ id: { in: created.failures } }, { contractId: { in: created.checkpoints } }],
      },
    });
    await prisma.indexedEvent.deleteMany({
      where: { contractId: { in: created.checkpoints } },
    });
    await prisma.indexedEventArchive.deleteMany({
      where: { contractId: { in: created.checkpoints } },
    });
    await prisma.indexerCheckpoint.deleteMany({
      where: { contractId: { in: created.checkpoints } },
    });
    await prisma.merchant.deleteMany({ where: { id: { in: created.merchants } } });
    await prisma.$disconnect();
  });

  it("settles a pending payment and links its invoice by memo", async () => {
    const m = await merchant(baseRegistry + 1n, "payment");
    const payer = address();
    const invoice = await prisma.invoice.create({
      data: {
        number: `${run}-inv-1`,
        merchantId: m.id,
        token: "native",
        amount: 5000n,
        memo: `${run}-inv-1`,
        dueAt: new Date(Date.now() + 86_400_000),
      },
    });
    created.invoices.push(invoice.id);
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 5000n,
        fee: 125n,
        net: 4875n,
        memo: invoice.number,
      },
    });
    created.payments.push(payment.id);

    const projection: Projection = {
      type: "payment.settled",
      contractPaymentId: `${baseRegistry + 1n}1`,
      contractMerchantId: (baseRegistry + 1n).toString(),
      payer,
      token: "native",
      amount: "5000",
      fee: "125",
      txHash: "a".repeat(64),
      ledger: 500,
    };
    expect(await apply(projection)).toBe(true);

    const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(settled.status).toBe("SETTLED");
    expect(settled.contractPaymentId?.toString()).toBe(projection.contractPaymentId);
    expect(settled.txHash).toBe(projection.txHash);

    const paid = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.paymentId).toBe(payment.id);
    expect(paid.contractPaymentId?.toString()).toBe(projection.contractPaymentId);

    // Replaying the same event is an idempotent no-op, not a permanent failure.
    // The projection reports success so the dead-letter queue stays empty.
    expect(await apply(projection)).toBe(true);
  });

  it("uses the settled FeeManager amount and reports drift from the captured quote", async () => {
    const m = await merchant(baseRegistry + 41n, "fee-drift");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 5000n,
        fee: 125n,
        net: 4875n,
        quotedFee: 125n,
      },
    });
    created.payments.push(payment.id);

    expect(
      await apply({
        type: "payment.settled",
        contractPaymentId: `${baseRegistry + 41n}1`,
        contractMerchantId: (baseRegistry + 41n).toString(),
        payer,
        token: "native",
        amount: "5000",
        fee: "100",
        txHash: "e".repeat(64),
        ledger: 541,
      }),
    ).toBe(true);

    const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(settled).toMatchObject({ fee: 100n, net: 4900n, feeDrift: true, quotedFee: 125n });

    const report = await new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: {},
      startLedger: 1,
      batchSize: 1,
    }).consistency();
    expect(report.feeDriftPayments.count).toBeGreaterThanOrEqual(1);
    expect(report.feeDriftPayments.items).toContainEqual(
      expect.objectContaining({
        id: payment.id,
        quotedFee: "125",
        settledFee: "100",
        settledNet: "4900",
      }),
    );
  });

  it("does not let a payment memo settle another merchant's invoice", async () => {
    const victim = await merchant(baseRegistry + 21n, "victim");
    const attacker = await merchant(baseRegistry + 31n, "attacker");
    const payer = address();
    const invoice = await prisma.invoice.create({
      data: {
        number: `${run}-victim-invoice`,
        merchantId: victim.id,
        token: "native",
        amount: 50_000n,
        dueAt: new Date(Date.now() + 86_400_000),
      },
    });
    created.invoices.push(invoice.id);
    const payment = await prisma.payment.create({
      data: {
        merchantId: attacker.id,
        payerAddress: payer,
        token: "native",
        amount: 1n,
        fee: 0n,
        net: 1n,
        memo: invoice.number,
      },
    });
    created.payments.push(payment.id);

    expect(
      await apply({
        type: "payment.settled",
        contractPaymentId: `${baseRegistry + 31n}1`,
        contractMerchantId: (baseRegistry + 31n).toString(),
        payer,
        token: "native",
        amount: "1",
        fee: "0",
        txHash: "b".repeat(64),
        ledger: 501,
      }),
    ).toBe(true);

    const untouched = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(untouched.status).toBe("OPEN");
    expect(untouched.paymentId).toBeNull();
  });

  it("refuses to settle when the on-chain amount does not match", async () => {
    const m = await merchant(baseRegistry + 2n, "mismatch");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 6000n,
        fee: 150n,
        net: 5850n,
      },
    });
    created.payments.push(payment.id);

    expect(
      await apply({
        type: "payment.settled",
        contractPaymentId: `${baseRegistry + 2n}1`,
        contractMerchantId: (baseRegistry + 2n).toString(),
        payer,
        token: "native",
        amount: "7000",
        fee: "175",
        txHash: "b".repeat(64),
        ledger: 501,
      }),
    ).toBe(false);
    const unchanged = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(unchanged.status).toBe("PENDING");
    expect(unchanged.txHash).toBeNull();
  });

  it("rejects settling when the event token differs from the local payment token", async () => {
    const m = await merchant(baseRegistry + 20n, "token-mismatch");
    const payer = address();
    const otherToken = StrKey.encodeContract(randomBytes(32));
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 3000n,
        fee: 75n,
        net: 2925n,
      },
    });
    created.payments.push(payment.id);

    let rejection: string | null = null;
    const applied = await prisma.$transaction((tx) =>
      applyProjection(
        tx,
        {
          type: "payment.settled",
          contractPaymentId: `${baseRegistry + 20n}1`,
          contractMerchantId: (baseRegistry + 20n).toString(),
          payer,
          token: otherToken,
          amount: "3000",
          fee: "75",
          txHash: randomBytes(32).toString("hex"),
          ledger: 510,
        },
        undefined,
        (reason) => {
          rejection = reason;
        },
      ),
    );
    expect(applied).toBe(false);
    expect(rejection).toContain("token mismatch");
    const unchanged = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(unchanged.status).toBe("PENDING");
    expect(unchanged.txHash).toBeNull();
    expect(unchanged.contractPaymentId).toBeNull();
  });

  it("selects the matching token when same-amount pending payments exist in two tokens", async () => {
    const m = await merchant(baseRegistry + 23n, "multi-token");
    const payer = address();
    const otherToken = StrKey.encodeContract(randomBytes(32));
    const nativePayment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 4000n,
        fee: 100n,
        net: 3900n,
      },
    });
    const assetPayment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: otherToken,
        amount: 4000n,
        fee: 100n,
        net: 3900n,
      },
    });
    created.payments.push(nativePayment.id, assetPayment.id);

    const projection: Projection = {
      type: "payment.settled",
      contractPaymentId: `${baseRegistry + 23n}1`,
      contractMerchantId: (baseRegistry + 23n).toString(),
      payer,
      token: otherToken,
      amount: "4000",
      fee: "100",
      txHash: randomBytes(32).toString("hex"),
      ledger: 511,
    };
    expect(await apply(projection)).toBe(true);

    const settled = await prisma.payment.findUniqueOrThrow({ where: { id: assetPayment.id } });
    const untouched = await prisma.payment.findUniqueOrThrow({ where: { id: nativePayment.id } });
    expect(settled.status).toBe("SETTLED");
    expect(settled.contractPaymentId?.toString()).toBe(projection.contractPaymentId);
    expect(untouched.status).toBe("PENDING");
    expect(untouched.txHash).toBeNull();

    // Replay of the same event is still an idempotent no-op.
    expect(await apply(projection)).toBe(true);
  });

  it("rejects legacy payment events that omit the token", async () => {
    const m = await merchant(baseRegistry + 22n, "legacy-event");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 1500n,
        fee: 37n,
        net: 1463n,
      },
    });
    created.payments.push(payment.id);

    let rejection: string | null = null;
    const applied = await prisma.$transaction((tx) =>
      applyProjection(
        tx,
        {
          type: "payment.settled",
          contractPaymentId: `${baseRegistry + 22n}1`,
          contractMerchantId: (baseRegistry + 22n).toString(),
          payer,
          amount: "1500",
          fee: "37",
          txHash: randomBytes(32).toString("hex"),
          ledger: 512,
        },
        undefined,
        (reason) => {
          rejection = reason;
        },
      ),
    );
    expect(applied).toBe(false);
    expect(rejection).toContain("missing token");
    const unchanged = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(unchanged.status).toBe("PENDING");
    expect(unchanged.contractPaymentId).toBeNull();
  });

  it("rolls back the whole projection when the transaction fails", async () => {
    const m = await merchant(baseRegistry + 3n, "rollback");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 1000n,
        fee: 25n,
        net: 975n,
      },
    });
    created.payments.push(payment.id);

    await expect(
      prisma.$transaction(async (tx) => {
        await applyProjection(tx, {
          type: "payment.settled",
          contractPaymentId: `${baseRegistry + 3n}1`,
          contractMerchantId: (baseRegistry + 3n).toString(),
          payer,
          token: "native",
          amount: "1000",
          fee: "25",
          txHash: "c".repeat(64),
          ledger: 502,
        });
        throw new Error("simulated crash");
      }),
    ).rejects.toThrow("simulated crash");

    const unchanged = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(unchanged.status).toBe("PENDING");
    expect(unchanged.contractPaymentId).toBeNull();
  });

  it("links refund requests and applies approvals and router refunds", async () => {
    const m = await merchant(baseRegistry + 4n, "refund");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 500n,
        fee: 12n,
        net: 488n,
        status: "SETTLED",
        contractPaymentId: baseRegistry + 40n,
        txHash: "d".repeat(64),
        settledAt: new Date(),
      },
    });
    created.payments.push(payment.id);
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment.id,
        merchantId: m.id,
        payerAddress: payer,
        amount: 488n,
        reason: "test",
      },
    });
    created.refunds.push(refund.id);

    expect(
      await apply({
        type: "refund.requested",
        contractRefundId: `${baseRegistry + 41n}`,
        contractPaymentId: payment.contractPaymentId!.toString(),
        amount: "488",
        txHash: "e".repeat(64),
        ledger: 510,
      }),
    ).toBe(true);
    expect(
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).contractRefundId?.toString(),
    ).toBe(`${baseRegistry + 41n}`);

    expect(
      await apply({
        type: "refund.approved",
        contractRefundId: `${baseRegistry + 41n}`,
        settlement: payer,
        amount: "488",
        txHash: "f".repeat(64),
        ledger: 511,
      }),
    ).toBe(true);
    const approved = await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(approved.status).toBe("EXECUTED");
    expect(approved.txHash).toBe("f".repeat(64));

    expect(
      await apply({
        type: "payment.refunded",
        contractPaymentId: payment.contractPaymentId!.toString(),
        refunded: "488",
        txHash: "f".repeat(64),
        ledger: 511,
      }),
    ).toBe(true);
    const refunded = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(refunded.refunded).toBe(488n);
    expect(refunded.status).toBe("REFUNDED");
  });

  it("links escrow creation and applies state transitions", async () => {
    const m = await merchant(baseRegistry + 5n, "escrow");
    const payer = address();
    const payee = address();
    const escrow = await prisma.escrow.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        payeeAddress: payee,
        arbiterAddress: address(),
        token: "native",
        amount: 2500n,
        releaseAt: new Date(Date.now() + 86_400_000),
      },
    });
    created.escrows.push(escrow.id);

    expect(
      await apply({
        type: "escrow.created",
        contractEscrowId: `${baseRegistry + 51n}`,
        payer,
        payee,
        amount: "2500",
        releaseAt: Math.floor(Date.now() / 1000) + 86_400,
        txHash: "1".repeat(64),
        ledger: 520,
      }),
    ).toBe(true);
    const funded = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } });
    expect(funded.status).toBe("FUNDED");
    expect(funded.contractEscrowId?.toString()).toBe(`${baseRegistry + 51n}`);

    expect(
      await apply({
        type: "escrow.status",
        contractEscrowId: `${baseRegistry + 51n}`,
        status: "RELEASED",
        txHash: "2".repeat(64),
        ledger: 521,
      }),
    ).toBe(true);
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })).status).toBe(
      "RELEASED",
    );
  });

  it("links invoices and their paid events", async () => {
    const m = await merchant(baseRegistry + 6n, "invoice");
    const invoice = await prisma.invoice.create({
      data: {
        number: `${run}-inv-6`,
        merchantId: m.id,
        token: "native",
        amount: 8000n,
        dueAt: new Date(Date.now() + 86_400_000),
      },
    });
    created.invoices.push(invoice.id);

    expect(
      await apply({
        type: "invoice.created",
        contractInvoiceId: `${baseRegistry + 61n}`,
        owner: m.ownerAddress,
        contractMerchantId: (baseRegistry + 6n).toString(),
        amount: "8000",
        txHash: "3".repeat(64),
        ledger: 530,
      }),
    ).toBe(true);
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).contractInvoiceId?.toString(),
    ).toBe(`${baseRegistry + 61n}`);

    expect(
      await apply({
        type: "invoice.paid",
        contractInvoiceId: `${baseRegistry + 61n}`,
        payer: address(),
        txHash: "4".repeat(64),
        ledger: 531,
      }),
    ).toBe(true);
    const paid = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.paidAt).not.toBeNull();
  });

  it("synchronizes subscription lifecycle events", async () => {
    const m = await merchant(baseRegistry + 7n, "subscription");
    const plan = await prisma.subscriptionPlan.create({
      data: { merchantId: m.id, token: "native", amount: 1000n, intervalSecs: 86_400 },
    });
    created.plans.push(plan.id);

    expect(
      await apply({
        type: "plan.created",
        planIdOnChain: `${baseRegistry + 71n}`,
        contractMerchantId: (baseRegistry + 7n).toString(),
        amount: "1000",
        txHash: "5".repeat(64),
        ledger: 540,
      }),
    ).toBe(true);
    expect(
      (await prisma.subscriptionPlan.findUniqueOrThrow({ where: { id: plan.id } })).planIdOnChain?.toString(),
    ).toBe(`${baseRegistry + 71n}`);

    const subscriber = address();
    const subscription = await prisma.subscription.create({
      data: { planId: plan.id, subscriber, prepaid: 2000n, nextDueAt: new Date() },
    });
    created.subscriptions.push(subscription.id);

    expect(
      await apply({
        type: "subscription.created",
        contractSubId: `${baseRegistry + 72n}`,
        planIdOnChain: `${baseRegistry + 71n}`,
        subscriber,
        cycles: "2",
        txHash: "6".repeat(64),
        ledger: 541,
      }),
    ).toBe(true);

    expect(
      await apply({
        type: "subscription.charged",
        contractSubId: `${baseRegistry + 72n}`,
        cyclesCharged: "2",
        amount: "2000",
        txHash: "7".repeat(64),
        ledger: 542,
      }),
    ).toBe(true);
    const charged = await prisma.subscription.findUniqueOrThrow({
      where: { id: subscription.id },
    });
    expect(charged.cyclesCharged).toBe(2);
    expect(charged.prepaid).toBe(0n);

    expect(
      await apply({
        type: "subscription.lapsed",
        contractSubId: `${baseRegistry + 72n}`,
        prepaid: "0",
        txHash: "9".repeat(64),
        ledger: 543,
      }),
    ).toBe(true);
    expect(
      (await prisma.subscription.findUniqueOrThrow({ where: { id: subscription.id } })).status,
    ).toBe("LAPSED");

    expect(
      await apply({
        type: "subscription.topped_up",
        contractSubId: `${baseRegistry + 72n}`,
        subscriber,
        cycles: "1",
        prepaid: "1000",
        txHash: "a".repeat(64),
        ledger: 544,
      }),
    ).toBe(true);
    const toppedUp = await prisma.subscription.findUniqueOrThrow({
      where: { id: subscription.id },
    });
    expect(toppedUp.status).toBe("ACTIVE");
    expect(toppedUp.prepaid).toBe(1000n);

    expect(
      await apply({
        type: "subscription.cancelled",
        contractSubId: `${baseRegistry + 72n}`,
        subscriber,
        txHash: "8".repeat(64),
        ledger: 545,
      }),
    ).toBe(true);
    expect(
      (await prisma.subscription.findUniqueOrThrow({ where: { id: subscription.id } })).status,
    ).toBe("CANCELLED");
  });

  it("synchronizes settlement window open, close and execute", async () => {
    const m = await merchant(baseRegistry + 8n, "settlement");
    const periodStart = new Date(Math.floor(Date.now() / 1000) * 1000);
    const periodEnd = new Date(periodStart.getTime() + 86_400_000);
    const window = await prisma.settlementWindow.create({
      data: { merchantId: m.id, token: "native", periodStart, periodEnd },
    });
    created.windows.push(window.id);

    expect(
      await apply({
        type: "settlement.opened",
        windowIdOnChain: `${baseRegistry + 81n}`,
        token: "native",
        periodStart: Math.floor(periodStart.getTime() / 1000),
        periodEnd: Math.floor(periodEnd.getTime() / 1000),
        txHash: "9".repeat(64),
        ledger: 550,
      }),
    ).toBe(true);
    expect(
      await apply({
        type: "settlement.closed",
        windowIdOnChain: `${baseRegistry + 81n}`,
        total: "3000",
        txHash: "a".repeat(64),
        ledger: 551,
      }),
    ).toBe(true);
    expect(
      await apply({
        type: "settlement.executed",
        windowIdOnChain: `${baseRegistry + 81n}`,
        total: "3000",
        operator: m.ownerAddress,
        txHash: "b".repeat(64),
        ledger: 552,
      }),
    ).toBe(true);

    const executed = await prisma.settlementWindow.findUniqueOrThrow({ where: { id: window.id } });
    expect(executed.status).toBe("EXECUTED");
    expect(executed.total).toBe(3000n);
    expect(executed.executedAt).not.toBeNull();
  });

  it("links merchant registration and status changes", async () => {
    const m = await merchant(null, "registry");
    const registryId = baseRegistry + 91n;
    expect(
      await apply({
        type: "merchant.registered",
        registryId: registryId.toString(),
        owner: m.ownerAddress,
        txHash: "c".repeat(64),
        ledger: 560,
      }),
    ).toBe(true);
    expect((await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).registryId).toBe(
      registryId,
    );

    expect(
      await apply({
        type: "merchant.status",
        registryId: registryId.toString(),
        status: "ACTIVE",
        txHash: "c1".repeat(32),
        ledger: 560,
      }),
    ).toBe(true);
    expect(
      await apply({
        type: "merchant.status",
        registryId: registryId.toString(),
        status: "SUSPENDED",
        txHash: "d".repeat(64),
        ledger: 561,
      }),
    ).toBe(true);
    expect((await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).status).toBe(
      "SUSPENDED",
    );
    // Reactivation emits the same `approve` event as first approval.
    expect(
      await apply({
        type: "merchant.status",
        registryId: registryId.toString(),
        status: "ACTIVE",
        txHash: "d1".repeat(32),
        ledger: 561,
      }),
    ).toBe(true);
    expect((await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).status).toBe(
      "ACTIVE",
    );

    const settlement = address();
    expect(
      await apply({
        type: "merchant.settlement",
        registryId: registryId.toString(),
        settlement,
        txHash: "e".repeat(64),
        ledger: 562,
      }),
    ).toBe(true);
    expect(
      (await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).settlementAddress,
    ).toBe(settlement);
  });

  it("does not regress terminal states when an old event is replayed", async () => {
    const m = await merchant(baseRegistry + 12n, "monotonic");
    const payer = address();

    const escrow = await prisma.escrow.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        payeeAddress: address(),
        arbiterAddress: address(),
        token: "native",
        amount: 900n,
        releaseAt: new Date(Date.now() + 86_400_000),
        status: "FUNDED",
        contractEscrowId: baseRegistry + 121n,
      },
    });
    created.escrows.push(escrow.id);
    expect(
      await apply({
        type: "escrow.status",
        contractEscrowId: `${baseRegistry + 121n}`,
        status: "RELEASED",
        txHash: "1".repeat(64),
        ledger: 800,
      }),
    ).toBe(true);
    expect(
      await apply({
        type: "escrow.status",
        contractEscrowId: `${baseRegistry + 121n}`,
        status: "DISPUTED",
        txHash: "0".repeat(64),
        ledger: 799,
      }),
    ).toBe(true);
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })).status).toBe(
      "RELEASED",
    );

    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 500n,
        fee: 12n,
        net: 488n,
        refunded: 488n,
        status: "REFUNDED",
        contractPaymentId: baseRegistry + 122n,
        txHash: "2".repeat(64),
      },
    });
    created.payments.push(payment.id);
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment.id,
        merchantId: m.id,
        payerAddress: payer,
        amount: 500n,
        reason: "monotonic",
        status: "EXECUTED",
        contractRefundId: baseRegistry + 123n,
        decidedAt: new Date(),
      },
    });
    created.refunds.push(refund.id);
    expect(
      await apply({
        type: "payment.refunded",
        contractPaymentId: `${baseRegistry + 122n}`,
        refunded: "200",
        txHash: "3".repeat(64),
        ledger: 801,
      }),
    ).toBe(true);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).refunded).toBe(
      488n,
    );
    expect(
      await apply({
        type: "refund.rejected",
        contractRefundId: `${baseRegistry + 123n}`,
        txHash: "4".repeat(64),
        ledger: 802,
      }),
    ).toBe(true);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      "EXECUTED",
    );

    const invoice = await prisma.invoice.create({
      data: {
        number: `${run}-inv-12`,
        merchantId: m.id,
        token: "native",
        amount: 100n,
        dueAt: new Date(Date.now() + 86_400_000),
        status: "CANCELLED",
        contractInvoiceId: baseRegistry + 124n,
      },
    });
    created.invoices.push(invoice.id);
    expect(
      await apply({
        type: "invoice.status",
        contractInvoiceId: `${baseRegistry + 124n}`,
        status: "EXPIRED",
        txHash: "5".repeat(64),
        ledger: 803,
      }),
    ).toBe(true);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe(
      "CANCELLED",
    );

    const window = await prisma.settlementWindow.create({
      data: {
        merchantId: m.id,
        token: "native",
        periodStart: new Date(),
        periodEnd: new Date(Date.now() + 86_400_000),
        status: "EXECUTED",
        windowIdOnChain: baseRegistry + 125n,
        executedAt: new Date(),
      },
    });
    created.windows.push(window.id);
    await apply({
      type: "settlement.closed",
      windowIdOnChain: `${baseRegistry + 125n}`,
      total: "1000",
      txHash: "6".repeat(64),
      ledger: 804,
    });
    await apply({
      type: "settlement.cancelled",
      windowIdOnChain: `${baseRegistry + 125n}`,
      txHash: "7".repeat(64),
      ledger: 805,
    });
    const executed = await prisma.settlementWindow.findUniqueOrThrow({ where: { id: window.id } });
    expect(executed.status).toBe("EXECUTED");

    expect(
      await apply({
        type: "merchant.status",
        registryId: (baseRegistry + 12n).toString(),
        status: "CLOSED",
        txHash: "8".repeat(64),
        ledger: 806,
      }),
    ).toBe(true);
    await apply({
      type: "merchant.status",
      registryId: (baseRegistry + 12n).toString(),
      status: "ACTIVE",
      txHash: "9".repeat(64),
      ledger: 807,
    });
    expect((await prisma.merchant.findUniqueOrThrow({ where: { id: m.id } })).status).toBe(
      "CLOSED",
    );
  });

  it("retries a failed projection and resolves it once the record becomes linkable", async () => {
    const m = await merchant(baseRegistry + 10n, "retry");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 2500n,
        fee: 62n,
        net: 2438n,
      },
    });
    created.payments.push(payment.id);

    const retryHash = randomBytes(32).toString("hex");
    const failure = await prisma.indexerFailure.create({
      data: {
        contractId: "C_RETRY",
        eventIndex: `${run}-retry`,
        txHash: retryHash,
        ledger: 700,
        kind: "settle",
        reason: "projection could not match a unique local record",
        projection: {
          type: "payment.settled",
          contractPaymentId: `${baseRegistry + 10n}9`,
          contractMerchantId: (baseRegistry + 10n).toString(),
          payer,
          token: "native",
          amount: "2500",
          fee: "62",
          txHash: retryHash,
          ledger: 700,
        },
      },
    });
    created.failures.push(failure.id);

    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: {},
      startLedger: 1,
      batchSize: 10,
    });
    const result = await indexer.retryFailures();
    expect(result.retried).toBeGreaterThanOrEqual(1);
    expect(result.resolved).toBeGreaterThanOrEqual(1);

    const settled = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(settled.status).toBe("SETTLED");
    const row = await prisma.indexerFailure.findUniqueOrThrow({ where: { id: failure.id } });
    expect(row.resolvedAt).not.toBeNull();
    expect(row.attempts).toBeGreaterThan(1);
  });

  it("keeps an unmatched projection in the dead-letter queue with attempt history", async () => {
    const m = await merchant(baseRegistry + 11n, "dead");
    const payer = address();
    const payment = await prisma.payment.create({
      data: {
        merchantId: m.id,
        payerAddress: payer,
        token: "native",
        amount: 900n,
        fee: 22n,
        net: 878n,
      },
    });
    created.payments.push(payment.id);

    const failure = await prisma.indexerFailure.create({
      data: {
        contractId: "C_DEAD",
        eventIndex: `${run}-dead`,
        txHash: "f".repeat(64),
        ledger: 701,
        kind: "settle",
        reason: "projection could not match a unique local record",
        projection: {
          type: "payment.settled",
          contractPaymentId: `${baseRegistry + 11n}8`,
          contractMerchantId: (baseRegistry + 11n).toString(),
          payer,
          token: "native",
          amount: "9999",
          fee: "22",
          txHash: "f".repeat(64),
          ledger: 701,
        },
      },
    });
    created.failures.push(failure.id);

    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: {},
      startLedger: 1,
      batchSize: 10,
    });
    await indexer.retryFailures();

    const row = await prisma.indexerFailure.findUniqueOrThrow({ where: { id: failure.id } });
    expect(row.resolvedAt).toBeNull();
    expect(row.attempts).toBeGreaterThan(1);
    const unchanged = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(unchanged.status).toBe("PENDING");
  });

  it("resumes from the persisted RPC cursor instead of skipping a ledger", async () => {
    const contractId = StrKey.encodeContract(randomBytes(32));
    created.checkpoints.push(contractId);
    const getEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [], cursor: "cursor-1", latestLedger: 150 })
      .mockResolvedValueOnce({ events: [], cursor: "cursor-2", latestLedger: 151 });
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: { paymentRouter: contractId },
      startLedger: 100,
      batchSize: 10,
      logger: () => undefined,
    });
    Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

    await indexer.ingestContract("paymentRouter", contractId);
    await indexer.ingestContract("paymentRouter", contractId);

    expect(getEvents.mock.calls[0]?.[0]).toMatchObject({ startLedger: 100 });
    expect(getEvents.mock.calls[1]?.[0]).toMatchObject({ cursor: "cursor-1" });
    expect(getEvents.mock.calls[1]?.[0]).not.toHaveProperty("startLedger");
    const checkpoint = await prisma.indexerCheckpoint.findUniqueOrThrow({
      where: { contractId },
    });
    expect(checkpoint.cursor).toBe("cursor-2");
    expect(checkpoint.lastLedger).toBe(151);
  });

  it("falls back to the last processed ledger when a cursor expired", async () => {
    const contractId = StrKey.encodeContract(randomBytes(32));
    created.checkpoints.push(contractId);
    await prisma.indexerCheckpoint.create({
      data: { contractId, lastLedger: 240, cursor: "expired-cursor" },
    });
    const getEvents = vi
      .fn()
      .mockRejectedValueOnce(new Error("cursor is outside the retention window"))
      .mockResolvedValueOnce({ events: [], cursor: "fresh-cursor", latestLedger: 241 });
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: { paymentRouter: contractId },
      startLedger: 1,
      batchSize: 10,
      logger: () => undefined,
    });
    Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

    await indexer.ingestContract("paymentRouter", contractId);

    expect(getEvents.mock.calls[0]?.[0]).toMatchObject({ cursor: "expired-cursor" });
    expect(getEvents.mock.calls[1]?.[0]).toMatchObject({ startLedger: 240 });
    const checkpoint = await prisma.indexerCheckpoint.findUniqueOrThrow({
      where: { contractId },
    });
    expect(checkpoint.cursor).toBe("fresh-cursor");
  });

  it("counts only the requested merchant's indexed payment events", async () => {
    const a = await merchant(baseRegistry + 201n, "recount-a");
    const b = await merchant(baseRegistry + 202n, "recount-b");
    const contractId = `C_RECON_${run}`;
    created.checkpoints.push(contractId);
    for (const [merchantRow, index] of [
      [a, 0],
      [b, 1],
      [a, 2],
    ] as const) {
      await prisma.indexedEvent.create({
        data: {
          contractId,
          ledger: 900 + index,
          txHash: randomBytes(32).toString("hex"),
          eventIndex: `${contractId}:${index}`,
          kind: "payment",
          payload: {
            contractId,
            kind: "payment",
            topics: [`${baseRegistry + 201n}${index}`],
            data: [address(), merchantRow.registryId!.toString(), "100", "2"],
            txHash: randomBytes(32).toString("hex"),
            ledger: 900 + index,
          },
        },
      });
    }
    const archivedSource = await prisma.indexedEvent.findFirstOrThrow({
      where: { contractId, eventIndex: `${contractId}:0` },
    });
    await prisma.indexedEventArchive.create({
      data: {
        ...archivedSource,
        payload: archivedSource.payload as Prisma.InputJsonValue,
        archivedAt: new Date(),
      },
    });
    await prisma.indexedEvent.delete({ where: { id: archivedSource.id } });

    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: {},
      startLedger: 1,
      batchSize: 10,
    });
    const report = await indexer.reconcile(a.id);
    expect(report.indexedEvents).toBe(2);
    expect(report.settledPayments).toBe(0);
    expect(report.linkedPayments).toBe(0);
    expect(report.pendingPayments).toBe(0);
  });

  it("continues a bounded replay from the advanced cursor", async () => {
    const contractId = StrKey.encodeContract(randomBytes(32));
    created.checkpoints.push(contractId);
    const event = {
      id: "continue-event-1",
      ledger: 204,
      txHash: "9".repeat(64),
      topic: [],
      value: nativeToScVal(1n),
    };
    const getEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [event], cursor: "continue-cursor", latestLedger: 205 })
      .mockResolvedValueOnce({ events: [], cursor: "continue-cursor-2", latestLedger: 206 });
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: { paymentRouter: contractId },
      startLedger: 100,
      batchSize: 10,
      logger: () => undefined,
    });
    Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

    await indexer.replay("paymentRouter", { maxPages: 1 });
    const second = await indexer.replay("paymentRouter", { maxPages: 1 });

    expect(getEvents.mock.calls[0]?.[0]).toMatchObject({ startLedger: 100 });
    expect(getEvents.mock.calls[1]?.[0]).toMatchObject({ cursor: "continue-cursor" });
    expect(getEvents.mock.calls[1]?.[0]).not.toHaveProperty("startLedger");
    expect(second.fromLedger).toBe(205);
  });

  it("skips an archived event during replay without recreating a projection", async () => {
      const contractId = StrKey.encodeContract(randomBytes(32));
      created.checkpoints.push(contractId);
      const event = {
        id: "archived-event-1",
        ledger: 204,
        txHash: "d".repeat(64),
        topic: [],
        value: nativeToScVal(1n),
      };
      const archivedSource = await prisma.indexedEvent.create({
        data: {
          contractId,
          ledger: event.ledger,
          txHash: event.txHash,
          eventIndex: event.id,
          kind: "unknown",
          payload: { retained: true },
          processedAt: new Date("2025-01-01T00:00:00.000Z"),
        },
      });
      await prisma.indexedEventArchive.create({
        data: {
          ...archivedSource,
          payload: archivedSource.payload as Prisma.InputJsonValue,
          archivedAt: new Date(),
        },
      });
      await prisma.indexedEvent.delete({ where: { id: archivedSource.id } });

      const getEvents = vi.fn(async () => ({
        events: [event],
        cursor: "archived-event-cursor",
        latestLedger: 205,
      }));
      const indexer = new Indexer(prisma, {
        rpcUrl: "http://127.0.0.1:1",
        contracts: { paymentRouter: contractId },
        startLedger: 100,
        batchSize: 10,
        logger: () => undefined,
      });
      Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

      const replay = await indexer.replay("paymentRouter", { fromLedger: 100 });

      expect(replay).toMatchObject({ inserted: 0, skipped: 1, failed: 0, lastLedger: 205 });
      expect(
        await prisma.indexedEventArchive.count({
          where: { contractId, eventIndex: event.id },
        }),
      ).toBe(1);
      expect(
        await prisma.indexedEvent.count({ where: { contractId, eventIndex: event.id } }),
      ).toBe(0);
      expect(
        await prisma.indexerFailure.count({ where: { contractId, eventIndex: event.id } }),
      ).toBe(0);
      const consistency = await indexer.consistency();
      expect(consistency.events.total).toBeGreaterThanOrEqual(1);
      expect(consistency.events.byKind.unknown).toBeGreaterThanOrEqual(1);
  });

  it("replays history from an earlier ledger without duplicating events", async () => {
    const contractId = StrKey.encodeContract(randomBytes(32));
    created.checkpoints.push(contractId);
    await prisma.indexerCheckpoint.create({
      data: { contractId, lastLedger: 500, cursor: "old-cursor" },
    });
    const event = {
      id: "replay-event-1",
      ledger: 204,
      txHash: "e".repeat(64),
      topic: [],
      value: nativeToScVal(1n),
    };
    const getEvents = vi
      .fn()
      .mockResolvedValue({ events: [event], cursor: "replay-cursor", latestLedger: 205 });
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: { paymentRouter: contractId },
      startLedger: 100,
      batchSize: 10,
      logger: () => undefined,
    });
    Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

    const first = await indexer.replay("paymentRouter", { fromLedger: 100 });
    expect(first.done).toBe(true);
    expect(first.inserted).toBe(1);
    expect(first.skipped).toBe(0);
    expect(getEvents.mock.calls[0]?.[0]).toMatchObject({ startLedger: 100 });
    expect(
      await prisma.indexedEvent.count({ where: { contractId, eventIndex: "replay-event-1" } }),
    ).toBe(1);

    const replayAgain = await indexer.replay("paymentRouter", { fromLedger: 100 });
    expect(replayAgain.inserted).toBe(0);
    expect(replayAgain.skipped).toBe(1);
    expect(
      await prisma.indexedEvent.count({ where: { contractId, eventIndex: "replay-event-1" } }),
    ).toBe(1);

    const consistency = await indexer.consistency();
    expect(consistency.events.byKind.unknown).toBeGreaterThanOrEqual(1);
    expect(consistency.invariants.unknownEvents).toBeGreaterThanOrEqual(1);
    expect(consistency.failures.unresolved).toBeGreaterThanOrEqual(1);
    const entry = consistency.contracts.find((row) => row.contractId === contractId);
    expect(entry).toMatchObject({ configured: true, lastLedger: 205, stale: false });
  });

  it("isolates a failing contract while another contract keeps its checkpoint", async () => {
    const failing = StrKey.encodeContract(randomBytes(32));
    const healthy = StrKey.encodeContract(randomBytes(32));
    created.checkpoints.push(failing, healthy);
    const logs: string[] = [];
    let failingCalls = 0;
    const getEvents = vi.fn(async (request: { filters: { contractIds: string[] }[] }) => {
      const target = request.filters[0]!.contractIds[0]!;
      if (target === failing) {
        failingCalls += 1;
        if (failingCalls === 1) throw new Error("RPC timeout");
        return { events: [], cursor: "failing-cursor", latestLedger: 240 };
      }
      return {
        events: [
          {
            id: "isolation-event-1",
            ledger: 204,
            txHash: "7".repeat(64),
            topic: [],
            value: nativeToScVal(1n),
          },
        ],
        cursor: "healthy-cursor",
        latestLedger: 205,
      };
    });
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: { paymentRouter: failing, merchantRegistry: healthy },
      startLedger: 100,
      batchSize: 10,
      logger: (message) => logs.push(message),
    });
    Object.assign(indexer as unknown as { server: unknown }, { server: { getEvents } });

    const first = await indexer.runOnce();

    expect(first[0]).toMatchObject({
      contract: "paymentRouter",
      contractId: failing,
      status: "failed",
      error: "RPC timeout",
      lastLedger: 100,
    });
    expect(first[1]).toMatchObject({
      contract: "merchantRegistry",
      contractId: healthy,
      status: "succeeded",
      inserted: 1,
      lastLedger: 205,
    });
    expect(await prisma.indexerCheckpoint.findUnique({ where: { contractId: failing } })).toBeNull();
    expect(
      await prisma.indexerCheckpoint.findUniqueOrThrow({ where: { contractId: healthy } }),
    ).toMatchObject({ lastLedger: 205, cursor: "healthy-cursor" });
    expect(
      await prisma.indexedEvent.count({ where: { contractId: healthy } }),
    ).toBeGreaterThanOrEqual(1);
    expect(logs.some((line) => line.includes(failing) && line.includes("continuing"))).toBe(true);

    const second = await indexer.runOnce();
    const failingRequests = getEvents.mock.calls
      .map(([request]) => request)
      .filter((request) => request.filters[0]!.contractIds[0] === failing);
    expect(failingRequests).toHaveLength(2);
    expect(failingRequests[1]).toMatchObject({ startLedger: 100 });
    expect(
      failingRequests[1] as { cursor?: string }
    ).not.toHaveProperty("cursor");
    expect(second[0]).toMatchObject({
      contract: "paymentRouter",
      status: "succeeded",
      lastLedger: 240,
    });
    expect(
      await prisma.indexerCheckpoint.findUniqueOrThrow({ where: { contractId: failing } }),
    ).toMatchObject({ lastLedger: 240, cursor: "failing-cursor" });
  });
});
