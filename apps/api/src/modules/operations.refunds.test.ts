import { describe, expect, it, vi } from "vitest";
import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { AuthUser } from "../common";
import { RefundsService, canAccessRefund, refundListScope } from "./operations";

const PAYER = "GPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_PAYER = "GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MERCHANT_ID = "m_1";

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: "u_1",
    email: "user@example.com",
    role: "USER",
    stellarAddress: null,
    scopedMerchantId: null,
    viaApiKey: false,
    ...overrides,
  };
}

const row = {
  id: "ref_1",
  paymentId: "pay_1",
  merchantId: MERCHANT_ID,
  payerAddress: PAYER,
  amount: 500n,
  reason: "damaged",
  status: "PENDING",
  contractRefundId: null,
  txHash: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  decidedAt: null,
};

function makeService(overrides: { findMany?: ReturnType<typeof vi.fn>; findUnique?: ReturnType<typeof vi.fn> }) {
  const refund = {
    findMany: overrides.findMany ?? vi.fn(async () => []),
    findUnique: overrides.findUnique ?? vi.fn(async () => null),
  };
  const service = new RefundsService(
    { refund } as never,
    {} as never,
    {} as never,
  );
  return { service, refund };
}

describe("refund list scope", () => {
  it("includes both merchant-owned and payer-owned refunds for a linked wallet", () => {
    expect(refundListScope(user({ id: "u_2", stellarAddress: PAYER }))).toEqual({
      OR: [{ merchant: { ownerUserId: "u_2" } }, { payerAddress: PAYER }],
    });
  });

  it("limits a wallet without a merchant to its payer refunds", () => {
    expect(refundListScope(user({ stellarAddress: PAYER }))).toEqual({
      OR: [{ merchant: { ownerUserId: "u_1" } }, { payerAddress: PAYER }],
    });
  });

  it("limits a user with no wallet to owned merchants", () => {
    expect(refundListScope(user())).toEqual({
      OR: [{ merchant: { ownerUserId: "u_1" } }],
    });
  });

  it("keeps API keys inside their merchant scope, even when their user is a payer", () => {
    expect(
      refundListScope(
        user({ role: "MERCHANT", viaApiKey: true, scopedMerchantId: MERCHANT_ID, stellarAddress: PAYER }),
      ),
    ).toEqual({ merchantId: MERCHANT_ID });
    expect(
      refundListScope(user({ role: "MERCHANT", viaApiKey: true, scopedMerchantId: null, stellarAddress: PAYER })),
    ).toEqual({ merchant: { ownerUserId: "u_1" } });
  });

  it("lets staff see every refund", () => {
    expect(refundListScope(user({ role: "ADMIN" }))).toEqual({});
    expect(refundListScope(user({ role: "OPERATOR" }))).toEqual({});
  });
});

