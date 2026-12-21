import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@wpay/database";
import { applyProjection } from "./indexer";
import { Indexer } from "./indexer";

const PAYER = `G${"A".repeat(55)}`;
const PAYEE = `G${"B".repeat(55)}`;
const ARBITER = `G${"C".repeat(55)}`;
const TOKEN = `C${"D".repeat(55)}`;
const TX_HASH = "e".repeat(64);

function collect() {
  const drafts: Array<Record<string, unknown> & { metadata?: Record<string, unknown> }> = [];
  const webhooks: Array<Record<string, unknown>> = [];
  return {
    drafts,
    notify: (draft: unknown) => drafts.push(draft as never),
    webhooks,
    webhook: (draft: unknown) => webhooks.push(draft as never),
  };
}

describe("indexer lifecycle notification drafts", () => {
  it("collects payment.settled and linked invoice.paid drafts from payment.settled", async () => {
    const payment = {
      id: "p_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      token: TOKEN,
      amount: 5000n,
      fee: 0n,
      net: 5000n,
      memo: "INV-1",
      status: "PENDING",
      txHash: null,
      settledAt: null,
      contractMerchantId: null,
    };
    const updated = {
      ...payment,
      status: "SETTLED",
      txHash: TX_HASH,
      fee: 100n,
      net: 4900n,
      settledAt: new Date("2026-12-17T00:00:00.000Z"),
    };
    const tx = {
      merchant: { findFirst: vi.fn(async () => ({ id: "m_1" })) },
      payment: {
        findFirst: vi.fn(async () => payment),
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
        update: vi.fn(async () => updated),
      },
      invoice: {
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 }),
        findMany: vi.fn(async () => [
          { id: "inv_1", number: "INV-1", merchantId: "m_1", amount: 5000n },
        ]),
      },
    };
    const { drafts, notify, webhooks, webhook } = collect();

    await expect(
      applyProjection(
        tx as never,
        {
          type: "payment.settled",
          contractPaymentId: "42",
          contractMerchantId: "7",
          payer: PAYER,
          token: TOKEN,
          amount: "5000",
          fee: "100",
          txHash: TX_HASH,
          ledger: 55,
          eventTime: "2026-12-17T00:00:00.000Z",
        },
        notify,
        undefined,
        webhook,
      ),
    ).resolves.toBe(true);

    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      type: "payment.settled",
      merchantId: "m_1",
      entityType: "Payment",
      entityId: "p_1",
      dedupeKey: `payment.settled:p_1:${TX_HASH}`,
      metadata: {
        paymentId: "p_1",
        merchantId: "m_1",
        txHash: TX_HASH,
        contractPaymentId: "42",
        ledger: 55,
        amount: "5000",
        fee: "100",
        net: "4900",
      },
    });
    expect(drafts[1]).toMatchObject({
      type: "invoice.paid",
      merchantId: "m_1",
      entityType: "Invoice",
      entityId: "inv_1",
      dedupeKey: `invoice.paid:inv_1:${TX_HASH}`,
      metadata: {
        invoiceId: "inv_1",
        number: "INV-1",
        merchantId: "m_1",
        amount: "5000",
        paymentId: "p_1",
        txHash: TX_HASH,
      },
    });
    expect(webhooks).toEqual([
      expect.objectContaining({
        merchantId: "m_1",
        event: "payment.settled",
        dedupeKey: `p_1:${TX_HASH}`,
        payload: expect.objectContaining({
          paymentId: "p_1",
          merchantId: "m_1",
          txHash: TX_HASH,
          amount: "5000",
          fee: "100",
          net: "4900",
        }),
      }),
      expect.objectContaining({
        merchantId: "m_1",
        event: "invoice.paid",
        dedupeKey: `inv_1:${TX_HASH}`,
        payload: expect.objectContaining({ invoiceId: "inv_1", paymentId: "p_1" }),
      }),
    ]);
  });

  it("emits payment.settled without invoice draft when no invoice matched", async () => {
    const payment = {
      id: "p_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      token: TOKEN,
      amount: 5000n,
      fee: 0n,
      net: 5000n,
      memo: null,
      status: "PENDING",
      txHash: null,
      settledAt: null,
    };
    const tx = {
      payment: {
        findFirst: vi.fn(async () => payment),
        findUnique: vi.fn(async () => null),
        update: vi.fn(async () => ({ ...payment, status: "SETTLED", net: 4900n, fee: 100n })),
      },
      invoice: { updateMany: vi.fn(async () => ({ count: 0 })) },
    };
    const { drafts, notify } = collect();
    await expect(
      applyProjection(
        tx as never,
        {
          type: "payment.settled",
          contractPaymentId: "42",
          payer: PAYER,
          token: TOKEN,
          amount: "5000",
          txHash: TX_HASH,
          ledger: 55,
        },
        notify,
      ),
    ).resolves.toBe(true);
    expect(drafts.map((draft) => draft.type)).toEqual(["payment.settled"]);
  });

  it("queues payment and invoice webhooks when API confirmation already projected settlement", async () => {
    const payment = {
      id: "p_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      token: TOKEN,
      amount: 5000n,
      fee: 100n,
      net: 4900n,
      memo: "INV-1",
      status: "SETTLED",
      txHash: TX_HASH,
      settledAt: new Date("2026-12-17T00:00:00.000Z"),
      contractPaymentId: 42n,
      contractMerchantId: 7n,
    };
    const { webhooks, webhook } = collect();
    const tx = {
      merchant: { findFirst: vi.fn(async () => ({ id: "m_1" })) },
      payment: {
        findFirst: vi.fn(async () => payment),
        findUnique: vi.fn(async () => null),
        update: vi.fn(),
      },
      invoice: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        findMany: vi.fn(async () => [
          { id: "inv_1", number: "INV-1", merchantId: "m_1", amount: 5000n },
        ]),
      },
    };

    await expect(
      applyProjection(
        tx as never,
        {
          type: "payment.settled",
          contractPaymentId: "42",
          contractMerchantId: "7",
          payer: PAYER,
          token: TOKEN,
          amount: "5000",
          fee: "100",
          txHash: TX_HASH,
          ledger: 55,
          eventTime: "2026-12-17T00:00:00.000Z",
        },
        undefined,
        undefined,
        webhook,
      ),
    ).resolves.toBe(true);

    expect(tx.payment.update).not.toHaveBeenCalled();
    expect(webhooks.map((draft) => draft.event)).toEqual(["payment.settled", "invoice.paid"]);
  });

  it("queues payment.refunded with cumulative amount and settled status", async () => {
    const { webhooks, webhook } = collect();
    await expect(
      applyProjection(
        {
          payment: {
            findUnique: vi.fn(async () => ({
              id: "p_1",
              merchantId: "m_1",
              net: 1000n,
              refunded: 0n,
            })),
            update: vi.fn(async () => ({})),
          },
        } as never,
        {
          type: "payment.refunded",
          contractPaymentId: "42",
          refunded: "1000",
          txHash: TX_HASH,
          ledger: 56,
        },
        undefined,
        undefined,
        webhook,
      ),
    ).resolves.toBe(true);
    expect(webhooks).toEqual([
      expect.objectContaining({
        event: "payment.refunded",
        dedupeKey: `p_1:${TX_HASH}`,
        payload: expect.objectContaining({
          paymentId: "p_1",
          merchantId: "m_1",
          refunded: "1000",
          status: "REFUNDED",
          txHash: TX_HASH,
        }),
      }),
    ]);
  });

  it("collects refund requested/approved/rejected drafts and skips decision races", async () => {
    const refund = {
      id: "r_1",
      paymentId: "p_1",
      merchantId: "m_1",
      amount: 500n,
      reason: "damaged",
      status: "PENDING",
      contractRefundId: null,
      txHash: null,
    };
    const requestedTx = {
      payment: { findUnique: vi.fn(async () => ({ id: "p_1", merchantId: "m_1" })) },
      refund: {
        findMany: vi.fn(async () => [refund]),
        update: vi.fn(async () => ({})),
      },
    };
    const requested = collect();
    await applyProjection(
      requestedTx as never,
      {
        type: "refund.requested",
        contractRefundId: "8",
        contractPaymentId: "42",
        amount: "500",
        txHash: TX_HASH,
        ledger: 60,
      },
      requested.notify,
      undefined,
      requested.webhook,
    );
    expect(requested.drafts).toEqual([
      expect.objectContaining({
        type: "refund.requested",
        merchantId: "m_1",
        entityType: "Refund",
        entityId: "r_1",
        dedupeKey: "refund.requested:r_1",
        metadata: {
          refundId: "r_1",
          paymentId: "p_1",
          merchantId: "m_1",
          amount: "500",
          reason: "damaged",
          contractRefundId: "8",
          txHash: TX_HASH,
        },
      }),
    ]);
    expect(requested.webhooks).toEqual([
      expect.objectContaining({
        event: "refund.requested",
        dedupeKey: `r_1:${TX_HASH}`,
        payload: expect.objectContaining({
          refundId: "r_1",
          merchantId: "m_1",
          contractRefundId: "8",
          txHash: TX_HASH,
        }),
      }),
    ]);

    for (const projection of [
      {
        type: "refund.approved" as const,
        contractRefundId: "8",
        amount: "500",
        txHash: TX_HASH,
        ledger: 61,
      },
      {
        type: "refund.rejected" as const,
        contractRefundId: "8",
        txHash: TX_HASH,
        ledger: 62,
      },
    ]) {
      const decided = collect();
      const tx = {
        refund: {
          findMany: vi.fn(async () => [refund]),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
      };
      await expect(
        applyProjection(tx as never, projection, decided.notify, undefined, decided.webhook),
      ).resolves.toBe(true);
      expect(decided.drafts).toEqual([
        expect.objectContaining({
          type: projection.type,
          merchantId: "m_1",
          entityType: "Refund",
          entityId: "r_1",
          dedupeKey: `${projection.type}:r_1`,
          metadata: expect.objectContaining({
            refundId: "r_1",
            paymentId: "p_1",
            merchantId: "m_1",
            amount: "500",
            contractRefundId: "8",
            txHash: TX_HASH,
          }),
        }),
      ]);
      expect(decided.webhooks.map((draft) => draft.event)).toEqual([projection.type]);
    }

    const raced = collect();
    const racedTx = {
      refund: {
        findMany: vi.fn(async ({ where }: { where: { status: string } }) =>
          where.status === "PENDING" ? [refund] : [{ ...refund, status: "APPROVED" }],
        ),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    await expect(
      applyProjection(
        racedTx as never,
        {
          type: "refund.approved",
          contractRefundId: "8",
          txHash: TX_HASH,
          ledger: 63,
        },
        raced.notify,
        undefined,
        raced.webhook,
      ),
    ).resolves.toBe(true);
    expect(raced.drafts).toEqual([]);
    expect(raced.webhooks.map((draft) => draft.event)).toEqual(["refund.approved"]);
  });

  it("maps escrow lifecycle events to funded/disputed/resolved/released/refunded", async () => {
    const escrow = {
      id: "e_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      payeeAddress: PAYEE,
      arbiterAddress: ARBITER,
      token: TOKEN,
      amount: 9000n,
      status: "CREATED",
      contractEscrowId: null,
      txHash: null,
    };
    const created = collect();
    await applyProjection(
      {
        escrow: {
          findMany: vi.fn(async () => [escrow]),
          update: vi.fn(async () => ({})),
        },
      } as never,
      {
        type: "escrow.created",
        contractEscrowId: "9",
        payer: PAYER,
        payee: PAYEE,
        amount: "9000",
        txHash: TX_HASH,
        ledger: 70,
      },
      created.notify,
    );
    expect(created.drafts[0]).toMatchObject({
      type: "escrow.funded",
      title: "Escrow funded",
      merchantId: "m_1",
      entityType: "Escrow",
      entityId: "e_1",
      dedupeKey: `escrow.funded:e_1:${TX_HASH}`,
      metadata: expect.objectContaining({
        escrowId: "e_1",
        merchantId: "m_1",
        payerAddress: PAYER,
        payeeAddress: PAYEE,
        arbiterAddress: ARBITER,
        amount: "9000",
        contractEscrowId: "9",
        txHash: TX_HASH,
      }),
    });

    const cases = [
      {
        previous: "FUNDED",
        status: "RELEASED" as const,
        resolved: false,
        type: "escrow.released",
        title: "Escrow released",
      },
      {
        previous: "FUNDED",
        status: "REFUNDED" as const,
        resolved: false,
        type: "escrow.refunded",
        title: "Escrow refunded",
      },
      {
        previous: "FUNDED",
        status: "DISPUTED" as const,
        resolved: false,
        type: "escrow.disputed",
        title: "Escrow disputed",
      },
      {
        previous: "DISPUTED",
        status: "RELEASED" as const,
        resolved: true,
        type: "escrow.resolved",
        title: "Escrow dispute resolved",
      },
    ];
    for (const testCase of cases) {
      const collected = collect();
      const row = { ...escrow, status: testCase.previous, contractEscrowId: 9n };
      await expect(
        applyProjection(
          {
            escrow: {
              findUnique: vi.fn(async () => row),
              updateMany: vi.fn(async () => ({ count: 1 })),
            },
          } as never,
          {
            type: "escrow.status",
            contractEscrowId: "9",
            status: testCase.status,
            resolved: testCase.resolved,
            txHash: TX_HASH,
            ledger: 71,
          },
          collected.notify,
          undefined,
          collected.webhook,
        ),
      ).resolves.toBe(true);
      expect(collected.drafts).toEqual([
        expect.objectContaining({
          type: testCase.type,
          title: testCase.title,
          merchantId: "m_1",
          entityType: "Escrow",
          entityId: "e_1",
          dedupeKey: `${testCase.type}:e_1:${TX_HASH}`,
          metadata: expect.objectContaining({
            escrowId: "e_1",
            previousStatus: testCase.previous,
            status: testCase.status,
            resolved: testCase.resolved,
            txHash: TX_HASH,
          }),
        }),
      ]);
      const expectedWebhook =
        testCase.status === "DISPUTED"
          ? "escrow.disputed"
          : testCase.status === "RELEASED"
            ? "escrow.released"
            : null;
      expect(collected.webhooks.map((draft) => draft.event)).toEqual(
        expectedWebhook ? [expectedWebhook] : [],
      );
    }

    const raced = collect();
    await expect(
      applyProjection(
        {
          escrow: {
            findUnique: vi.fn(async () => ({ ...escrow, status: "FUNDED", contractEscrowId: 9n })),
            updateMany: vi.fn(async () => ({ count: 0 })),
            count: vi.fn(async () => 1),
          },
        } as never,
        {
          type: "escrow.status",
          contractEscrowId: "9",
          status: "RELEASED",
          txHash: TX_HASH,
          ledger: 72,
        },
        raced.notify,
      ),
    ).resolves.toBe(true);
    expect(raced.drafts).toEqual([]);
  });

  it("collects invoice paid/cancelled/expired drafts", async () => {
    const invoice = {
      id: "inv_1",
      number: "INV-1",
      merchantId: "m_1",
      amount: 5000n,
      dueAt: new Date("2026-12-31T00:00:00.000Z"),
      paymentId: null,
      paidAt: null,
      contractInvoiceId: 11n,
      contractPaymentId: null,
      txHash: null,
      status: "OPEN",
    };
    const paid = collect();
    await applyProjection(
      {
        invoice: {
          findUnique: vi.fn(async () => invoice),
          update: vi.fn(async () => ({ ...invoice, status: "PAID" })),
        },
        payment: { findUnique: vi.fn(async () => ({ id: "p_1" })) },
      } as never,
      {
        type: "invoice.paid",
        contractInvoiceId: "11",
        payer: PAYER,
        contractPaymentId: "42",
        txHash: TX_HASH,
        ledger: 80,
      },
      paid.notify,
      undefined,
      paid.webhook,
    );
    expect(paid.drafts).toEqual([
      expect.objectContaining({
        type: "invoice.paid",
        merchantId: "m_1",
        entityType: "Invoice",
        entityId: "inv_1",
        dedupeKey: `invoice.paid:inv_1:${TX_HASH}`,
        metadata: expect.objectContaining({
          invoiceId: "inv_1",
          number: "INV-1",
          merchantId: "m_1",
          amount: "5000",
          paymentId: "p_1",
          txHash: TX_HASH,
          contractInvoiceId: "11",
          contractPaymentId: "42",
        }),
      }),
    ]);
    expect(paid.webhooks.map((draft) => draft.event)).toEqual(["invoice.paid"]);

    for (const status of ["CANCELLED", "EXPIRED"] as const) {
      const collected = collect();
      await expect(
        applyProjection(
          {
            invoice: {
              findUnique: vi.fn(async () => invoice),
              updateMany: vi.fn(async () => ({ count: 1 })),
            },
          } as never,
          {
            type: "invoice.status",
            contractInvoiceId: "11",
            status,
            txHash: TX_HASH,
            ledger: 81,
          },
          collected.notify,
          undefined,
          collected.webhook,
        ),
      ).resolves.toBe(true);
      expect(collected.drafts).toEqual([
        expect.objectContaining({
          type: `invoice.${status.toLowerCase()}`,
          title: status === "CANCELLED" ? "Invoice cancelled" : "Invoice expired",
          merchantId: "m_1",
          entityType: "Invoice",
          entityId: "inv_1",
          dedupeKey: `invoice.${status.toLowerCase()}:inv_1`,
          metadata: expect.objectContaining({
            invoiceId: "inv_1",
            number: "INV-1",
            merchantId: "m_1",
            amount: "5000",
            status,
            contractInvoiceId: "11",
            txHash: TX_HASH,
          }),
        }),
      ]);
      expect(collected.webhooks.map((draft) => draft.event)).toEqual(
        status === "EXPIRED" ? ["invoice.expired"] : [],
      );
    }

    const settledRace = collect();
    await expect(
      applyProjection(
        {
          invoice: {
            findUnique: vi.fn(async () => invoice),
            updateMany: vi.fn(async () => ({ count: 0 })),
            count: vi.fn(async () => 1),
          },
        } as never,
        {
          type: "invoice.status",
          contractInvoiceId: "11",
          status: "CANCELLED",
          txHash: TX_HASH,
          ledger: 82,
        },
        settledRace.notify,
      ),
    ).resolves.toBe(true);
    expect(settledRace.drafts).toEqual([]);
  });

  it("queues subscription.charged from the indexed charge transition", async () => {
    const subscription = {
      id: "sub_1",
      planId: "plan_1",
      status: "ACTIVE",
      prepaid: 1500n,
      nextDueAt: new Date("2026-12-17T00:00:00.000Z"),
    };
    const { webhooks, webhook } = collect();
    await expect(
      applyProjection(
        {
          subscription: {
            findUnique: vi.fn(async () => subscription),
            update: vi.fn(async () => ({})),
          },
          subscriptionPlan: {
            findUnique: vi.fn(async () => ({ merchantId: "m_1", intervalSecs: 30 })),
          },
        } as never,
        {
          type: "subscription.charged",
          contractSubId: "12",
          cyclesCharged: "2",
          amount: "1000",
          txHash: TX_HASH,
          ledger: 91,
        },
        undefined,
        undefined,
        webhook,
      ),
    ).resolves.toBe(true);
    expect(webhooks).toEqual([
      expect.objectContaining({
        event: "subscription.charged",
        dedupeKey: `sub_1:${TX_HASH}`,
        payload: expect.objectContaining({
          subscriptionId: "sub_1",
          planId: "plan_1",
          merchantId: "m_1",
          contractSubId: "12",
          amount: "1000",
          cyclesCharged: "2",
          prepaid: "500",
          status: "ACTIVE",
          txHash: TX_HASH,
        }),
      }),
    ]);
  });

  it("maps merchant status transitions to approved/suspended/reactivated/closed", async () => {
    const cases = [
      { previous: "PENDING", next: "ACTIVE", type: "merchant.approved", title: "Merchant approved" },
      { previous: "ACTIVE", next: "SUSPENDED", type: "merchant.suspended", title: "Merchant suspended" },
      { previous: "SUSPENDED", next: "ACTIVE", type: "merchant.reactivated", title: "Merchant reactivated" },
      { previous: "ACTIVE", next: "CLOSED", type: "merchant.closed", title: "Merchant closed" },
    ] as const;
    for (const testCase of cases) {
      const { drafts, notify, webhooks, webhook } = collect();
      await expect(
        applyProjection(
          {
            merchant: {
              findUnique: vi.fn(async () => ({
                id: "m_1",
                name: "Acme",
                registryId: 7n,
                status: testCase.previous,
              })),
              updateMany: vi.fn(async () => ({ count: 1 })),
            },
          } as never,
          {
            type: "merchant.status",
            registryId: "7",
            status: testCase.next,
            txHash: TX_HASH,
            ledger: 90,
          },
          notify,
          undefined,
          webhook,
        ),
      ).resolves.toBe(true);
      expect(drafts).toEqual([
        expect.objectContaining({
          type: testCase.type,
          title: testCase.title,
          merchantId: "m_1",
          entityType: "Merchant",
          entityId: "m_1",
          dedupeKey: `${testCase.type}:m_1:${TX_HASH}`,
          metadata: {
            merchantId: "m_1",
            registryId: "7",
            previousStatus: testCase.previous,
            status: testCase.next,
            txHash: TX_HASH,
          },
        }),
      ]);
      expect(webhooks).toEqual([
        expect.objectContaining({
          event: "merchant.status_changed",
          dedupeKey: `m_1:${TX_HASH}`,
          payload: expect.objectContaining({
            merchantId: "m_1",
            previousStatus: testCase.previous,
            status: testCase.next,
            txHash: TX_HASH,
          }),
        }),
      ]);
    }
  });
});

describe("Indexer notification emission isolation", () => {
  function indexerWith(create: ReturnType<typeof vi.fn>) {
    const logs: string[] = [];
    const prisma = { notification: { create } } as unknown as PrismaClient;
    const indexer = new Indexer(prisma, {
      rpcUrl: "http://127.0.0.1:1",
      contracts: {},
      startLedger: 100,
      batchSize: 10,
      logger: (message) => logs.push(message),
    });
    return { indexer, logs };
  }

  function emit(indexer: Indexer, drafts: unknown[]) {
    return (
      indexer as unknown as {
        emitNotifications: (input: unknown[]) => Promise<void>;
      }
    ).emitNotifications(drafts);
  }

  it("deduplicates identical keys and continues after storage failures", async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error("database unavailable"))
      .mockResolvedValueOnce({ id: "n_2" });
    const { indexer, logs } = indexerWith(create);

    await emit(indexer, [
      {
        type: "payment.settled",
        title: "Payment settled",
        body: "x",
        dedupeKey: "payment.settled:p_1:tx",
      },
      {
        type: "payment.settled",
        title: "Payment settled",
        body: "duplicate",
        dedupeKey: "payment.settled:p_1:tx",
      },
      {
        type: "refund.approved",
        title: "Refund approved",
        body: "y",
        dedupeKey: "refund.approved:r_1",
      },
    ]);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]?.[0]?.data).toMatchObject({
      type: "refund.approved",
      dedupeKey: "refund.approved:r_1",
    });
    expect(logs.some((line) => line.includes("notification payment.settled was skipped"))).toBe(true);
  });

  it("creates keyless drafts without deduplicating against each other", async () => {
    const create = vi.fn(async () => ({ id: "n_1" }));
    const { indexer, logs } = indexerWith(create);
    await emit(indexer, [
      { type: "general", title: "One", body: "a" },
      { type: "general", title: "Two", body: "b" },
    ]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(logs).toEqual([]);
  });
});
