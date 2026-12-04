import { beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentLinksService } from "./payment-links";
import type { PrismaService } from "../prisma.service";
import type { AuditService } from "../audit.service";
import type { InvoicesService } from "./invoices";
import type { AppConfig } from "../config";
import type { AuthUser } from "../common";

const MERCHANT = {
  id: "m_1",
  ownerUserId: "u_1",
  registryId: 7n,
  name: "Acme",
  website: null,
  description: null,
};

const USER: AuthUser = {
  id: "u_1",
  email: "owner@example.com",
  role: "MERCHANT",
  stellarAddress: null,
  scopedMerchantId: null,
  viaApiKey: false,
};

const TOKEN = `C${"A".repeat(55)}`;

function linkRow(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: "pl_1",
    merchantId: "m_1",
    slug: "pay-abc123",
    token: TOKEN,
    amount: 5000n,
    memo: null,
    description: "Coffee",
    active: true,
    expiresAt: null,
    maxUses: null,
    uses: 0,
    createdAt: now,
    updatedAt: now,
    merchant: MERCHANT,
    ...overrides,
  };
}

function build(options: { link?: Record<string, unknown>; claimCount?: number } = {}) {
  const row = linkRow(options.link);
  const createInvoice = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "inv_1",
    number: "INV-202612-ABC123",
    ...data,
  }));
  const updateMany = vi.fn(async () => ({ count: options.claimCount ?? 1 }));
  const prisma = {
    merchant: { findUnique: vi.fn(async () => MERCHANT) },
    paymentLink: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data })),
      findUnique: vi.fn(async () => row),
      findMany: vi.fn(async () => [row]),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data })),
      updateMany,
    },
    invoice: { create: createInvoice },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ paymentLink: { updateMany }, invoice: { create: createInvoice } }),
    ),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const invoices = {
    publicInvoice: vi.fn(async (number: string) => ({ number, status: "OPEN" })),
  };
  const config = {
    network: { name: "testnet" },
    contracts: { paymentRouter: `C${"B".repeat(55)}` },
  } as unknown as AppConfig;
  const service = new PaymentLinksService(
    prisma as unknown as PrismaService,
    audit as unknown as AuditService,
    invoices as unknown as InvoicesService,
    config,
  );
  return { service, prisma, audit, invoices, updateMany };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PaymentLinksService.create", () => {
  it("creates an active link with a stored amount and merchant scope check", async () => {
    const { service, prisma, audit } = build();
    const record = await service.create(USER, {
      merchantId: "m_1",
      token: TOKEN,
      amount: "5000",
      description: "Coffee",
    });
    expect(record.amount).toBe("5000");
    expect(record.slug).toMatch(/^pay-[0-9a-f]{12}$/);
    expect(prisma.paymentLink.create).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(
      USER,
      "payment_link.created",
      "PaymentLink",
      "pl_1",
      expect.any(Object),
    );
  });

  it("rejects a classic issuer account as the token", async () => {
    const { service } = build();
    await expect(
      service.create(USER, {
        merchantId: "m_1",
        token: `G${"A".repeat(55)}`,
        amount: "1",
      }),
    ).rejects.toThrow(/Stellar Asset Contract/);
  });

  it("rejects an expiry in the past", async () => {
    const { service } = build();
    await expect(
      service.create(USER, {
        merchantId: "m_1",
        token: TOKEN,
        amount: "1",
        expiresAt: new Date(Date.now() - 1000),
      }),
    ).rejects.toThrow(/future/);
  });

  it("rejects a caller-chosen slug that already exists", async () => {
    const { service, prisma } = build();
    (prisma.paymentLink.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ code: "P2002" });
    await expect(
      service.create(USER, {
        merchantId: "m_1",
        token: TOKEN,
        amount: "1",
        slug: "taken-slug",
      }),
    ).rejects.toThrow(/already in use/);
  });

  it("denies a merchant the user does not own", async () => {
    const { service, prisma } = build();
    (prisma.merchant.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...MERCHANT,
      ownerUserId: "someone-else",
    });
    await expect(
      service.create(USER, { merchantId: "m_1", token: TOKEN, amount: "1" }),
    ).rejects.toThrow(/access denied/);
  });
});

describe("PaymentLinksService.publicLink", () => {
  it("reports an exhausted link as not redeemable", async () => {
    const { service } = build({ link: { maxUses: 2, uses: 2 } });
    const view = await service.publicLink("pay-abc123");
    expect(view.redeemable).toBe(false);
    expect(view.merchantName).toBe("Acme");
    expect(view.asset.verified).toBe(false);
  });

  it("reports an expired link as not redeemable", async () => {
    const { service } = build({ link: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await service.publicLink("pay-abc123")).redeemable).toBe(false);
  });
});

describe("PaymentLinksService.redeem", () => {
  it("issues an invoice and increments the use counter atomically", async () => {
    const { service, prisma, invoices, audit } = build();
    const invoice = await service.redeem("pay-abc123");
    expect(invoice.number).toMatch(/^INV-\d{6}-[0-9A-F]{6}$/);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(prisma.paymentLink.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pl_1", active: true }),
        data: { uses: { increment: 1 } },
      }),
    );
    expect(invoices.publicInvoice).toHaveBeenCalledWith(invoice.number);
    expect(audit.record).toHaveBeenCalledWith(
      null,
      "payment_link.redeemed",
      "PaymentLink",
      "pl_1",
      { invoiceNumber: invoice.number },
    );
  });

  it("refuses to redeem when the conditional claim loses the race", async () => {
    const { service } = build({ claimCount: 0 });
    await expect(service.redeem("pay-abc123")).rejects.toThrow(/no longer accepting/);
  });

  it("refuses an inactive link before touching the database", async () => {
    const { service, prisma } = build({ link: { active: false } });
    await expect(service.redeem("pay-abc123")).rejects.toThrow(/no longer accepting/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a merchant that is not registered on chain", async () => {
    const { service, prisma } = build();
    (prisma.paymentLink.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ...linkRow(),
      merchant: { ...MERCHANT, registryId: null },
    });
    await expect(service.redeem("pay-abc123")).rejects.toThrow(/not registered/);
  });
});