describe("RefundsService visibility", () => {
  const merchant = { id: MERCHANT_ID, ownerUserId: "owner_1" };

  it("combines query filters with the visibility scope using AND", async () => {
    const findMany = vi.fn(async () => []);
    const { service } = makeService({ findMany });
    await service.list(user({ stellarAddress: PAYER }), {
      merchantId: MERCHANT_ID,
      status: "PENDING",
    });
    const where = findMany.mock.calls[0]![0].where;
    expect(where.AND).toEqual([
      { merchantId: MERCHANT_ID },
      { status: "PENDING" },
      { OR: [{ merchant: { ownerUserId: "u_1" } }, { payerAddress: PAYER }] },
    ]);
  });

  it("returns a refund to its payer, merchant owner, staff and scoped API key", async () => {
    const findUnique = vi.fn(async () => ({
      ...row,
      merchant,
      payment: { token: "TOKEN" },
    }));
    const { service } = makeService({ findUnique });

    await expect(service.get(user({ stellarAddress: PAYER }), "ref_1")).resolves.toMatchObject({
      id: "ref_1",
      payerAddress: PAYER,
    });
    await expect(
      service.get(user({ id: "owner_1", role: "MERCHANT" }), "ref_1"),
    ).resolves.toMatchObject({ id: "ref_1" });
    await expect(service.get(user({ id: "staff", role: "ADMIN" }), "ref_1")).resolves.toMatchObject({
      id: "ref_1",
    });
    await expect(
      service.get(
        user({ id: "key", role: "USER", viaApiKey: true, scopedMerchantId: MERCHANT_ID }),
        "ref_1",
      ),
    ).resolves.toMatchObject({ id: "ref_1" });
  });

  it("denies another payer and a different merchant API key", async () => {
    const findUnique = vi.fn(async () => ({
      ...row,
      merchant,
      payment: { token: "TOKEN" },
    }));
    const { service } = makeService({ findUnique });

    await expect(service.get(user({ stellarAddress: OTHER_PAYER }), "ref_1")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      service.get(
        user({ role: "USER", viaApiKey: true, scopedMerchantId: "m_other" }),
        "ref_1",
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("does not give API keys payer visibility outside their merchant scope", () => {
    const caller = user({
      id: "key",
      role: "USER",
      viaApiKey: true,
      scopedMerchantId: "m_other",
      stellarAddress: PAYER,
    });
    expect(canAccessRefund(caller, row, merchant)).toBe(false);
    expect(canAccessRefund({ ...caller, scopedMerchantId: MERCHANT_ID }, row, merchant)).toBe(true);
  });

  it("returns 404 for an unknown refund id", async () => {
    const { service } = makeService({ findUnique: vi.fn(async () => null) });
    await expect(service.get(user({ stellarAddress: PAYER }), "missing")).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});


function lifecycleService(rowOverrides: Record<string, unknown> = {}) {
  const merchant = {
    id: MERCHANT_ID,
    ownerUserId: "owner_1",
    settlementAddress: PAYER,
  };
  const refundRow = {
    ...row,
    status: "PENDING",
    merchant,
    payment: { token: "TOKEN", status: "SETTLED", net: 5000n, refunded: 0n },
    ...rowOverrides,
  };
  const payment = {
    id: "pay_1",
    merchantId: MERCHANT_ID,
    merchant,
    payerAddress: PAYER,
    token: "TOKEN",
    status: "SETTLED",
    net: 5000n,
    refunded: 0n,
  };
  const notification = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "n_1",
      ...data,
    })),
  };
  const refundCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...row,
    ...data,
  }));
  const refundUpdate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...refundRow,
    ...data,
  }));
  const prisma = {
    payment: { findUnique: vi.fn(async () => payment) },
    refund: {
      findUnique: vi.fn(async () => refundRow),
      create: refundCreate,
      update: refundUpdate,
    },
    notification,
  };
  const audit = { record: vi.fn(async () => undefined) };
  const soroban = {
    approveRefundIntent: vi.fn(async () => ({ xdr: "intent" })),
    rejectRefundIntent: vi.fn(async () => ({ xdr: "reject_intent" })),
  };
  const service = new RefundsService(
    prisma as never,
    soroban as never,
    audit as never,
  );
  return { service, notification, audit, refundCreate, refundUpdate, soroban };
}

