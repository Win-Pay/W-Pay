import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  CreateEscrowSchema,
  CreatePlanSchema,
  EscrowListQuerySchema,
  EscrowResolveSchema,
  escrowReleaseAtError,
  RefundListQuerySchema,
  RejectRefundSchema,
  RequestRefundSchema,
  SubscribeSchema,
  SubscriptionListQuerySchema,
  SubscriptionPlanListQuerySchema,
  TopUpSubscriptionSchema,
  type CreateEscrowInput,
  type EscrowAction,
  type EscrowListQuery,
  type EscrowParticipantRole,
  type EscrowResolveInput,
  type CreatePlanInput,
  type EscrowRecord,
  type RefundRecord,
  type RejectRefundInput,
  type RefundListQuery,
  type RequestRefundInput,
  type SubscribeInput,
  type TopUpSubscriptionInput,
  type SubscriptionPlanRecord,
  type SubscriptionListQuery,
  type SubscriptionPlanListQuery,
  type SubscriptionRecord,
  type TransactionIntent,
} from "@wpay/types";
import { clampPageSize } from "@wpay/config";
import { encodeCursor } from "@wpay/shared";
import { createNotification, Prisma } from "@wpay/database";
import { PrismaService } from "../prisma.service";
import { SorobanService } from "../soroban.service";
import { AuditService } from "../audit.service";
import {
  CurrentUser,
  ZodPipe,
  assertMerchantActive,
  canAccessMerchant,
  pageCursor,
  requireMerchantAccess,
  requireStellarAddress,
  requireSubscriberOwnership,
  requireWalletAddress,
  type AuthUser,
} from "../common";
import { ApiRoute } from "../openapi";
import { runIdempotent } from "../idempotency";

/* ------------------------------------------------------------------ */
/* Escrows                                                             */
/* ------------------------------------------------------------------ */

type EscrowRow = {
  id: string;
  merchantId: string;
  payerAddress: string;
  payeeAddress: string;
  arbiterAddress: string;
  token: string;
  amount: bigint;
  releaseAt: Date;
  status: string;
  contractEscrowId: bigint | null;
  createdAt: Date;
};

function escrowParticipantRoles(
  user: Pick<AuthUser, "stellarAddress">,
  row: Pick<EscrowRow, "payerAddress" | "payeeAddress" | "arbiterAddress">,
): EscrowParticipantRole[] {
  if (!user.stellarAddress) return [];
  const roles: EscrowParticipantRole[] = [];
  if (user.stellarAddress === row.payerAddress) roles.push("PAYER");
  if (user.stellarAddress === row.payeeAddress) roles.push("PAYEE");
  if (user.stellarAddress === row.arbiterAddress) roles.push("ARBITER");
  return roles;
}

function isStaff(user: Pick<AuthUser, "role">): boolean {
  return user.role === "ADMIN" || user.role === "OPERATOR";
}

/**
 * A scoped API key must not widen into participant access for another
 * merchant, even when the key owner's wallet is recorded on that escrow.
 * Staff retain their existing cross-merchant oversight.
 */
function hasParticipantAccess(
  user: AuthUser,
  row: EscrowRow & { merchant: { id: string; ownerUserId: string | null } },
): boolean {
  if (escrowParticipantRoles(user, row).length === 0) return false;
  if (isStaff(user)) return true;
  return !(
    user.viaApiKey &&
    user.scopedMerchantId !== null &&
    user.scopedMerchantId !== row.merchantId
  );
}

function canViewEscrow(
  user: AuthUser,
  row: EscrowRow & { merchant: { id: string; ownerUserId: string | null } },
): boolean {
  return canAccessMerchant(user, row.merchant) || hasParticipantAccess(user, row);
}

/**
 * Mirrors EscrowManager: payer/arbiter release at any time, payee claims at
 * or after releaseAt, payer refunds before releaseAt, arbiter refunds at any
 * time, payer/payee dispute, and the recorded arbiter resolves a dispute.
 */
function allowedEscrowActions(
  user: AuthUser,
  row: EscrowRow,
  now: Date = new Date(),
): EscrowAction[] {
  if (!row.contractEscrowId) return [];
  const roles = escrowParticipantRoles(user, row);
  const actions: EscrowAction[] = [];
  if (row.status === "FUNDED") {
    if (
      roles.includes("PAYER") ||
      roles.includes("ARBITER") ||
      (roles.includes("PAYEE") && now.getTime() >= row.releaseAt.getTime())
    ) {
      actions.push("release");
    }
    if (
      roles.includes("ARBITER") ||
      (roles.includes("PAYER") && now.getTime() < row.releaseAt.getTime())
    ) {
      actions.push("refund");
    }
    if (roles.includes("PAYER") || roles.includes("PAYEE")) actions.push("dispute");
  }
  if (row.status === "DISPUTED" && roles.includes("ARBITER")) {
    actions.push("resolve");
  }
  return actions;
}

function toEscrow(user: AuthUser, row: EscrowRow): EscrowRecord {
  return {
    id: row.id,
    merchantId: row.merchantId,
    payerAddress: row.payerAddress,
    payeeAddress: row.payeeAddress,
    arbiterAddress: row.arbiterAddress,
    token: row.token,
    amount: row.amount.toString(),
    releaseAt: row.releaseAt.toISOString(),
    status: row.status as EscrowRecord["status"],
    contractEscrowId: row.contractEscrowId?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
    viewerRoles: escrowParticipantRoles(user, row),
    allowedActions: allowedEscrowActions(user, row),
  };
}

