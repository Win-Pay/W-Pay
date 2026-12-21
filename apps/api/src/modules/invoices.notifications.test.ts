import { describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoicesService } from "./invoices";
import type { AuthUser } from "../common";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";
import type { AuditService } from "../audit.service";
import type { AppConfig } from "../config";

const PAYER = `G${"A".repeat(55)}`;
const TOKEN = `C${"B".repeat(55)}`;
const USER: AuthUser = {
  id: "u_1",
  email: "owner@example.com",
  role: "MERCHANT",
  stellarAddress: null,
  scopedMerchantId: null,
  viaApiKey: false,
};

const MERCHANT = {
  id: "m_1",
  ownerUserId: "u_1",
  registryId: 7n,
  ownerAddress: PAYER,
  feeBps: 250,
  status: "ACTIVE",
  name: "Acme",
  website: null,
  description: null,
};

function invoiceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "inv_1",
    number: "INV-202612-ABC123",
    merchantId: "m_1",
    token: TOKEN,
    amount: 5000n,
    memo: null,
    status: "OPEN",
    dueAt: new Date(Date.now() + 60 * 60 * 1000),
    paidAt: null,
    paymentId: null,
    contractInvoiceId: null,
    contractPaymentId: null,
    txHash: null,
    customerEmail: null,
    createdAt: new Date("2026-12-17T00:00:00.000Z"),
    merchant: MERCHANT,
    ...overrides,
  };
}

function build(overrides: {
  invoice?: Record<string, unknown>;
  soroban?: Record<string, unknown>;
} = {}) {
  const notification = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "n_1",
      ...data,
    })),
  };
  const invoice = {
    findUnique: vi.fn(async () => invoiceRow()),
    findUniqueOrThrow: vi.fn(async () => invoiceRow({ status: "CANCELLED" })),
    updateMany: vi.fn(async () => ({ count: 1 })),
    ...overrides.invoice,
  };
  const transactionClient = {
    invoice,
    webhookEndpoint: { findMany: vi.fn(async () => []) },
    webhookDelivery: { createMany: vi.fn(async () => ({ count: 0 })) },
  };
  const prisma = {
    invoice,
    notification,
    $transaction: vi.fn(async (fn: (client: typeof transactionClient) => Promise<unknown>) =>
      fn(transactionClient),
    ),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const soroban = {
    configured: true,
    has: vi.fn(() => true),
    effectiveFeeBps: vi.fn(async () => 250),
    gateway: { awaitTransaction: vi.fn() },
    verifyPaymentTransaction: vi.fn(),
    ...overrides.soroban,
  };
  const config = {
    network: { name: "testnet" },
    contracts: { paymentRouter: TOKEN },
  } as unknown as AppConfig;
  const service = new InvoicesService(
    prisma as unknown as PrismaService,
    soroban as unknown as SorobanService,
    audit as unknown as AuditService,
    config,
  );
  return { service, prisma, notification, audit, soroban };
}