describe("RefundsService wallet-bound approval", () => {
  it.each([
    ["unlinked account", user({ role: "ADMIN" }), BadRequestException],
    [
      "API key without a wallet",
      user({ role: "ADMIN", viaApiKey: true, stellarAddress: null }),
      BadRequestException,
    ],
    ["different wallet", user({ role: "ADMIN", stellarAddress: OTHER_PAYER }), ForbiddenException],
  ] as const)("rejects %s before building or recording approval", async (_name, actor, error) => {
    const { service, audit, refundUpdate, soroban } = lifecycleService({
      contractRefundId: 9n,
    });
    await expect(service.approve(actor, "ref_1")).rejects.toBeInstanceOf(error);
    expect(soroban.approveRefundIntent).not.toHaveBeenCalled();
    expect(refundUpdate).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe("RefundsService lifecycle guards", () => {
  const owner = user({ id: "owner_1", role: "MERCHANT", stellarAddress: PAYER });

  it("rejects approving a REJECTED refund", async () => {
    const { service, refundUpdate } = lifecycleService({ status: "REJECTED" });
    await expect(service.approve(owner, "ref_1")).rejects.toMatchObject({
      response: { code: "REFUND_ALREADY_REJECTED" },
    });
    expect(refundUpdate).not.toHaveBeenCalled();
  });

  it("rejects approval when the refund exceeds remaining proceeds", async () => {
    const { service } = lifecycleService({ amount: 6000n });
    await expect(service.approve(owner, "ref_1")).rejects.toMatchObject({
      response: { code: "REFUND_EXCEEDS_REMAINING" },
    });
  });

  it("rejects approval when the on-chain approval intent cannot be built", async () => {
    const linked = lifecycleService({ contractRefundId: 9n });
    linked.soroban.approveRefundIntent.mockResolvedValueOnce(null);
    await expect(linked.service.approve(owner, "ref_1")).rejects.toThrow(
      "unable to build the on-chain refund approval",
    );

    const approved = lifecycleService({ status: "APPROVED", contractRefundId: 9n });
    approved.soroban.approveRefundIntent.mockResolvedValueOnce(null);
    await expect(approved.service.approveTransaction(owner, "ref_1")).rejects.toThrow(
      "unable to build the on-chain refund approval",
    );
  });

  it("requires an APPROVED refund to build an approval transaction", async () => {
    const { service } = lifecycleService();
    await expect(service.approveTransaction(owner, "ref_1")).rejects.toThrow(
      "only an approved refund can be signed on chain",
    );
  });

  it("rejects approveTransaction above remaining proceeds", async () => {
    const { service } = lifecycleService({
      status: "APPROVED",
      contractRefundId: 9n,
      amount: 6000n,
    });
    await expect(service.approveTransaction(owner, "ref_1")).rejects.toMatchObject({
      response: { code: "REFUND_EXCEEDS_REMAINING" },
    });
  });

  it("rejects rejectIntent for EXECUTED and APPROVED refunds", async () => {
    const executed = lifecycleService({ status: "EXECUTED" });
    await expect(executed.service.rejectIntent(owner, "ref_1", "duplicate")).rejects.toMatchObject({
      response: { code: "REFUND_ALREADY_EXECUTED" },
    });

    const approved = lifecycleService({ status: "APPROVED" });
    await expect(approved.service.rejectIntent(owner, "ref_1", "duplicate")).rejects.toThrow(
      "approved refund cannot be rejected on chain",
    );
  });

  it("requires a linked contract id and buildable rejection intent", async () => {
    const unlinked = lifecycleService({ contractRefundId: null });
    await expect(unlinked.service.rejectIntent(owner, "ref_1", "duplicate")).rejects.toMatchObject({
      response: { code: "REFUND_NOT_LINKED" },
    });

    const failing = lifecycleService({ contractRefundId: 9n });
    failing.soroban.rejectRefundIntent.mockResolvedValueOnce(null);
    await expect(failing.service.rejectIntent(owner, "ref_1", "duplicate")).rejects.toThrow(
      "unable to build the on-chain refund rejection",
    );
  });
});

describe("RefundsService lifecycle notifications", () => {
  it("emits refund.requested with refund, payment, merchant and reason metadata", async () => {
    const { service, notification } = lifecycleService();
    const result = await service.request(user({ stellarAddress: PAYER }), {
      paymentId: "pay_1",
      amount: "500",
      reason: "damaged",
    });
    expect(result.id).toBe("ref_1");
    expect(notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "refund.requested",
        merchantId: MERCHANT_ID,
        entityType: "Refund",
        entityId: "ref_1",
        dedupeKey: "refund.requested:ref_1",
        metadata: {
          refundId: "ref_1",
          paymentId: "pay_1",
          merchantId: MERCHANT_ID,
          amount: "500",
          reason: "damaged",
        },
      }),
    });
  });

  it("still records a refund request when notification storage fails", async () => {
    const { service, notification } = lifecycleService();
    notification.create.mockRejectedValueOnce(new Error("notification store down"));
    const result = await service.request(user({ stellarAddress: PAYER }), {
      paymentId: "pay_1",
      amount: "500",
      reason: "damaged",
    });
    expect(result.id).toBe("ref_1");
  });

  it("emits refund.approved and refund.rejected notifications", async () => {
    const approved = lifecycleService();
    await approved.service.approve(
      user({ id: "owner_1", role: "MERCHANT", stellarAddress: PAYER }),
      "ref_1",
    );
    expect(approved.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "refund.approved",
        merchantId: MERCHANT_ID,
        entityType: "Refund",
        entityId: "ref_1",
        dedupeKey: "refund.approved:ref_1",
        metadata: {
          refundId: "ref_1",
          paymentId: "pay_1",
          merchantId: MERCHANT_ID,
          amount: "500",
          reason: "damaged",
        },
      }),
    });

    const rejected = lifecycleService();
    await rejected.service.reject(
      user({ id: "owner_1", role: "MERCHANT", stellarAddress: PAYER }),
      "ref_1",
      "already refunded",
    );
    expect(rejected.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "refund.rejected",
        merchantId: MERCHANT_ID,
        entityType: "Refund",
        entityId: "ref_1",
        dedupeKey: "refund.rejected:ref_1",
        metadata: {
          refundId: "ref_1",
          paymentId: "pay_1",
          merchantId: MERCHANT_ID,
          amount: "500",
          reason: "already refunded",
        },
      }),
    });
  });
});
