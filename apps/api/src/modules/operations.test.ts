import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { ESCROW_MAX_RELEASE_HORIZON_MS } from "@wpay/types";
import { describe, expect, it, vi } from "vitest";
// Keep this unit suite independent of generated Prisma/Soroban runtime state.
vi.mock("../prisma.service", () => ({ PrismaService: class {} }));
vi.mock("../soroban.service", () => ({ SorobanService: class {} }));
vi.mock("../audit.service", () => ({ AuditService: class {} }));
vi.mock("../webhooks/webhooks.service", () => ({ WebhooksService: class {} }));
vi.mock("../webhooks/webhooks.controller", () => ({ WebhooksModule: class {} }));

import { EscrowsService } from "./operations";
import type { AuthUser } from "../common";
import type { PrismaService } from "../prisma.service";
import type { SorobanService } from "../soroban.service";
import type { AuditService } from "../audit.service";

const PAYER = `G${"A".repeat(55)}`;
const PAYEE = `G${"B".repeat(55)}`;
const ARBITER = `G${"C".repeat(55)}`;
const OUTSIDER = `G${"D".repeat(55)}`;
const TOKEN = `C${"E".repeat(55)}`;
const RELEASE_AT = new Date("2027-01-01T00:00:00.000Z");
const BEFORE = new Date(RELEASE_AT.getTime() - 1_000);
const AT = new Date(RELEASE_AT.getTime());
const AFTER = new Date(RELEASE_AT.getTime() + 1_000);

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: "u_outsider",
    email: "user@example.com",
    role: "USER",
    stellarAddress: OUTSIDER,
    scopedMerchantId: null,
    viaApiKey: false,
    ...overrides,
  };
}

const payer = user({ id: "u_payer", stellarAddress: PAYER });
const payee = user({ id: "u_payee", stellarAddress: PAYEE });
const arbiter = user({ id: "u_arbiter", stellarAddress: ARBITER });
const merchantOwner = user({ id: "u_owner", role: "MERCHANT", stellarAddress: null });
const operator = user({ id: "u_operator", role: "OPERATOR", stellarAddress: null });
const admin = user({ id: "u_admin", role: "ADMIN", stellarAddress: null });
const scopedKey = user({
  id: "u_key",
  stellarAddress: null,
  scopedMerchantId: "m_1",
  viaApiKey: true,
});

function escrowRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "esc_1",
    merchantId: "m_1",
    payerAddress: PAYER,
    payeeAddress: PAYEE,
    arbiterAddress: ARBITER,
    token: TOKEN,
    amount: 1_000n,
    releaseAt: RELEASE_AT,
    status: "FUNDED",
    contractEscrowId: 42n,
    createdAt: new Date("2026-12-17T00:00:00.000Z"),
    merchant: { id: "m_1", ownerUserId: "u_owner", status: "ACTIVE" },
    ...overrides,
  };
}

function build(row = escrowRow()) {
  const intent = { id: "intent_1" };
  const prisma = {
    merchant: {
      findUnique: vi.fn(async () => ({ id: "m_1", ownerUserId: "u_owner", status: "ACTIVE" })),
    },
    escrow: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "esc_new",
        contractEscrowId: null,
        createdAt: new Date(),
        ...data,
      })),
      findMany: vi.fn(async () => [row]),
      findUnique: vi.fn(async () => row),
    },
  };
  const soroban = {
    escrowIntent: vi.fn(async () => intent),
    releaseEscrowIntent: vi.fn(async () => intent),
    refundEscrowIntent: vi.fn(async () => intent),
    disputeEscrowIntent: vi.fn(async () => intent),
    resolveEscrowIntent: vi.fn(async () => intent),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const service = new EscrowsService(
    prisma as unknown as PrismaService,
    soroban as unknown as SorobanService,
    audit as unknown as AuditService,
  );
  return { service, prisma, soroban, audit, intent };
}