describe("InvoicesService lifecycle notifications", () => {
  it("emits invoice.cancelled for an actual OPEN -> CANCELLED transition", async () => {
    const { service, notification } = build({
      invoice: {
        findUniqueOrThrow: vi.fn(async () =>
          invoiceRow({ status: "CANCELLED", merchant: undefined }),
        ),
      },
    });
    const result = await service.cancel(USER, "inv_1");
    expect(result.status).toBe("CANCELLED");
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "invoice.cancelled",
        title: "Invoice cancelled",
        merchantId: "m_1",
        entityType: "Invoice",
        entityId: "inv_1",
        dedupeKey: "invoice.cancelled:inv_1",
        metadata: {
          invoiceId: "inv_1",
          number: "INV-202612-ABC123",
          merchantId: "m_1",
          amount: "5000",
        },
      }),
    });
  });

  it("does not notify when cancellation loses the conditional state race", async () => {
    const { service, notification } = build({
      invoice: { updateMany: vi.fn(async () => ({ count: 0 })) },
    });
    await expect(service.cancel(USER, "inv_1")).rejects.toBeInstanceOf(ConflictException);
    expect(notification.create).not.toHaveBeenCalled();
  });

  it("persists expiry and emits invoice.expired when building an intent for an overdue invoice", async () => {
    const dueAt = new Date("2026-01-01T00:00:00.000Z");
    const { service, notification, soroban } = build({
      invoice: { findUnique: vi.fn(async () => invoiceRow({ dueAt })) },
    });
    await expect(service.payIntent("INV-202612-ABC123", { payer: PAYER })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(soroban.paymentIntent).toBeUndefined();
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "invoice.expired",
        merchantId: "m_1",
        entityType: "Invoice",
        entityId: "inv_1",
        dedupeKey: "invoice.expired:inv_1",
        metadata: {
          invoiceId: "inv_1",
          number: "INV-202612-ABC123",
          merchantId: "m_1",
          dueAt: dueAt.toISOString(),
          amount: "5000",
        },
      }),
    });
  });

  it("skips expiry notification when the invoice was already finalised concurrently", async () => {
    const dueAt = new Date("2026-01-01T00:00:00.000Z");
    const { service, notification } = build({
      invoice: {
        findUnique: vi.fn(async () => invoiceRow({ dueAt })),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    });
    await expect(service.payIntent("INV-202612-ABC123", { payer: PAYER })).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(notification.create).not.toHaveBeenCalled();
  });

  it("emits invoice.expired when payment confirmation shows a transaction closed after expiry", async () => {
    const dueAt = new Date("2026-12-17T00:00:00.000Z");
    const verifiedAt = new Date("2026-12-17T01:00:00.000Z");
    const verifyPaymentTransaction = vi.fn(async () => ({
      txHash: "a".repeat(64),
      ledger: 100,
      contractPaymentId: 99n,
      payer: PAYER,
      merchantId: 7n,
      token: TOKEN,
      amount: 5000n,
      fee: 125n,
      memo: "INV-202612-ABC123",
      createdAt: verifiedAt,
    }));
    const { service, notification } = build({
      invoice: { findUnique: vi.fn(async () => invoiceRow({ dueAt })) },
      soroban: {
        gateway: {
          awaitTransaction: vi.fn(async () => ({ status: "SUCCESS", ledger: 100 })),
        },
        verifyPaymentTransaction,
      },
    });
    await expect(service.confirmPayment("INV-202612-ABC123", "a".repeat(64))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "invoice.expired",
        entityType: "Invoice",
        entityId: "inv_1",
        dedupeKey: "invoice.expired:inv_1",
        metadata: expect.objectContaining({ txHash: "a".repeat(64), dueAt: dueAt.toISOString() }),
      }),
    });
  });

  it("emits invoice.paid and payment.settled after a paid confirmation commits", async () => {
    const txHash = "b".repeat(64);
    const paymentRow = {
      id: "pay_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      token: TOKEN,
      amount: 5000n,
      fee: 125n,
      net: 4875n,
      memo: "INV-202612-ABC123",
      status: "SETTLED",
      txHash,
      contractPaymentId: 99n,
      createdAt: new Date(),
      settledAt: new Date(),
    };
    const paidInvoice = invoiceRow({
      status: "PAID",
      paidAt: new Date(),
      paymentId: "pay_1",
      contractPaymentId: 99n,
      txHash,
    });
    const tx = {
      payment: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
        create: vi.fn(async () => paymentRow),
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => paymentRow),
      },
      invoice: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: vi.fn(async () => paidInvoice),
      },
      webhookEndpoint: { findMany: vi.fn(async () => [{ id: "wh_1" }]) },
      webhookDelivery: { createMany: vi.fn(async () => ({ count: 1 })) },
    };
    const { service, prisma, notification, soroban, audit } = build({
      invoice: { findUnique: vi.fn(async () => invoiceRow()) },
      soroban: {
        gateway: {
          awaitTransaction: vi.fn(async () => ({ status: "SUCCESS", ledger: 100 })),
        },
        verifyPaymentTransaction: vi.fn(async () => ({
          txHash,
          ledger: 100,
          contractPaymentId: 99n,
          payer: PAYER,
          merchantId: 7n,
          token: TOKEN,
          amount: 5000n,
          fee: 125n,
          memo: "INV-202612-ABC123",
          createdAt: new Date("2026-12-17T00:00:00.000Z"),
        })),
      },
    });
    (prisma as unknown as { $transaction: unknown }).$transaction = vi.fn(
      async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    );

    const result = await service.confirmPayment("INV-202612-ABC123", txHash);
    expect(result.status).toBe("PAID");
    expect(audit.record).toHaveBeenCalledWith(
      null,
      "invoice.paid",
      "Invoice",
      "inv_1",
      expect.objectContaining({ txHash, paymentId: "pay_1" }),
    );
    expect(soroban.verifyPaymentTransaction).toHaveBeenCalledOnce();
    expect(notification.create).toHaveBeenCalledTimes(2);
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "invoice.paid",
        merchantId: "m_1",
        entityType: "Invoice",
        entityId: "inv_1",
        dedupeKey: `invoice.paid:inv_1:${txHash}`,
        metadata: expect.objectContaining({
          invoiceId: "inv_1",
          paymentId: "pay_1",
          amount: "5000",
          txHash,
          contractPaymentId: "99",
        }),
      }),
    });
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "payment.settled",
        merchantId: "m_1",
        entityType: "Payment",
        entityId: "pay_1",
        dedupeKey: `payment.settled:pay_1:${txHash}`,
        metadata: expect.objectContaining({
          paymentId: "pay_1",
          merchantId: "m_1",
          amount: "5000",
          invoiceId: "inv_1",
          txHash,
          contractPaymentId: "99",
        }),
      }),
    });
    expect(tx.webhookDelivery.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skipDuplicates: true,
        data: [
          expect.objectContaining({
            endpointId: "wh_1",
            event: "invoice.paid",
            dedupeKey: `invoice.paid:inv_1:${txHash}:wh_1`,
            payload: {
              invoiceId: "inv_1",
              number: "INV-202612-ABC123",
              merchantId: "m_1",
              amount: "5000",
              paymentId: "pay_1",
              txHash,
              contractPaymentId: "99",
            },
          }),
        ],
      }),
    );
    expect(tx.webhookDelivery.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skipDuplicates: true,
        data: [
          expect.objectContaining({
            endpointId: "wh_1",
            event: "payment.settled",
            dedupeKey: `payment.settled:pay_1:${txHash}:wh_1`,
            payload: {
              paymentId: "pay_1",
              merchantId: "m_1",
              txHash,
              contractPaymentId: "99",
              ledger: 100,
              amount: "5000",
              fee: "125",
              net: "4875",
            },
          }),
        ],
      }),
    );
  });
});

describe("InvoicesService serialization helpers", () => {
  it("serializes nullable and present on-chain invoice identifiers", async () => {
    const { toInvoiceRecord, isInvoiceNumberConflict } = await import("./invoices");
    const base = invoiceRow();
    expect(
      toInvoiceRecord({
        ...(base as never),
        contractInvoiceId: 12n,
        contractPaymentId: 34n,
      } as never),
    ).toMatchObject({ contractInvoiceId: "12", contractPaymentId: "34" });
    expect(toInvoiceRecord(base as never)).toMatchObject({
      contractInvoiceId: null,
      contractPaymentId: null,
    });
    expect(isInvoiceNumberConflict({ code: "P2002", meta: { target: ["number"] } })).toBe(true);
    expect(isInvoiceNumberConflict({ code: "P2002", meta: { target: "slug" } })).toBe(false);
  });
});
