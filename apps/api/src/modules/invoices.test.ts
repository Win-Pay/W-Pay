import { describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { InvoicesService, invoiceNumber } from "./invoices";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";
import type { AuditService } from "../audit.service";
import type { AppConfig } from "../config";
import type { AuthUser } from "../common";

const USER: AuthUser = {
  id: "u_1",
  email: "owner@example.com",
  role: "MERCHANT",
  stellarAddress: null,
  scopedMerchantId: null,
  viaApiKey: false,
};

const PAYER = `G${"B".repeat(55)}`;

const MERCHANT = {
  id: "m_1",
  ownerUserId: "u_1",
  registryId: 7n,
  ownerAddress: PAYER,
  status: "ACTIVE",
  name: "Acme",
  website: null,
  description: null,
};

const TOKEN = `C${"A".repeat(55)}`;
const ATTEMPTS = 5;

function p2002(target: unknown = ["number"]) {
  return { code: "P2002", meta: { target } };
}

function createInput() {
  return {
    merchantId: "m_1",
    token: TOKEN,
    amount: "5000",
    dueAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  };
}

function build() {
  const createInvoice = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "inv_1",
    paidAt: null,
    paymentId: null,
    contractInvoiceId: null,
    contractPaymentId: null,
    txHash: null,
    createdAt: new Date(),
    ...data,
  }));
  const prisma = {
    merchant: { findUnique: vi.fn(async () => MERCHANT) },
    invoice: { create: createInvoice },
  };
  const audit = { record: vi.fn(async () => undefined) };
  const config = {
    network: { name: "testnet" },
    contracts: {},
  } as unknown as AppConfig;
  const service = new InvoicesService(
    prisma as unknown as PrismaService,
    {} as unknown as SorobanService,
    audit as unknown as AuditService,
    config,
  );
  return { service, prisma, audit };
}

function createdNumber(call: unknown[]): string {
  const arg = call[0] as { data: { number: string } };
  return arg.data.number;
}

describe("invoiceNumber", () => {
  it("generates a 16-hex uppercase suffix in INV-YYYYMM-<hex> format", () => {
    const number = invoiceNumber();
    expect(number).toMatch(/^INV-\d{6}-[0-9A-F]{16}$/);
  });

  it("draws unique values across many calls", () => {
    const numbers = new Set(Array.from({ length: 500 }, () => invoiceNumber()));
    expect(numbers.size).toBe(500);
  });
});

describe("InvoicesService.create", () => {
  it("retries with a fresh number when the generated number collides", async () => {
    const { service, prisma, audit } = build();
    (prisma.invoice.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      p2002(["number"]),
    );
    const record = await service.create(USER, createInput());
    expect(prisma.invoice.create).toHaveBeenCalledTimes(2);
    const calls = (prisma.invoice.create as ReturnType<typeof vi.fn>).mock.calls;
    const firstNumber = createdNumber(calls[0]);
    const secondNumber = createdNumber(calls[1]);
    expect(firstNumber).toMatch(/^INV-\d{6}-[0-9A-F]{16}$/);
    expect(secondNumber).toMatch(/^INV-\d{6}-[0-9A-F]{16}$/);
    expect(secondNumber).not.toBe(firstNumber);
    expect(record.number).toBe(secondNumber);
    expect(audit.record).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(USER, "invoice.created", "Invoice", "inv_1", {
      number: secondNumber,
    });
  });

  it("returns a conflict after bounded attempts are exhausted", async () => {
    const { service, prisma, audit } = build();
    (prisma.invoice.create as ReturnType<typeof vi.fn>).mockRejectedValue(
      p2002(["number"]),
    );
    await expect(service.create(USER, createInput())).rejects.toBeInstanceOf(ConflictException);
    await expect(service.create(USER, createInput())).rejects.toThrow(
      /could not allocate a unique invoice number/,
    );
    expect(prisma.invoice.create).toHaveBeenCalledTimes(ATTEMPTS * 2);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("rethrows unrelated unique conflicts without retrying", async () => {
    const { service, prisma } = build();
    const error = p2002(["merchantId"]);
    (prisma.invoice.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(error);
    await expect(service.create(USER, createInput())).rejects.toBe(error);
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
  });
});

describe("InvoicesService memo semantics", () => {
  function makeRow(memo: string | null) {
    return {
      id: "inv_1",
      number: "INV-202612-0123456789ABCDEF",
      merchantId: "m_1",
      token: TOKEN,
      amount: 5000n,
      memo,
      status: "OPEN",
      dueAt: new Date(Date.now() + 60_000),
      paidAt: null,
      paymentId: null,
      contractInvoiceId: null,
      contractPaymentId: null,
      txHash: null,
      customerEmail: "buyer@example.com",
      createdAt: new Date(),
      paymentLinkId: null,
      merchant: { ...MERCHANT, feeBps: 250 },
    };
  }

  it("exposes invoice.number as public memo and merchant memo as reference", async () => {
    const rowWithMemo = makeRow("deposit");
    const rowWithoutMemo = makeRow(null);
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(rowWithMemo)
      .mockResolvedValueOnce(rowWithoutMemo);

    const service = new InvoicesService(
      { invoice: { findUnique } } as unknown as PrismaService,
      { effectiveFeeBps: vi.fn(async () => 250) } as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
      { network: { name: "testnet" }, contracts: {} } as unknown as AppConfig,
    );

    const pubWithMemo = await service.publicInvoice(rowWithMemo.number);
    expect(pubWithMemo.memo).toBe(rowWithMemo.number);
    expect(pubWithMemo.reference).toBe("deposit");
    expect(pubWithMemo.customerEmail).toBeNull();

    const pubWithoutMemo = await service.publicInvoice(rowWithoutMemo.number);
    expect(pubWithoutMemo.memo).toBe(rowWithoutMemo.number);
    expect(pubWithoutMemo.reference).toBeNull();
  });

  it("uses invoice.number on-chain in payIntent and rejects mismatched memo in confirmPayment", async () => {
    const row = makeRow("deposit");
    const paymentIntent = vi.fn(async () => ({ xdr: "XDR", networkPassphrase: "Test SDF Network ; September 2015" }));
    const verifyPaymentTransaction = vi.fn(async () => null);
    const paymentCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "pay_1",
      ...data,
    }));

    const service = new InvoicesService(
      {
        invoice: { findUnique: vi.fn(async () => row) },
        payment: {
          findFirst: vi.fn(async () => null),
          create: paymentCreate,
        },
      } as unknown as PrismaService,
      {
        has: () => true,
        configured: true,
        effectiveFeeBps: vi.fn(async () => 250),
        paymentIntent,
        gateway: { awaitTransaction: vi.fn(async () => ({ status: "SUCCESS", ledger: 10 })) },
        verifyPaymentTransaction,
      } as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
      { network: { name: "testnet" }, contracts: {} } as unknown as AppConfig,
    );

    const intent = await service.payIntent(row.number, { payer: PAYER });
    expect(intent.paymentId).toBe("pay_1");
    expect(paymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ memo: row.number }),
    );
    expect(paymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ memo: row.number }),
    });

    await expect(service.confirmPayment(row.number, "a".repeat(64))).rejects.toThrow(
      /PaymentRouter payment with this invoice memo/,
    );
    expect(verifyPaymentTransaction).toHaveBeenCalledWith(
      "a".repeat(64),
      10,
      expect.objectContaining({ memo: row.number }),
    );
  });
});
