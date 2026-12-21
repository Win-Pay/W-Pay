import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { RequestRefundSchema, RejectRefundSchema } from "@wpay/types";
import { assertMerchantActive, requireSubscriberOwnership, type AuthUser } from "../common";
import { InvoicesService } from "./invoices";
import { PaymentLinksService } from "./payment-links";
import { EscrowsService, RefundsService, SubscriptionsService, subscriptionListScope } from "./operations";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";
import type { AuditService } from "../audit.service";
import type { AppConfig } from "../config";

const PAYER = `G${"A".repeat(55)}`;
const OTHER = `G${"B".repeat(55)}`;
const SETTLEMENT = `G${"C".repeat(55)}`;
const TOKEN = `C${"D".repeat(55)}`;

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: "u_1",
    email: "user@example.com",
    role: "USER",
    stellarAddress: PAYER,
    scopedMerchantId: null,
    viaApiKey: false,
    ...overrides,
  };
}

describe("Issue #18: Merchant ACTIVE status enforcement", () => {
  it("assertMerchantActive allows ACTIVE and rejects PENDING, SUSPENDED, CLOSED", () => {
    expect(() => assertMerchantActive({ status: "ACTIVE" })).not.toThrow();
    for (const status of ["PENDING", "SUSPENDED", "CLOSED"]) {
      expect(() => assertMerchantActive({ status }, "create invoices")).toThrow(ConflictException);
    }
  });

  it.each(["PENDING", "SUSPENDED", "CLOSED"] as const)(
    "blocks invoice create and payIntent for %s merchant without creating rows",
    async (status) => {
      const merchant = {
        id: "m_1",
        ownerUserId: "u_owner",
        registryId: 7n,
        status,
        name: "Acme",
        website: null,
        description: null,
        feeBps: 250,
      };
      const prisma = {
        merchant: { findUnique: vi.fn(async () => merchant) },
        invoice: {
          create: vi.fn(),
          findUnique: vi.fn(async () => ({
            id: "inv_1",
            number: "INV-202612-AAA",
            merchantId: "m_1",
            token: TOKEN,
            amount: 1000n,
            status: "OPEN",
            dueAt: new Date(Date.now() + 60_000),
            merchant,
          })),
        },
        payment: { create: vi.fn() },
      };
      const soroban = { has: vi.fn(() => true), paymentIntent: vi.fn() };
      const audit = { record: vi.fn() };
      const config = { network: { name: "testnet" }, contracts: {} } as unknown as AppConfig;
      const service = new InvoicesService(
        prisma as unknown as PrismaService,
        soroban as unknown as SorobanService,
        audit as unknown as AuditService,
        config,
      );

      await expect(
        service.create(makeUser({ id: "u_owner", role: "MERCHANT" }), {
          merchantId: "m_1",
          token: TOKEN,
          amount: "1000",
          dueAt: new Date(Date.now() + 60_000),
        }),
      ).rejects.toMatchObject({ response: { code: "MERCHANT_NOT_ACTIVE" } });
      expect(prisma.invoice.create).not.toHaveBeenCalled();

      await expect(
        service.payIntent("INV-202612-AAA", { payer: PAYER }),
      ).rejects.toMatchObject({ response: { code: "MERCHANT_NOT_ACTIVE" } });
      expect(soroban.paymentIntent).not.toHaveBeenCalled();
      expect(prisma.payment.create).not.toHaveBeenCalled();
    },
  );

  it.each(["PENDING", "SUSPENDED", "CLOSED"] as const)(
    "marks public payment links non-redeemable and blocks create/redeem for %s merchant",
    async (status) => {
      const merchant = {
        id: "m_1",
        ownerUserId: "u_owner",
        registryId: 7n,
        status,
        name: "Acme",
        website: null,
        description: null,
      };
      const link = {
        id: "pl_1",
        merchantId: "m_1",
        slug: "pay-test",
        token: TOKEN,
        amount: 1000n,
        memo: null,
        description: null,
        active: true,
        expiresAt: null,
        maxUses: null,
        uses: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
        merchant,
      };
      const prisma = {
        merchant: { findUnique: vi.fn(async () => merchant) },
        paymentLink: {
          create: vi.fn(),
          findUnique: vi.fn(async () => link),
        },
        $transaction: vi.fn(),
      };
      const service = new PaymentLinksService(
        prisma as unknown as PrismaService,
        { record: vi.fn() } as unknown as AuditService,
        { publicInvoice: vi.fn() } as unknown as InvoicesService,
        { network: { name: "testnet" }, contracts: { paymentRouter: TOKEN } } as unknown as AppConfig,
      );

      await expect(
        service.create(makeUser({ id: "u_owner", role: "MERCHANT" }), {
          merchantId: "m_1",
          token: TOKEN,
          amount: "1000",
        }),
      ).rejects.toMatchObject({ response: { code: "MERCHANT_NOT_ACTIVE" } });
      expect(prisma.paymentLink.create).not.toHaveBeenCalled();

      const pub = await service.publicLink("pay-test");
      expect(pub.redeemable).toBe(false);

      await expect(service.redeem("pay-test")).rejects.toMatchObject({
        response: { code: "MERCHANT_NOT_ACTIVE" },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it("blocks EscrowsService.create for SUSPENDED merchant before building intent", async () => {
    const prisma = {
      merchant: { findUnique: vi.fn(async () => ({ id: "m_1", ownerUserId: "u_owner", status: "SUSPENDED" })) },
      escrow: { create: vi.fn() },
    };
    const soroban = { escrowIntent: vi.fn() };
    const service = new EscrowsService(
      prisma as unknown as PrismaService,
      soroban as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
    );

    await expect(
      service.create(makeUser({ id: "u_owner", role: "MERCHANT" }), {
        merchantId: "m_1",
        payerAddress: PAYER,
        payeeAddress: OTHER,
        arbiterAddress: SETTLEMENT,
        token: TOKEN,
        amount: "1000",
        releaseAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toMatchObject({ response: { code: "MERCHANT_NOT_ACTIVE" } });
    expect(soroban.escrowIntent).not.toHaveBeenCalled();
    expect(prisma.escrow.create).not.toHaveBeenCalled();
  });
});

describe("Issue #19: Refund eligibility, outstanding reservation, and schema validation", () => {
  it("validates trimmed non-blank reason without control characters", () => {
    expect(
      RequestRefundSchema.safeParse({ paymentId: "p_1", amount: "100", reason: "   " }).success,
    ).toBe(false);
    expect(
      RequestRefundSchema.safeParse({ paymentId: "p_1", amount: "100", reason: "bad\nreason" }).success,
    ).toBe(false);
    const parsed = RequestRefundSchema.parse({
      paymentId: "p_1",
      amount: "100",
      reason: "  damaged item  ",
    });
    expect(parsed.reason).toBe("damaged item");
    expect(RejectRefundSchema.safeParse({ reason: "bad\x00char" }).success).toBe(false);
  });

  it.each(["PENDING", "FAILED", "REFUNDED"] as const)(
    "rejects refund request for payment in %s status",
    async (status) => {
      const prisma = {
        $queryRaw: vi.fn(async () => []),
        payment: {
          findUnique: vi.fn(async () => ({
            id: "pay_1",
            merchantId: "m_1",
            payerAddress: PAYER,
            token: TOKEN,
            net: 1000n,
            refunded: 0n,
            status,
            merchant: { id: "m_1", ownerUserId: "u_owner", status: "ACTIVE" },
          })),
        },
        refund: { aggregate: vi.fn(), create: vi.fn() },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
      };
      const service = new RefundsService(
        prisma as unknown as PrismaService,
        {} as unknown as SorobanService,
        { record: vi.fn() } as unknown as AuditService,
      );

      await expect(
        service.request(makeUser({ stellarAddress: PAYER }), {
          paymentId: "pay_1",
          amount: "100",
          reason: "damaged",
        }),
      ).rejects.toMatchObject({ response: { code: "PAYMENT_NOT_REFUNDABLE" } });
      expect(prisma.refund.create).not.toHaveBeenCalled();
    },
  );

  it("reserves PENDING/APPROVED refunds, acquires FOR UPDATE lock, and enforces exact boundary", async () => {
    let aggregateReturn = 600n;
    const tx = {
      $queryRaw: vi.fn(async () => []),
      payment: {
        findUnique: vi.fn(async () => ({
          id: "pay_1",
          merchantId: "m_1",
          payerAddress: PAYER,
          token: TOKEN,
          net: 1000n,
          refunded: 200n,
          status: "PARTIALLY_REFUNDED",
          merchant: { id: "m_1", ownerUserId: "u_owner", status: "SUSPENDED" },
        })),
      },
      refund: {
        aggregate: vi.fn(async () => ({ _sum: { amount: aggregateReturn } })),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "ref_new",
          contractRefundId: null,
          txHash: null,
          createdAt: new Date(),
          decidedAt: null,
          ...data,
        })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
      notification: { create: vi.fn(async () => ({ id: "n_1" })) },
    };
    const service = new RefundsService(
      prisma as unknown as PrismaService,
      {} as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
    );

    // Remaining = 1000 - 200 - 600 = 200. Boundary + 1 = 201 must fail.
    await expect(
      service.request(makeUser({ stellarAddress: PAYER }), {
        paymentId: "pay_1",
        amount: "201",
        reason: "over-request",
      }),
    ).rejects.toMatchObject({ response: { code: "REFUND_EXCEEDS_REMAINING" } });
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    expect(tx.refund.create).not.toHaveBeenCalled();

    // Exact boundary = 200 must succeed even when merchant is SUSPENDED.
    const created = await service.request(makeUser({ stellarAddress: PAYER }), {
      paymentId: "pay_1",
      amount: "200",
      reason: "exact remaining",
    });
    expect(created.amount).toBe("200");
    expect(tx.refund.create).toHaveBeenCalledOnce();
  });
});

describe("Issue #20: Refund approval/rejection lifecycle & idempotency", () => {
  it("is idempotent on APPROVED refunds and rejects EXECUTED/REJECTED refunds", async () => {
    const merchant = { id: "m_1", ownerUserId: "u_owner", settlementAddress: SETTLEMENT };
    const payment = { id: "pay_1", token: TOKEN, status: "SETTLED", net: 1000n, refunded: 0n };
    let currentRow = {
      id: "ref_1",
      paymentId: "pay_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      amount: 300n,
      reason: "damaged",
      status: "PENDING",
      contractRefundId: 12n as bigint | null,
      txHash: null,
      createdAt: new Date(),
      decidedAt: null as Date | null,
      merchant,
      payment,
    };
    const prisma = {
      refund: {
        findUnique: vi.fn(async () => currentRow),
        aggregate: vi.fn(async () => ({ _sum: { amount: 0n } })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          currentRow = { ...currentRow, ...data };
          return currentRow;
        }),
      },
      notification: { create: vi.fn(async () => ({ id: "n_1" })) },
    };
    const soroban = {
      approveRefundIntent: vi.fn(async () => ({ xdr: "approve_xdr" })),
      rejectRefundIntent: vi.fn(async () => ({ xdr: "reject_xdr" })),
    };
    const audit = { record: vi.fn() };
    const service = new RefundsService(
      prisma as unknown as PrismaService,
      soroban as unknown as SorobanService,
      audit as unknown as AuditService,
    );
    const settler = makeUser({ id: "u_owner", role: "MERCHANT", stellarAddress: SETTLEMENT });

    // First approve: transitions PENDING -> APPROVED and builds intent.
    const first = await service.approve(settler, "ref_1");
    expect(first.refund.status).toBe("APPROVED");
    expect(first.transaction).toEqual({ xdr: "approve_xdr" });
    expect(prisma.refund.update).toHaveBeenCalledTimes(1);

    // Retry approve while APPROVED (not yet executed): idempotent, no duplicate DB write/audit.
    const second = await service.approve(settler, "ref_1");
    expect(second.refund.status).toBe("APPROVED");
    expect(second.transaction).toEqual({ xdr: "approve_xdr" });
    expect(prisma.refund.update).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);

    // Once EXECUTED on chain: approve & approveTransaction & reject all fail with 409.
    currentRow.status = "EXECUTED";
    await expect(service.approve(settler, "ref_1")).rejects.toMatchObject({
      response: { code: "REFUND_ALREADY_EXECUTED" },
    });
    await expect(service.approveTransaction(settler, "ref_1")).rejects.toMatchObject({
      response: { code: "REFUND_ALREADY_EXECUTED" },
    });
    await expect(service.reject(settler, "ref_1", "too late")).rejects.toMatchObject({
      response: { code: "REFUND_ALREADY_EXECUTED" },
    });
  });

  it("reject preserves original reason and rejectIntent builds on-chain reject tx", async () => {
    const merchant = { id: "m_1", ownerUserId: "u_owner", settlementAddress: SETTLEMENT };
    const currentRow = {
      id: "ref_1",
      paymentId: "pay_1",
      merchantId: "m_1",
      payerAddress: PAYER,
      amount: 300n,
      reason: "original reason",
      status: "PENDING",
      contractRefundId: 12n,
      txHash: null,
      createdAt: new Date(),
      decidedAt: null,
      merchant,
      payment: { token: TOKEN },
    };
    const prisma = {
      refund: {
        findUnique: vi.fn(async () => currentRow),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...currentRow,
          ...data,
        })),
      },
      notification: { create: vi.fn(async () => ({ id: "n_1" })) },
    };
    const soroban = {
      rejectRefundIntent: vi.fn(async () => ({ xdr: "reject_xdr" })),
    };
    const service = new RefundsService(
      prisma as unknown as PrismaService,
      soroban as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
    );
    const settler = makeUser({ id: "u_owner", role: "MERCHANT", stellarAddress: SETTLEMENT });

    const intentRes = await service.rejectIntent(settler, "ref_1", "invalid claim");
    expect(intentRes.transaction).toEqual({ xdr: "reject_xdr" });
    expect(soroban.rejectRefundIntent).toHaveBeenCalledWith(SETTLEMENT, 12n, "invalid claim");

    const rejected = await service.reject(settler, "ref_1", "invalid claim");
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.reason).toBe("original reason");
  });
});

