import { describe, expect, it, vi } from "vitest";
import { applyProjection } from "./indexer";

describe("Indexer refund decision projection", () => {
  it("transitions APPROVED refund to EXECUTED on refund.approved and emits webhook", async () => {
    const refundRow = {
      id: "ref_1",
      paymentId: "pay_1",
      merchantId: "m_1",
      amount: 500n,
      reason: "damaged",
      decidedAt: new Date("2026-12-20T00:00:00Z"),
    };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      refund: {
        findMany: vi.fn(async () => [refundRow]),
        updateMany,
        count: vi.fn(async () => 1),
      },
    };
    const notify = vi.fn();
    const webhook = vi.fn();

    const applied = await applyProjection(
      tx as never,
      {
        type: "refund.approved",
        contractRefundId: "12",
        txHash: "tx_approve_1",
      } as never,
      notify,
      undefined,
      webhook,
    );

    expect(applied).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { contractRefundId: 12n, status: { in: ["PENDING", "APPROVED"] } },
      data: {
        status: "EXECUTED",
        txHash: "tx_approve_1",
        decidedAt: refundRow.decidedAt,
      },
    });
    expect(webhook).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "refund.approved",
        dedupeKey: "ref_1:tx_approve_1",
      }),
    );
  });

  it("transitions PENDING refund to REJECTED on refund.rejected and emits refund.rejected webhook", async () => {
    const refundRow = {
      id: "ref_2",
      paymentId: "pay_2",
      merchantId: "m_1",
      amount: 250n,
      reason: "not eligible",
      decidedAt: null,
    };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      refund: {
        findMany: vi.fn(async () => [refundRow]),
        updateMany,
        count: vi.fn(async () => 1),
      },
    };
    const notify = vi.fn();
    const webhook = vi.fn();

    const applied = await applyProjection(
      tx as never,
      {
        type: "refund.rejected",
        contractRefundId: "13",
        txHash: "tx_reject_1",
      } as never,
      notify,
      undefined,
      webhook,
    );

    expect(applied).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { contractRefundId: 13n, status: { in: ["PENDING", "APPROVED"] } },
      data: {
        status: "REJECTED",
        txHash: "tx_reject_1",
        decidedAt: expect.any(Date),
      },
    });
    expect(webhook).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "refund.rejected",
        dedupeKey: "ref_2:tx_reject_1",
        payload: expect.objectContaining({
          refundId: "ref_2",
          reason: "not eligible",
        }),
      }),
    );
  });
});