describe("EscrowsService participant visibility", () => {
  it("lists escrows for a recorded payer in addition to merchant ownership", async () => {
    const { service, prisma } = build();
    const result = await service.list(payer, {});
    expect(prisma.escrow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { merchant: { ownerUserId: "u_payer" } },
            {
              OR: [
                { payerAddress: PAYER },
                { payeeAddress: PAYER },
                { arbiterAddress: PAYER },
              ],
            },
          ],
        },
      }),
    );
    expect(result.items[0]?.viewerRoles).toEqual(["PAYER"]);
    expect(result.items[0]?.allowedActions).toEqual(["release", "refund", "dispute"]);
  });

  it("does not widen a merchant-scoped API key through participant access", async () => {
    const keyPayer = user({
      id: "u_key_payer",
      stellarAddress: PAYER,
      scopedMerchantId: "m_other",
      viaApiKey: true,
    });
    const { service, prisma } = build();
    await service.list(keyPayer, {});
    expect(prisma.escrow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { merchant: { id: "m_other" } },
            {
              OR: [
                { payerAddress: PAYER },
                { payeeAddress: PAYER },
                { arbiterAddress: PAYER },
              ],
              merchantId: "m_other",
            },
          ],
        },
      }),
    );
    await expect(service.get(keyPayer, "esc_1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("keeps staff list oversight unrestricted", async () => {
    const { service, prisma } = build();
    await service.list(operator, {});
    expect(prisma.escrow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
  });

  it.each([
    ["payer", payer, ["PAYER"]],
    ["payee", payee, ["PAYEE"]],
    ["arbiter", arbiter, ["ARBITER"]],
    ["merchant owner", merchantOwner, []],
    ["scoped API key", scopedKey, []],
    ["operator", operator, []],
    ["admin", admin, []],
  ])("lets the %s view an escrow", async (_name, viewer, viewerRoles) => {
    const { service } = build();
    const record = await service.get(viewer as AuthUser, "esc_1");
    expect(record.id).toBe("esc_1");
    expect(record.viewerRoles).toEqual(viewerRoles);
  });

  it("hides escrows from unrelated users and from participants of another escrow", async () => {
    const otherEscrow = escrowRow({
      id: "esc_2",
      payerAddress: `G${"H".repeat(55)}`,
      payeeAddress: `G${"F".repeat(55)}`,
      arbiterAddress: `G${"G".repeat(55)}`,
    });
    const { service } = build(otherEscrow);
    await expect(service.get(user(), "esc_2")).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.get(payer, "esc_2")).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.action(payer, "esc_2", "release", true, BEFORE)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("keeps merchant creation compatible", async () => {
    const { service, soroban, audit } = build();
    const actor = user({ id: "u_owner", role: "MERCHANT", stellarAddress: PAYER });
    const result = await service.create(actor, {
      merchantId: "m_1",
      payerAddress: PAYER,
      payeeAddress: PAYEE,
      arbiterAddress: ARBITER,
      token: TOKEN,
      amount: "1000",
      releaseAt: new Date(Date.now() + 60_000),
    });
    expect(result.escrow.viewerRoles).toEqual(["PAYER"]);
    expect(result.escrow.allowedActions).toEqual([]);
    expect(soroban.escrowIntent).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(
      actor,
      "escrow.created",
      "Escrow",
      "esc_new",
      { amount: "1000", payerAddress: PAYER },
    );
  });

  it("enforces escrow releaseAt in the future and within the horizon", async () => {
    const NOW = Date.parse("2026-12-18T00:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const input = {
      merchantId: "m_1",
      payerAddress: PAYER,
      payeeAddress: PAYEE,
      arbiterAddress: ARBITER,
      token: TOKEN,
      amount: "1000",
    };
    try {
      const { service, prisma, soroban } = build();
      for (const releaseAt of [
        new Date(0),
        new Date(NOW - 1),
        new Date(NOW),
      ]) {
        await expect(
          service.create(merchantOwner, { ...input, releaseAt }),
        ).rejects.toThrow(new BadRequestException("releaseAt must be in the future"));
      }
      await expect(
        service.create(merchantOwner, {
          ...input,
          releaseAt: new Date(NOW + ESCROW_MAX_RELEASE_HORIZON_MS + 1),
        }),
      ).rejects.toThrow(new BadRequestException("releaseAt must be no more than 365 days in the future"));
      expect(prisma.escrow.create).not.toHaveBeenCalled();
      expect(soroban.escrowIntent).not.toHaveBeenCalled();

      // The exact horizon and an ordinary near-future value are accepted.
      const boundary = build();
      await boundary.service.create(merchantOwner, {
        ...input,
        releaseAt: new Date(NOW + ESCROW_MAX_RELEASE_HORIZON_MS),
      });
      expect(boundary.soroban.escrowIntent).toHaveBeenCalledWith(
        expect.objectContaining({ releaseAt: Math.floor((NOW + ESCROW_MAX_RELEASE_HORIZON_MS) / 1000) }),
      );
      const near = build();
      await near.service.create(merchantOwner, {
        ...input,
        releaseAt: new Date(NOW + 60_000),
      });
      expect(near.prisma.escrow.create).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("EscrowsService action authorization", () => {
  it.each([
    ["payer releases before releaseAt", payer, "release", BEFORE, "releaseEscrowIntent", PAYER],
    ["arbiter releases before releaseAt", arbiter, "release", BEFORE, "releaseEscrowIntent", ARBITER],
    ["payee claims at releaseAt", payee, "release", AT, "releaseEscrowIntent", PAYEE],
    ["payer refunds before releaseAt", payer, "refund", BEFORE, "refundEscrowIntent", PAYER],
    ["arbiter refunds after releaseAt", arbiter, "refund", AFTER, "refundEscrowIntent", ARBITER],
    ["payer disputes", payer, "dispute", BEFORE, "disputeEscrowIntent", PAYER],
    ["payee disputes", payee, "dispute", AFTER, "disputeEscrowIntent", PAYEE],
  ] as const)("%s", async (_name, actor, action, now, method, caller) => {
    const { service, soroban, audit } = build();
    await service.action(actor, "esc_1", action, true, now);
    expect(soroban[method]).toHaveBeenCalledWith(caller, 42n);
    expect(audit.record).toHaveBeenCalledWith(
      actor,
      `escrow.${action}`,
      "Escrow",
      "esc_1",
      expect.objectContaining({ action, callerAddress: caller }),
    );
  });

  it.each([
    ["payee release before releaseAt", payee, "release", BEFORE, ConflictException],
    ["payer refund at releaseAt", payer, "refund", AT, ConflictException],
    ["payee refund", payee, "refund", BEFORE, ForbiddenException],
    ["arbiter dispute", arbiter, "dispute", BEFORE, ForbiddenException],
    ["merchant owner without a recorded role", merchantOwner, "release", BEFORE, BadRequestException],
    ["scoped API key without a recorded role", scopedKey, "release", BEFORE, BadRequestException],
    ["staff without a linked wallet", operator, "release", BEFORE, BadRequestException],
  ] as const)("rejects %s without building an intent", async (_name, actor, action, now, error) => {
    const { service, soroban } = build();
    await expect(service.action(actor, "esc_1", action, true, now)).rejects.toBeInstanceOf(error);
    expect(soroban.releaseEscrowIntent).not.toHaveBeenCalled();
    expect(soroban.refundEscrowIntent).not.toHaveBeenCalled();
    expect(soroban.disputeEscrowIntent).not.toHaveBeenCalled();
  });

  it("lets the recorded arbiter resolve a dispute", async () => {
    const { service, soroban, audit } = build(escrowRow({ status: "DISPUTED" }));
    await service.action(arbiter, "esc_1", "resolve", false, AFTER);
    expect(soroban.resolveEscrowIntent).toHaveBeenCalledWith(ARBITER, 42n, false);
    expect(audit.record).toHaveBeenCalledWith(
      arbiter,
      "escrow.resolve",
      "Escrow",
      "esc_1",
      expect.objectContaining({ actorRole: "ARBITER", callerAddress: ARBITER, resolveToPayee: false }),
    );
  });

  it("does not substitute the recorded arbiter wallet for staff", async () => {
    const { service, soroban, audit } = build(escrowRow({ status: "DISPUTED" }));
    await expect(
      service.action(user({ ...operator, stellarAddress: OUTSIDER }), "esc_1", "resolve", true, AFTER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(soroban.resolveEscrowIntent).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it.each([
    ["payer resolving", payer, "DISPUTED", ForbiddenException],
    ["payee resolving", payee, "DISPUTED", ForbiddenException],
    ["merchant owner resolving", merchantOwner, "DISPUTED", BadRequestException],
    ["arbiter resolving a funded escrow", arbiter, "FUNDED", ConflictException],
    ["payer releasing a disputed escrow", payer, "DISPUTED", ConflictException],
    ["payer releasing a released escrow", payer, "RELEASED", ConflictException],
  ] as const)("rejects %s", async (_name, actor, status, error) => {
    const { service, soroban } = build(escrowRow({ status }));
    const action = _name.includes("releasing") ? "release" : "resolve";
    await expect(service.action(actor, "esc_1", action, true, BEFORE)).rejects.toBeInstanceOf(error);
    expect(soroban.releaseEscrowIntent).not.toHaveBeenCalled();
    expect(soroban.resolveEscrowIntent).not.toHaveBeenCalled();
  });
});

describe("Operations controller delegation", () => {
  it("delegates escrow refund, dispute, resolve, and subscription top-up routes", async () => {
    const { EscrowsController, SubscriptionsController } = await import("./operations");
    const escrows = {
      action: vi.fn(async () => ({ xdr: "x" })),
    };
    const escrowController = new EscrowsController(escrows as never);
    await escrowController.refund(payer, "esc_1");
    await escrowController.dispute(payer, "esc_1");
    await escrowController.resolve(arbiter, "esc_1", { releaseToPayee: false });
    expect(escrows.action).toHaveBeenNthCalledWith(1, payer, "esc_1", "refund");
    expect(escrows.action).toHaveBeenNthCalledWith(2, payer, "esc_1", "dispute");
    expect(escrows.action).toHaveBeenNthCalledWith(3, arbiter, "esc_1", "resolve", false);

    const subscriptions = { topUp: vi.fn(async () => ({ subscription: {}, transaction: {} })) };
    const subscriptionController = new SubscriptionsController(subscriptions as never);
    await subscriptionController.topUp(payer, "sub_1", { cycles: 2 });
    expect(subscriptions.topUp).toHaveBeenCalledWith(payer, "sub_1", { cycles: 2 });

    const { RefundsController } = await import("./operations");
    const refunds = { rejectIntent: vi.fn(async () => ({ refund: {}, transaction: {} })) };
    const refundController = new RefundsController(refunds as never);
    await refundController.rejectIntent(arbiter, "ref_1", { reason: "duplicate" });
    await refundController.rejectIntent(arbiter, "ref_1", {});
    expect(refunds.rejectIntent).toHaveBeenNthCalledWith(1, arbiter, "ref_1", "duplicate");
    expect(refunds.rejectIntent).toHaveBeenNthCalledWith(2, arbiter, "ref_1", "no reason given");
  });
});