describe("Issue #21: Subscription authorization and listing", () => {
  it("rejects null-wallet, mismatched-wallet, and out-of-scope API key in subscribe and cancelIntent", async () => {
    const prisma = {
      subscriptionPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan_1",
          merchantId: "m_1",
          amount: 1000n,
          intervalSecs: 60,
          active: true,
          planIdOnChain: 5n,
          merchant: { id: "m_1", status: "ACTIVE" },
        })),
      },
      subscription: {
        findUnique: vi.fn(async () => ({
          id: "sub_1",
          planId: "plan_1",
          subscriber: PAYER,
          status: "ACTIVE",
          contractSubId: 9n,
          plan: { id: "plan_1", merchantId: "m_1" },
        })),
        create: vi.fn(),
      },
    };
    const soroban = { subscribeIntent: vi.fn(), cancelSubscriptionIntent: vi.fn() };
    const service = new SubscriptionsService(
      prisma as unknown as PrismaService,
      soroban as unknown as SorobanService,
      { record: vi.fn() } as unknown as AuditService,
    );

    // Null wallet
    await expect(
      service.subscribe(makeUser({ stellarAddress: null }), {
        planId: "plan_1",
        subscriber: PAYER,
        cycles: 1,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.cancelIntent(makeUser({ stellarAddress: null }), "sub_1"),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Mismatched wallet
    await expect(
      service.subscribe(makeUser({ stellarAddress: OTHER }), {
        planId: "plan_1",
        subscriber: PAYER,
        cycles: 1,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.cancelIntent(makeUser({ stellarAddress: OTHER }), "sub_1"),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Scoped API key for another merchant
    expect(() =>
      requireSubscriberOwnership(
        makeUser({ viaApiKey: true, scopedMerchantId: "m_other", stellarAddress: PAYER }),
        PAYER,
        "m_1",
      ),
    ).toThrow(ForbiddenException);

    expect(prisma.subscription.create).not.toHaveBeenCalled();
    expect(soroban.subscribeIntent).not.toHaveBeenCalled();
    expect(soroban.cancelSubscriptionIntent).not.toHaveBeenCalled();
  });

  it("rejects cancelIntent on CANCELLED or PENDING subscriptions", async () => {
    for (const status of ["CANCELLED", "PENDING"] as const) {
      const prisma = {
        subscription: {
          findUnique: vi.fn(async () => ({
            id: "sub_1",
            planId: "plan_1",
            subscriber: PAYER,
            status,
            contractSubId: 9n,
            plan: { id: "plan_1", merchantId: "m_1" },
          })),
        },
      };
      const soroban = { cancelSubscriptionIntent: vi.fn() };
      const service = new SubscriptionsService(
        prisma as unknown as PrismaService,
        soroban as unknown as SorobanService,
        { record: vi.fn() } as unknown as AuditService,
      );
      await expect(service.cancelIntent(makeUser({ stellarAddress: PAYER }), "sub_1")).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(soroban.cancelSubscriptionIntent).not.toHaveBeenCalled();
    }
  });

  it("scopes subscription listing for subscribers, merchant owners, API keys, and staff", async () => {
    const subscriberUser = makeUser({ id: "u_sub", role: "USER", stellarAddress: PAYER });
    expect(subscriptionListScope(subscriberUser)).toEqual({
      OR: [{ plan: { merchant: { ownerUserId: "u_sub" } } }, { subscriber: PAYER }],
    });
    expect(
      subscriptionListScope(
        makeUser({ viaApiKey: true, scopedMerchantId: "m_1", stellarAddress: PAYER }),
      ),
    ).toEqual({ plan: { merchantId: "m_1" } });
    expect(subscriptionListScope(makeUser({ viaApiKey: true }))).toEqual({
      plan: { merchant: { ownerUserId: "u_1" } },
    });
    expect(subscriptionListScope(makeUser({ role: "OPERATOR" }))).toEqual({});

    const findMany = vi.fn(async () => []);
    const service = new SubscriptionsService(
      { subscription: { findMany } } as unknown as PrismaService,
      {} as unknown as SorobanService,
      {} as unknown as AuditService,
    );
    await service.list(subscriberUser, { subscriber: PAYER });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            { subscriber: PAYER },
            {
              OR: [
                { plan: { merchant: { ownerUserId: "u_sub" } } },
                { subscriber: PAYER },
              ],
            },
          ],
        },
      }),
    );
  });
});