@Injectable()
export class EscrowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
  ) {}

  async create(
    user: AuthUser,
    input: CreateEscrowInput,
    idempotencyKey?: string,
  ): Promise<{ escrow: EscrowRecord; transaction: TransactionIntent | null }> {
    return runIdempotent(this.prisma, {
      scope: `escrow.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const merchant = await this.prisma.merchant.findUnique({ where: { id: input.merchantId } });
        if (!merchant) throw new NotFoundException("merchant not found");
        requireMerchantAccess(user, merchant);
        assertMerchantActive(merchant, "create escrows");
        const releaseAtError = escrowReleaseAtError(input.releaseAt);
        if (releaseAtError) {
          throw new BadRequestException(releaseAtError);
        }
        // Build the wallet intent before inserting anything: an unconfigured
        // contract, missing signer or simulation failure must not leave a
        // CREATED escrow that the customer can never fund.
        const transaction = await this.soroban.escrowIntent({
          payer: input.payerAddress,
          payee: input.payeeAddress,
          arbiter: input.arbiterAddress,
          token: input.token,
          amount: BigInt(input.amount),
          releaseAt: Math.floor(input.releaseAt.getTime() / 1000),
        });
        if (!transaction) {
          throw new ServiceUnavailableException("unable to build escrow transaction intent");
        }
        const row = await this.prisma.escrow.create({
          data: {
            merchantId: merchant.id,
            payerAddress: input.payerAddress,
            payeeAddress: input.payeeAddress,
            arbiterAddress: input.arbiterAddress,
            token: input.token,
            amount: BigInt(input.amount),
            releaseAt: input.releaseAt,
            // Pending until the indexer observes escrow.created and marks FUNDED.
            status: "CREATED",
          },
        });
        await this.audit.record(user, "escrow.created", "Escrow", row.id, {
          amount: input.amount,
          payerAddress: input.payerAddress,
        });
        return { escrow: toEscrow(user, row), transaction };
      },
    });
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; status?: string; limit?: number; cursor?: string },
  ): Promise<{ items: EscrowRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const staff = isStaff(user);
    const merchantScope = user.viaApiKey && user.scopedMerchantId
      ? { merchant: { id: user.scopedMerchantId } }
      : { merchant: { ownerUserId: user.id } };
    const participantScope = user.stellarAddress
      ? {
          OR: [
            { payerAddress: user.stellarAddress },
            { payeeAddress: user.stellarAddress },
            { arbiterAddress: user.stellarAddress },
          ],
          // Participant access must not widen a merchant-scoped API key.
          ...(user.viaApiKey && user.scopedMerchantId
            ? { merchantId: user.scopedMerchantId }
            : {}),
        }
      : null;
    const rows = await this.prisma.escrow.findMany({
      where: {
        ...(query.merchantId ? { merchantId: query.merchantId } : {}),
        ...(query.status ? { status: query.status as EscrowRecord["status"] } : {}),
        ...(staff
          ? {}
          : { OR: participantScope ? [merchantScope, participantScope] : [merchantScope] }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map((row) => toEscrow(user, row));
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async get(user: AuthUser, id: string): Promise<EscrowRecord> {
    const row = await this.prisma.escrow.findUnique({ where: { id }, include: { merchant: true } });
    // Unrelated callers get the same response as a missing escrow so they
    // cannot infer that another party's escrow exists.
    if (!row || !canViewEscrow(user, row)) throw new NotFoundException("escrow not found");
    return toEscrow(user, row);
  }

  /** Builds the wallet-signed action for an escrow transition. */
  async action(
    user: AuthUser,
    id: string,
    action: EscrowAction,
    resolveToPayee = true,
    now: Date = new Date(),
  ): Promise<TransactionIntent> {
    const row = await this.prisma.escrow.findUnique({ where: { id }, include: { merchant: true } });
    if (!row || !canViewEscrow(user, row)) throw new NotFoundException("escrow not found");
    if (!row.contractEscrowId) throw new ConflictException("escrow has no on-chain id");
    const { caller, actorRole } = this.authorizeAction(user, row, action, now);
    const intent =
      action === "release"
        ? await this.soroban.releaseEscrowIntent(caller, row.contractEscrowId)
        : action === "refund"
          ? await this.soroban.refundEscrowIntent(caller, row.contractEscrowId)
          : action === "dispute"
            ? await this.soroban.disputeEscrowIntent(caller, row.contractEscrowId)
            : await this.soroban.resolveEscrowIntent(caller, row.contractEscrowId, resolveToPayee);
    if (!intent) throw new ConflictException("unable to build escrow transaction");
    await this.audit.record(user, `escrow.${action}`, "Escrow", id, {
      action,
      actorRole,
      callerAddress: caller,
      ...(action === "resolve" ? { resolveToPayee } : {}),
    });
    return intent;
  }

  private authorizeAction(
    user: AuthUser,
    row: EscrowRow,
    action: EscrowAction,
    now: Date,
  ): { caller: string; actorRole: EscrowParticipantRole } {
    const roles = escrowParticipantRoles(user, row);
    const caller = requireStellarAddress(user);
    if (action === "resolve") {
      if (row.status !== "DISPUTED") {
        throw new ConflictException("only a disputed escrow can be resolved");
      }
      if (roles.includes("ARBITER")) return { caller, actorRole: "ARBITER" };
      throw new ForbiddenException("only the recorded arbiter can resolve this escrow");
    }

    if (row.status !== "FUNDED") {
      throw new ConflictException(`only a funded escrow can be ${action === "release" ? "released" : action === "refund" ? "refunded" : "disputed"}`);
    }
    if (!caller) {
      throw new ForbiddenException("a linked wallet recorded on this escrow is required");
    }
    if (action === "release") {
      if (roles.includes("PAYER")) return { caller, actorRole: "PAYER" };
      if (roles.includes("ARBITER")) return { caller, actorRole: "ARBITER" };
      if (roles.includes("PAYEE")) {
        if (now.getTime() >= row.releaseAt.getTime()) return { caller, actorRole: "PAYEE" };
        throw new ConflictException("payee can claim only at or after releaseAt");
      }
      throw new ForbiddenException("only the payer, arbiter, or payee after releaseAt can release this escrow");
    }
    if (action === "refund") {
      if (roles.includes("ARBITER")) return { caller, actorRole: "ARBITER" };
      if (roles.includes("PAYER")) {
        if (now.getTime() < row.releaseAt.getTime()) return { caller, actorRole: "PAYER" };
        throw new ConflictException("payer can refund only before releaseAt; after that only the arbiter can refund");
      }
      throw new ForbiddenException("only the payer before releaseAt or the arbiter can refund this escrow");
    }
    if (roles.includes("PAYER")) return { caller, actorRole: "PAYER" };
    if (roles.includes("PAYEE")) return { caller, actorRole: "PAYEE" };
    throw new ForbiddenException("only the payer or payee can dispute this escrow");
  }
}

@ApiTags("escrows")
@Controller("escrows")
export class EscrowsController {
  constructor(private readonly escrows: EscrowsService) {}

  @ApiRoute({"summary":"Create an escrow","description":"The authenticated linked wallet must match payerAddress; no escrow is created when the transaction intent cannot be built.","body":"CreateEscrowInput","status":201,"response":"EscrowRecord","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,403,404,409,503]})
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(CreateEscrowSchema)) input: CreateEscrowInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.escrows.create(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List escrows","query":[{"name":"merchantId","description":"Merchant filter"},{"name":"status","description":"Escrow status filter","schema":{"type":"string","enum":["CREATED","FUNDED","RELEASED","REFUNDED","DISPUTED","RESOLVED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"EscrowPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(EscrowListQuerySchema)) query: EscrowListQuery,
  ) {
    return this.escrows.list(user, query);
  }

  @ApiRoute({"summary":"Get an escrow by id","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"EscrowRecord","errors":[404]})
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.escrows.get(user, id);
  }

  @ApiRoute({"summary":"Build an escrow release intent","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"TransactionIntent","errors":[403,404,409,503]})
  @Post(":id/release")
  release(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.escrows.action(user, id, "release");
  }

  @ApiRoute({"summary":"Build an escrow refund intent","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"TransactionIntent","errors":[403,404,409,503]})
  @Post(":id/refund")
  refund(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.escrows.action(user, id, "refund");
  }

  @ApiRoute({"summary":"Build an escrow dispute intent","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"TransactionIntent","errors":[403,404,409,503]})
  @Post(":id/dispute")
  dispute(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.escrows.action(user, id, "dispute");
  }

  @ApiRoute({"summary":"Build an escrow dispute resolution intent","description":"Only the authenticated wallet of the recorded arbiter can resolve a dispute.","params":[{"name":"id","description":"Resource identifier"}],"body":"EscrowResolveInput","status":201,"response":"TransactionIntent","errors":[400,403,404,409,503]})
  @Post(":id/resolve")
  resolve(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(EscrowResolveSchema)) body: EscrowResolveInput,
  ) {
    return this.escrows.action(user, id, "resolve", body.releaseToPayee ?? true);
  }
}

/* ------------------------------------------------------------------ */
/* Refunds                                                             */
/* ------------------------------------------------------------------ */

type RefundRow = {
  id: string;
  paymentId: string;
  merchantId: string;
  payerAddress: string;
  amount: bigint;
  reason: string;
  status: string;
  contractRefundId: bigint | null;
  txHash: string | null;
  createdAt: Date;
  decidedAt: Date | null;
};

/**
 * Refund access rule: staff see every refund, merchant owners and scoped API
 * keys see refunds of merchants they can access, and a JWT-authenticated
 * wallet sees refunds paid from its own address. API-key callers never gain
 * payer visibility outside their merchant scope.
 */
export function canAccessRefund(
  user: AuthUser,
  refund: Pick<RefundRow, "payerAddress">,
  merchant: { id: string; ownerUserId: string | null },
): boolean {
  if (canAccessMerchant(user, merchant)) return true;
  return (
    !user.viaApiKey && user.stellarAddress !== null && user.stellarAddress === refund.payerAddress
  );
}

/** Prisma filter that limits a non-staff refund list to the caller's scope. */
export function refundListScope(user: AuthUser): Prisma.RefundWhereInput {
  const staff = user.role === "ADMIN" || user.role === "OPERATOR";
  if (staff) return {};
  if (user.viaApiKey) {
    return user.scopedMerchantId
      ? { merchantId: user.scopedMerchantId }
      : { merchant: { ownerUserId: user.id } };
  }
  const scopes: Prisma.RefundWhereInput[] = [{ merchant: { ownerUserId: user.id } }];
  if (user.stellarAddress) {
    scopes.push({ payerAddress: user.stellarAddress });
  }
  return { OR: scopes };
}

function toRefund(row: RefundRow, token: string): RefundRecord {
  return {
    id: row.id,
    paymentId: row.paymentId,
    merchantId: row.merchantId,
    payerAddress: row.payerAddress,
    token,
    amount: row.amount.toString(),
    reason: row.reason,
    status: row.status as RefundRecord["status"],
    contractRefundId: row.contractRefundId?.toString() ?? null,
    txHash: row.txHash,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
  };
}

const REFUNDABLE_PAYMENT_STATUSES = new Set(["SETTLED", "PARTIALLY_REFUNDED"]);

@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
  ) {}

  private async remainingRefundable(
    db: {
      refund?: {
        aggregate?: (args: {
          where: Record<string, unknown>;
          _sum: { amount: true };
        }) => Promise<{ _sum: { amount: bigint | null } }>;
      };
    },
    payment: { id: string; status?: string; net: bigint; refunded: bigint },
    excludeRefundId?: string,
  ): Promise<bigint> {
    const status = payment.status ?? "SETTLED";
    if (!REFUNDABLE_PAYMENT_STATUSES.has(status)) {
      throw new ConflictException({
        statusCode: 409,
        code: "PAYMENT_NOT_REFUNDABLE",
        message: `payment in status ${status} cannot be refunded`,
      });
    }
    const reserved =
      typeof db.refund?.aggregate === "function"
        ? ((
            await db.refund.aggregate({
              where: {
                paymentId: payment.id,
                status: { in: ["PENDING", "APPROVED"] },
                ...(excludeRefundId ? { id: { not: excludeRefundId } } : {}),
              },
              _sum: { amount: true },
            })
          )._sum.amount ?? 0n)
        : 0n;
    const remaining = payment.net - payment.refunded - reserved;
    return remaining > 0n ? remaining : 0n;
  }

  async request(
    user: AuthUser,
    input: RequestRefundInput,
    idempotencyKey?: string,
  ): Promise<RefundRecord> {
    return runIdempotent(this.prisma, {
      scope: `refund.request:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const executeRequest = async (tx: {
          $queryRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
          payment: PrismaService["payment"];
          refund: PrismaService["refund"];
        }) => {
          if (typeof tx.$queryRaw === "function") {
            await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${input.paymentId} FOR UPDATE`;
          }
          const payment = await tx.payment.findUnique({
            where: { id: input.paymentId },
            include: { merchant: true },
          });
          if (!payment) throw new NotFoundException("payment not found");
          const isPayer =
            user.stellarAddress !== null && payment.payerAddress === user.stellarAddress;
          if (!isPayer) requireMerchantAccess(user, payment.merchant);
          const remaining = await this.remainingRefundable(tx, payment);
          if (BigInt(input.amount) > remaining) {
            throw new BadRequestException({
              statusCode: 400,
              code: "REFUND_EXCEEDS_REMAINING",
              message: "refund exceeds the merchant's remaining refundable net proceeds",
            });
          }
          const row = await tx.refund.create({
            data: {
              paymentId: payment.id,
              merchantId: payment.merchantId,
              payerAddress: payment.payerAddress,
              amount: BigInt(input.amount),
              reason: input.reason,
              status: "PENDING",
            },
          });
          return { row, token: payment.token };
        };

        const { row, token } =
          typeof (this.prisma as unknown as { $transaction?: unknown }).$transaction === "function"
            ? await this.prisma.$transaction((tx) => executeRequest(tx as never))
            : await executeRequest(this.prisma as never);

        await this.audit.record(user, "refund.requested", "Refund", row.id, { amount: input.amount });
        await createNotification(this.prisma, {
          type: "refund.requested",
          title: "Refund requested",
          body: `A refund of ${row.amount.toString()} was requested for payment ${row.paymentId}.`,
          merchantId: row.merchantId,
          entityType: "Refund",
          entityId: row.id,
          metadata: {
            refundId: row.id,
            paymentId: row.paymentId,
            merchantId: row.merchantId,
            amount: row.amount.toString(),
            reason: row.reason,
          },
          dedupeKey: `refund.requested:${row.id}`,
        });
        return toRefund(row, token);
      },
    });
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; status?: string; limit?: number; cursor?: string },
  ): Promise<{ items: RefundRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const rows = await this.prisma.refund.findMany({
      where: {
        AND: [
          ...(query.merchantId ? [{ merchantId: query.merchantId }] : []),
          ...(query.status ? [{ status: query.status as RefundRecord["status"] }] : []),
          refundListScope(user),
        ],
      },
      include: { payment: { select: { token: true } } },
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map((row) => toRefund(row, row.payment.token));
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async get(user: AuthUser, id: string): Promise<RefundRecord> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { merchant: true, payment: { select: { token: true } } },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (!canAccessRefund(user, row, row.merchant)) {
      throw new ForbiddenException("refund access denied");
    }
    return toRefund(row, row.payment.token);
  }

  /**
   * Builds the RefundManager.request transaction. Only the payer can sign it,
   * and only after the underlying payment has an on-chain id.
   */
  async requestIntent(user: AuthUser, id: string): Promise<TransactionIntent> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { payment: true },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (row.status !== "PENDING") throw new ConflictException("refund is already decided");
    if (row.contractRefundId) throw new ConflictException("refund is already on chain");
    if (!row.payment.contractPaymentId) {
      throw new ConflictException("payment has no on-chain id");
    }
    if (user.stellarAddress !== row.payerAddress) {
      throw new ConflictException("only the refund payer can request it on chain");
    }
    const intent = await this.soroban.requestRefundIntent({
      payer: row.payerAddress,
      paymentId: row.payment.contractPaymentId,
      amount: row.amount,
      reason: row.reason,
    });
    if (!intent) throw new ConflictException("unable to build refund request");
    await this.audit.record(user, "refund.request_intent", "Refund", id, {});
    return intent;
  }

  /**
   * Records approval and returns the on-chain approval intent when linked.
   * Idempotent for APPROVED refunds whose on-chain execution has not yet
   * settled; terminal EXECUTED and REJECTED refunds fail with 409.
   */
  async approve(
    user: AuthUser,
    id: string,
  ): Promise<{ refund: RefundRecord; transaction: TransactionIntent | null }> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { merchant: true, payment: true },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (row.status === "EXECUTED") {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_ALREADY_EXECUTED",
        message: "refund has already been executed on chain",
      });
    }
    if (row.status === "REJECTED") {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_ALREADY_REJECTED",
        message: "refund is already rejected",
      });
    }
    requireMerchantAccess(user, row.merchant);
    this.assertSettlementApprover(user, row.merchant.settlementAddress);

    const remaining = await this.remainingRefundable(this.prisma, row.payment, row.id);
    if (row.amount > remaining) {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_EXCEEDS_REMAINING",
        message: "refund exceeds the remaining refundable net proceeds",
      });
    }

    // Refund ids are assigned by the RefundManager contract; the indexer links
    // them back to this record. Without that link there is nothing to sign and
    // no transaction is fabricated.
    const transaction = row.contractRefundId
      ? await this.soroban.approveRefundIntent(
          row.merchant.settlementAddress,
          row.contractRefundId,
        )
      : null;
    if (row.contractRefundId && !transaction) {
      throw new ConflictException("unable to build the on-chain refund approval");
    }

    if (row.status === "APPROVED") {
      return { refund: toRefund(row, row.payment.token), transaction };
    }

    const updated = await this.prisma.refund.update({
      where: { id },
      data: { status: "APPROVED", decidedAt: new Date() },
    });
    await this.audit.record(user, "refund.approved", "Refund", id, {});
    await createNotification(this.prisma, {
      type: "refund.approved",
      title: "Refund approved",
      body: `A refund of ${row.amount.toString()} for payment ${row.paymentId} was approved.`,
      merchantId: row.merchantId,
      entityType: "Refund",
      entityId: id,
      metadata: {
        refundId: id,
        paymentId: row.paymentId,
        merchantId: row.merchantId,
        amount: row.amount.toString(),
        reason: row.reason,
      },
      dedupeKey: `refund.approved:${id}`,
    });
    return { refund: toRefund(updated, row.payment.token), transaction };
  }

  /**
   * Returns the approval transaction for a refund that was approved before the
   * indexer linked its on-chain id, so the settlement wallet can sign it once
   * the link exists without deciding the refund again.
   */
  async approveTransaction(
    user: AuthUser,
    id: string,
  ): Promise<{ refund: RefundRecord; transaction: TransactionIntent }> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { merchant: true, payment: true },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (row.status === "EXECUTED") {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_ALREADY_EXECUTED",
        message: "refund has already been executed on chain",
      });
    }
    if (row.status !== "APPROVED") {
      throw new ConflictException("only an approved refund can be signed on chain");
    }
    requireMerchantAccess(user, row.merchant);
    this.assertSettlementApprover(user, row.merchant.settlementAddress);
    if (!row.contractRefundId) {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_NOT_LINKED",
        message: "the on-chain refund id is not indexed yet; retry after the indexer catches up",
      });
    }
    const remaining = await this.remainingRefundable(this.prisma, row.payment, row.id);
    if (row.amount > remaining) {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_EXCEEDS_REMAINING",
        message: "refund exceeds the remaining refundable net proceeds",
      });
    }
    const transaction = await this.soroban.approveRefundIntent(
      row.merchant.settlementAddress,
      row.contractRefundId,
    );
    if (!transaction) {
      throw new ConflictException("unable to build the on-chain refund approval");
    }
    await this.audit.record(user, "refund.approve_intent", "Refund", id, {
      contractRefundId: row.contractRefundId.toString(),
    });
    return { refund: toRefund(row, row.payment.token), transaction };
  }

  private assertSettlementApprover(user: AuthUser, settlementAddress: string): void {
    requireWalletAddress(
      user,
      settlementAddress,
      "only the settlement wallet can approve this refund",
    );
  }

  async reject(user: AuthUser, id: string, reason: string): Promise<RefundRecord> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { merchant: true, payment: { select: { token: true } } },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (row.status === "EXECUTED") {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_ALREADY_EXECUTED",
        message: "refund has already been executed on chain",
      });
    }
    if (row.status !== "PENDING") throw new ConflictException("refund is already decided");
    requireMerchantAccess(user, row.merchant);
    const updated = await this.prisma.refund.update({
      where: { id },
      data: { status: "REJECTED", decidedAt: new Date() },
    });
    await this.audit.record(user, "refund.rejected", "Refund", id, { reason });
    await createNotification(this.prisma, {
      type: "refund.rejected",
      title: "Refund rejected",
      body: `A refund of ${row.amount.toString()} for payment ${row.paymentId} was rejected.`,
      merchantId: row.merchantId,
      entityType: "Refund",
      entityId: id,
      metadata: {
        refundId: id,
        paymentId: row.paymentId,
        merchantId: row.merchantId,
        amount: row.amount.toString(),
        reason,
      },
      dedupeKey: `refund.rejected:${id}`,
    });
    return toRefund(updated, row.payment.token);
  }

  /**
   * Builds the RefundManager.reject transaction when the refund has an
   * on-chain id, allowing the settlement wallet to record rejection on chain.
   */
  async rejectIntent(
    user: AuthUser,
    id: string,
    reason: string,
  ): Promise<{ refund: RefundRecord; transaction: TransactionIntent }> {
    const row = await this.prisma.refund.findUnique({
      where: { id },
      include: { merchant: true, payment: { select: { token: true } } },
    });
    if (!row) throw new NotFoundException("refund not found");
    if (row.status === "EXECUTED") {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_ALREADY_EXECUTED",
        message: "refund has already been executed on chain",
      });
    }
    if (row.status === "APPROVED") {
      throw new ConflictException("approved refund cannot be rejected on chain");
    }
    requireMerchantAccess(user, row.merchant);
    this.assertSettlementApprover(user, row.merchant.settlementAddress);
    if (!row.contractRefundId) {
      throw new ConflictException({
        statusCode: 409,
        code: "REFUND_NOT_LINKED",
        message: "the on-chain refund id is not indexed yet; retry after the indexer catches up",
      });
    }
    const transaction = await this.soroban.rejectRefundIntent(
      row.merchant.settlementAddress,
      row.contractRefundId,
      reason,
    );
    if (!transaction) {
      throw new ConflictException("unable to build the on-chain refund rejection");
    }
    await this.audit.record(user, "refund.reject_intent", "Refund", id, {
      contractRefundId: row.contractRefundId.toString(),
      reason,
    });
    return { refund: toRefund(row, row.payment.token), transaction };
  }
}

@ApiTags("refunds")
@Controller("refunds")
export class RefundsController {
  constructor(private readonly refunds: RefundsService) {}

  @ApiRoute({"summary":"Request a refund","body":"RequestRefundInput","status":201,"response":"RefundRecord","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,404,409,503]})
  @Post()
  request(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(RequestRefundSchema)) input: RequestRefundInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.refunds.request(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List refunds","query":[{"name":"merchantId","description":"Merchant filter"},{"name":"status","description":"Refund status filter","schema":{"type":"string","enum":["PENDING","APPROVED","EXECUTED","REJECTED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"RefundPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(RefundListQuerySchema)) query: RefundListQuery,
  ) {
    return this.refunds.list(user, query);
  }

  @ApiRoute({"summary":"Get an escrow by id","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"EscrowRecord","errors":[404]})
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.refunds.get(user, id);
  }

  @ApiRoute({"summary":"Build the refund request intent","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"TransactionIntent","errors":[403,404,409,503]})
  @Post(":id/intent")
  requestIntent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.refunds.requestIntent(user, id);
  }

  @ApiRoute({"summary":"Approve a refund","description":"Marks a pending refund approved and returns the on-chain approval transaction when the contract refund id is linked.","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"RefundApprovalResponse","errors":[403,404,409,503]})
  @Post(":id/approve")
  approve(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.refunds.approve(user, id);
  }

  @ApiRoute({"summary":"Build the refund approval transaction","description":"Returns the approval transaction for an already-approved refund after its contract id is indexed.","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"RefundApprovalResponse","errors":[403,404,409,503]})
  @Post(":id/approve-transaction")
  approveTransaction(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.refunds.approveTransaction(user, id);
  }

  @ApiRoute({"summary":"Reject a refund","params":[{"name":"id","description":"Resource identifier"}],"body":"RejectRefundInput","status":201,"response":"RefundRecord","errors":[400,403,404,409]})
  @Post(":id/reject")
  reject(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(RejectRefundSchema)) body: RejectRefundInput,
  ) {
    return this.refunds.reject(user, id, body.reason ?? "no reason given");
  }

  @ApiRoute({"summary":"Build the refund rejection transaction","description":"Returns the on-chain RefundManager.reject transaction when the refund is linked on chain.","params":[{"name":"id","description":"Resource identifier"}],"body":"RejectRefundInput","status":201,"response":"RefundApprovalResponse","errors":[400,403,404,409,503]})
  @Post(":id/reject-intent")
  rejectIntent(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(RejectRefundSchema)) body: RejectRefundInput,
  ) {
    return this.refunds.rejectIntent(user, id, body.reason ?? "no reason given");
  }
}

/* ------------------------------------------------------------------ */
/* Subscriptions                                                       */
/* ------------------------------------------------------------------ */

type PlanRow = {
  id: string;
  merchantId: string;
  token: string;
  amount: bigint;
  intervalSecs: number;
  active: boolean;
  planIdOnChain: bigint | null;
  createdAt: Date;
};

function toPlan(row: PlanRow): SubscriptionPlanRecord {
  return {
    id: row.id,
    merchantId: row.merchantId,
    token: row.token,
    amount: row.amount.toString(),
    intervalSecs: row.intervalSecs,
    active: row.active,
    planIdOnChain: row.planIdOnChain?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

type SubscriptionRow = {
  id: string;
  planId: string;
  subscriber: string;
  prepaid: bigint;
  cyclesCharged: number;
  nextDueAt: Date;
  status: string;
  createdAt: Date;
};

function toSubscription(row: SubscriptionRow): SubscriptionRecord {
  return {
    id: row.id,
    planId: row.planId,
    subscriber: row.subscriber,
    prepaid: row.prepaid.toString(),
    cyclesCharged: row.cyclesCharged,
    nextDueAt: row.nextDueAt.toISOString(),
    status: row.status as SubscriptionRecord["status"],
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Subscription visibility rule: staff see all subscriptions, API keys stay
 * scoped to their merchant (or owned merchants if unscoped), and plain users
 * see subscriptions on merchants they own as well as their own subscriber rows.
 */
export function subscriptionListScope(user: AuthUser): Prisma.SubscriptionWhereInput {
  if (isStaff(user)) return {};
  if (user.viaApiKey) {
    return user.scopedMerchantId
      ? { plan: { merchantId: user.scopedMerchantId } }
      : { plan: { merchant: { ownerUserId: user.id } } };
  }
  const scopes: Prisma.SubscriptionWhereInput[] = [
    { plan: { merchant: { ownerUserId: user.id } } },
  ];
  if (user.stellarAddress) {
    scopes.push({ subscriber: user.stellarAddress });
  }
  return { OR: scopes };
}

@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
  ) {}

  async createPlan(
    user: AuthUser,
    input: CreatePlanInput,
    idempotencyKey?: string,
  ): Promise<SubscriptionPlanRecord & { transaction: TransactionIntent | null }> {
    return runIdempotent(this.prisma, {
      scope: `subscription_plan.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const merchant = await this.prisma.merchant.findUnique({ where: { id: input.merchantId } });
        if (!merchant) throw new NotFoundException("merchant not found");
        requireMerchantAccess(user, merchant);
        assertMerchantActive(merchant, "create subscription plans");
        const owner = requireWalletAddress(
          user,
          merchant.ownerAddress,
          "the authenticated Stellar wallet must match the merchant owner",
        );
        if (!merchant.registryId) {
          throw new ConflictException("merchant has no on-chain registry id");
        }
        // Build the intent before creating the plan. A plan exists locally only
        // as a pending row (active=false, planIdOnChain=null); the indexer's
        // plan.created event links it and activates it after chain confirmation.
        const transaction = await this.soroban.createPlanIntent({
          owner,
          merchantId: merchant.registryId,
          token: input.token,
          amount: BigInt(input.amount),
          intervalSecs: input.intervalSecs,
        });
        if (!transaction) {
          throw new ServiceUnavailableException("unable to build subscription plan transaction intent");
        }
        const row = await this.prisma.subscriptionPlan.create({
          data: {
            merchantId: merchant.id,
            token: input.token,
            amount: BigInt(input.amount),
            intervalSecs: input.intervalSecs,
            active: false,
            // Filled from the SubscriptionManager "plan" event by the indexer.
            planIdOnChain: undefined,
          },
        });
        await this.audit.record(user, "subscription.plan_created", "SubscriptionPlan", row.id, {
          ownerAddress: owner,
        });
        return { ...toPlan(row), transaction };
      },
    });
  }

  async listPlans(
    merchantId: string,
    query: { limit?: number; cursor?: string } = {},
  ): Promise<{ items: SubscriptionPlanRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const rows = await this.prisma.subscriptionPlan.findMany({
      where: { merchantId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map(toPlan);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async subscribe(
    user: AuthUser,
    input: SubscribeInput,
    idempotencyKey?: string,
  ): Promise<{ subscription: SubscriptionRecord; transaction: TransactionIntent | null }> {
    return runIdempotent(this.prisma, {
      scope: `subscription.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const plan = await this.prisma.subscriptionPlan.findUnique({
          where: { id: input.planId },
          include: { merchant: true },
        });
        if (!plan) throw new NotFoundException("plan not found");
        if (!plan.active) throw new ConflictException("plan is not active");
        assertMerchantActive(plan.merchant, "subscribe to a plan");
        if (!plan.planIdOnChain) {
          throw new ConflictException("plan has no confirmed on-chain id");
        }
        requireSubscriberOwnership(
          user,
          input.subscriber,
          plan.merchantId,
          "subscriber must match the authenticated wallet",
        );
        const transaction = await this.soroban.subscribeIntent({
          subscriber: input.subscriber,
          planId: plan.planIdOnChain,
          cycles: input.cycles,
        });
        if (!transaction) {
          throw new ServiceUnavailableException("unable to build subscription transaction intent");
        }
        const row = await this.prisma.subscription.create({
          data: {
            planId: plan.id,
            subscriber: input.subscriber,
            prepaid: plan.amount * BigInt(input.cycles),
            cyclesCharged: 0,
            nextDueAt: new Date(Date.now() + plan.intervalSecs * 1000),
            // Pending until the indexer observes subscription.created.
            status: "PENDING",
          },
        });
        await this.audit.record(user, "subscription.created", "Subscription", row.id, {
          subscriber: input.subscriber,
        });
        return { subscription: toSubscription(row), transaction };
      },
    });
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; subscriber?: string; limit?: number; cursor?: string },
  ): Promise<{ items: SubscriptionRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const rows = await this.prisma.subscription.findMany({
      where: {
        AND: [
          ...(query.merchantId ? [{ plan: { merchantId: query.merchantId } }] : []),
          ...(query.subscriber ? [{ subscriber: query.subscriber }] : []),
          subscriptionListScope(user),
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map(toSubscription);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async cancelIntent(user: AuthUser, id: string): Promise<TransactionIntent> {
    const row = await this.prisma.subscription.findUnique({
      where: { id },
      include: { plan: true },
    });
    if (!row) throw new NotFoundException("subscription not found");
    requireSubscriberOwnership(
      user,
      row.subscriber,
      row.plan.merchantId,
      "only the subscriber can cancel",
    );
    if (row.status === "CANCELLED") {
      throw new ConflictException("subscription is already cancelled");
    }
    if (row.status === "PENDING") {
      throw new ConflictException(
        "pending subscription cannot be cancelled before on-chain confirmation",
      );
    }
    if (!row.contractSubId) throw new ConflictException("subscription has no on-chain id");
    const intent = await this.soroban.cancelSubscriptionIntent(row.subscriber, row.contractSubId);
    if (!intent) throw new ConflictException("unable to build cancellation");
    await this.audit.record(user, "subscription.cancel_requested", "Subscription", id, {});
    return intent;
  }

  async topUp(
    user: AuthUser,
    id: string,
    input: TopUpSubscriptionInput,
  ): Promise<{ subscription: SubscriptionRecord; transaction: TransactionIntent }> {
    const row = await this.prisma.subscription.findUnique({
      where: { id },
      include: { plan: { include: { merchant: true } } },
    });
    if (!row) throw new NotFoundException("subscription not found");
    requireSubscriberOwnership(
      user,
      row.subscriber,
      row.plan.merchantId,
      "only the subscriber can top up",
    );
    if (row.status === "CANCELLED") {
      throw new ConflictException("cancelled subscriptions cannot be topped up");
    }
    if (!row.plan.active) throw new ConflictException("plan is not active");
    assertMerchantActive(row.plan.merchant, "top up a subscription");
    if (!row.contractSubId) throw new ConflictException("subscription has no on-chain id");
    const intent = await this.soroban.topUpSubscriptionIntent(
      row.subscriber,
      row.contractSubId,
      input.cycles,
    );
    if (!intent) throw new ConflictException("unable to build top-up");
    const prepaid = row.prepaid + row.plan.amount * BigInt(input.cycles);
    const updated = await this.prisma.subscription.update({
      where: { id },
      data: {
        prepaid,
        status:
          row.status === "LAPSED" && prepaid >= row.plan.amount ? "ACTIVE" : row.status,
      },
    });
    await this.audit.record(user, "subscription.top_up_requested", "Subscription", id, {
      cycles: input.cycles,
      prepaid: prepaid.toString(),
    });
    return { subscription: toSubscription(updated), transaction: intent };
  }
}

@ApiTags("subscriptions")
@Controller("subscriptions")
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @ApiRoute({"summary":"Create a subscription plan","description":"The authenticated linked wallet must match the merchant owner. The plan starts pending until the indexer confirms plan.created.","body":"CreatePlanInput","status":201,"response":"SubscriptionPlanRecord","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,403,404,409,503]})
  @Post("plans")
  createPlan(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(CreatePlanSchema)) input: CreatePlanInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.subscriptions.createPlan(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List subscription plans for a merchant","query":[{"name":"merchantId","required":true,"description":"Merchant identifier"},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"SubscriptionPlanPage","errors":[400]})
  @Get("plans")
  listPlans(@Query(new ZodPipe(SubscriptionPlanListQuerySchema)) query: SubscriptionPlanListQuery) {
    return this.subscriptions.listPlans(query.merchantId, query);
  }

  @ApiRoute({"summary":"Subscribe to a plan","description":"Creates a pending prepaid subscription after building the wallet transaction intent. The indexer activates it after subscription.created is confirmed on chain.","body":"SubscribeInput","status":201,"response":"SubscribeResponse","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,403,404,409,503]})
  @Post()
  subscribe(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(SubscribeSchema)) input: SubscribeInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.subscriptions.subscribe(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List subscriptions","query":[{"name":"merchantId","description":"Merchant filter"},{"name":"subscriber","description":"Subscriber Stellar address filter"},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor"}],"status":200,"response":"SubscriptionPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(SubscriptionListQuerySchema)) query: SubscriptionListQuery,
  ) {
    return this.subscriptions.list(user, query);
  }

  @ApiRoute({"summary":"Build a subscription cancellation intent","description":"Only the authenticated wallet of the subscriber can build this intent.","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"TransactionIntent","errors":[400,403,404,409,503]})
  @Post(":id/cancel")
  cancel(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.subscriptions.cancelIntent(user, id);
  }

  @ApiRoute({"summary":"Top up a subscription","description":"Adds prepaid cycles and returns the wallet transaction intent. The authenticated linked wallet must match the subscriber. A lapsed subscription reactivates when prepaid covers the next cycle.","params":[{"name":"id","description":"Resource identifier"}],"body":"TopUpSubscriptionInput","status":201,"response":"TopUpSubscriptionResponse","errors":[400,403,404,409,503]})
  @Post(":id/top-up")
  topUp(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(TopUpSubscriptionSchema)) input: TopUpSubscriptionInput,
  ) {
    return this.subscriptions.topUp(user, id, input);
  }
}

@Module({
  controllers: [EscrowsController, RefundsController, SubscriptionsController],
  providers: [EscrowsService, RefundsService, SubscriptionsService],
  exports: [EscrowsService, RefundsService, SubscriptionsService],
})
export class OperationsModule {}
