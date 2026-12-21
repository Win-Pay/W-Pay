import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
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
  ConfirmPaymentSchema,
  CreatePaymentSchema,
  PaymentListQuerySchema,
  type PaymentListQuery,
  type CreatePaymentInput,
  type PaymentRecord,
  type TransactionIntent,
} from "@wpay/types";
import { clampPageSize, splitAmount } from "@wpay/config";
import { encodeCursor } from "@wpay/shared";
import { Prisma, createNotification, createWebhookDeliveries } from "@wpay/database";
import { runIdempotent } from "../idempotency";
import { PrismaService } from "../prisma.service";
import { SorobanService } from "../soroban.service";
import { AuditService } from "../audit.service";
import {
  CurrentUser,
  ZodPipe,
  assertMerchantActive,
  merchantScopeWhere,
  pageCursor,
  requireMerchantAccess,
  type AuthUser,
} from "../common";
import { ApiRoute } from "../openapi";
import { txWaitMs } from "../tx-wait";

type PaymentRow = {
  id: string;
  merchantId: string;
  payerAddress: string;
  token: string;
  amount: bigint;
  fee: bigint;
  net: bigint;
  feeDrift: boolean;
  refunded: bigint;
  status: string;
  memo: string | null;
  txHash: string | null;
  contractPaymentId: bigint | null;
  createdAt: Date;
  settledAt: Date | null;
};

export function toPaymentRecord(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    merchantId: row.merchantId,
    payerAddress: row.payerAddress,
    token: row.token,
    amount: row.amount.toString(),
    fee: row.fee.toString(),
    net: row.net.toString(),
    feeDrift: row.feeDrift,
    refunded: row.refunded.toString(),
    status: row.status as PaymentRecord["status"],
    memo: row.memo,
    txHash: row.txHash,
    contractPaymentId: row.contractPaymentId?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
    settledAt: row.settledAt?.toISOString() ?? null,
  };
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
  ) {}

  async create(
    user: AuthUser,
    input: CreatePaymentInput,
    idempotencyKey?: string,
  ): Promise<{ payment: PaymentRecord; transaction: TransactionIntent | null }> {
    return runIdempotent(this.prisma, {
      scope: `payment.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const merchant = await this.prisma.merchant.findUnique({ where: { id: input.merchantId } });
        if (!merchant) throw new NotFoundException("merchant not found");
        requireMerchantAccess(user, merchant);
        assertMerchantActive(merchant, "accept payments");

        const amount = BigInt(input.amount);
        const payer = input.payerAddress ?? user.stellarAddress;
        if (!payer) {
          throw new BadRequestException("payerAddress is required when the account has no wallet");
        }
        const feeBps = await this.soroban.effectiveFeeBps(merchant);
        const { fee, net } = splitAmount(amount, feeBps);

        const row = await this.prisma.payment.create({
          data: {
            merchantId: merchant.id,
            payerAddress: payer,
            token: input.token,
            amount,
            fee,
            net,
            quotedFee: fee,
            memo: input.memo ?? null,
            status: "PENDING",
          },
        });

        const transaction =
          merchant.registryId && this.soroban.has("paymentRouter")
            ? await this.soroban
                .paymentIntent({
                  payer,
                  merchantId: merchant.registryId,
                  token: input.token,
                  amount,
                  memo: input.memo ?? "",
                })
                .catch(async (error: unknown) => {
                  // Do not leave a PENDING record for a payment the customer was
                  // never given a transaction to sign.
                  await this.prisma.payment.delete({ where: { id: row.id } }).catch(() => undefined);
                  throw error;
                })
            : null;

        const result = { payment: toPaymentRecord(row), transaction };
        await this.audit.record(user, "payment.created", "Payment", row.id, { amount: input.amount });
        return result;
      },
    });
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; status?: string; limit?: number; cursor?: string },
  ): Promise<{ items: PaymentRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const staff = user.role === "ADMIN" || user.role === "OPERATOR";
    const rows = await this.prisma.payment.findMany({
      where: {
        ...(query.merchantId ? { merchantId: query.merchantId } : {}),
        ...(query.status ? { status: query.status as PaymentRecord["status"] } : {}),
        ...(staff ? {} : { merchant: merchantScopeWhere(user) }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map(toPaymentRecord);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async get(user: AuthUser, id: string): Promise<PaymentRecord> {
    const row = await this.prisma.payment.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment not found");
    requireMerchantAccess(user, row.merchant);
    return toPaymentRecord(row);
  }

  async intent(user: AuthUser, id: string): Promise<TransactionIntent> {
    const row = await this.prisma.payment.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment not found");
    requireMerchantAccess(user, row.merchant);
    if (row.status !== "PENDING") {
      throw new ConflictException("payment is not pending");
    }
    assertMerchantActive(row.merchant, "build payment intents");
    if (!row.merchant.registryId) {
      throw new ConflictException("merchant has no on-chain registry id");
    }
    if (!this.soroban.configured) {
      throw new ServiceUnavailableException("Soroban contracts are not configured");
    }
    const intent = await this.soroban.paymentIntent({
      payer: row.payerAddress,
      merchantId: row.merchant.registryId,
      token: row.token,
      amount: row.amount,
      memo: row.memo ?? "",
    });
    if (!intent) throw new ServiceUnavailableException("unable to build payment transaction");
    return intent;
  }

  /**
   * Links a wallet-signed Soroban transaction to the pending payment record.
   * The network result is not enough: the PaymentRouter invocation arguments and
   * the emitted payment event must both match this payment's payer, merchant,
   * token and amount. Anything else is rejected instead of guessed.
   */
  async confirm(user: AuthUser, id: string, txHash: string): Promise<PaymentRecord> {
    const row = await this.prisma.payment.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment not found");
    requireMerchantAccess(user, row.merchant);
    if (row.status === "SETTLED") {
      if (row.txHash === txHash) return toPaymentRecord(row);
      throw new ConflictException("payment was already settled by a different transaction");
    }
    if (row.status !== "PENDING") throw new ConflictException("payment is already final");
    if (!this.soroban.configured) {
      throw new ServiceUnavailableException("Soroban contracts are not configured");
    }
    if (!row.merchant.registryId) {
      throw new ConflictException("merchant has no on-chain registry id");
    }

    const outcome = await this.soroban.gateway.awaitTransaction(txHash, txWaitMs());
    if (outcome.status !== "SUCCESS") {
      if (outcome.status === "FAILED") {
        await createNotification(this.prisma, {
          type: "payment.failed",
          title: "Payment failed",
          body: `Payment ${row.id} failed on-chain in transaction ${txHash.slice(0, 12)}…`,
          merchantId: row.merchantId,
          entityType: "Payment",
          entityId: row.id,
          metadata: {
            paymentId: row.id,
            merchantId: row.merchantId,
            txHash,
            status: outcome.status,
            amount: row.amount.toString(),
          },
          dedupeKey: `payment.failed:${row.id}:${txHash}`,
        });
      }
      throw new BadRequestException(`transaction is not successful (${outcome.status})`);
    }
    const verified = await this.soroban.verifyPaymentTransaction(txHash, outcome.ledger, {
      payer: row.payerAddress,
      merchantId: row.merchant.registryId,
      token: row.token,
      amount: row.amount,
      memo: row.memo ?? "",
    });
    if (!verified) {
      throw new BadRequestException(
        "transaction does not contain a matching PaymentRouter payment for this record",
      );
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.payment.updateMany({
          where: { id, status: "PENDING" },
          data: {
            status: "SETTLED",
            txHash,
            ledger: outcome.ledger,
            contractPaymentId: verified.contractPaymentId,
            contractMerchantId: verified.merchantId,
            feeDrift:
              (row.quotedFee ?? row.fee) !== verified.fee ||
              row.net !== verified.amount - verified.fee,
            fee: verified.fee,
            net: verified.amount - verified.fee,
            settledAt: new Date(),
          },
        });
        if (claimed.count === 0) {
          const current = await tx.payment.findUniqueOrThrow({ where: { id } });
          if (current.status === "SETTLED" && current.txHash === txHash) return current;
          throw new ConflictException("payment was finalised by another transaction");
        }
        const payment = await tx.payment.findUniqueOrThrow({ where: { id } });
        // A memo is merchant-chosen and may collide with another merchant's
        // public invoice number. Only an invoice owned by this merchant with
        // the same token and amount, still payable for this transaction's
        // ledger time, can be settled by this payment.
        const invoiceEligibility = verified.createdAt
          ? {
              OR: [
                { status: "OPEN" as const },
                { status: "EXPIRED" as const, dueAt: { gte: verified.createdAt } },
              ],
            }
          : { status: "OPEN" as const };
        if (payment.memo) {
          await tx.invoice.updateMany({
            where: {
              number: payment.memo,
              merchantId: payment.merchantId,
              token: payment.token,
              amount: payment.amount,
              paymentId: null,
              ...invoiceEligibility,
            },
            data: {
              status: "PAID",
              paidAt: verified.createdAt ?? new Date(),
              paymentId: payment.id,
              contractPaymentId: verified.contractPaymentId,
              txHash,
            },
          });
        }
        await tx.invoice.updateMany({
          where: {
            contractPaymentId: verified.contractPaymentId,
            merchantId: payment.merchantId,
            token: payment.token,
            amount: payment.amount,
            paymentId: null,
            ...invoiceEligibility,
          },
          data: {
            status: "PAID",
            paidAt: verified.createdAt ?? new Date(),
            paymentId: payment.id,
            txHash,
          },
        });
        await createWebhookDeliveries(tx, {
          merchantId: payment.merchantId,
          event: "payment.settled",
          dedupeKey: `${payment.id}:${txHash}`,
          payload: {
            paymentId: payment.id,
            merchantId: payment.merchantId,
            txHash,
            contractPaymentId: verified.contractPaymentId.toString(),
            ledger: outcome.ledger,
            amount: payment.amount.toString(),
            fee: payment.fee.toString(),
            net: payment.net.toString(),
          },
        });
        if (typeof tx.invoice.findMany === "function") {
          const paidInvoices = await tx.invoice.findMany({
            where: { OR: [{ paymentId: payment.id }, { txHash }] },
            select: {
              id: true,
              number: true,
              merchantId: true,
              amount: true,
              contractInvoiceId: true,
            },
          });
          for (const invoice of paidInvoices) {
            await createWebhookDeliveries(tx, {
              merchantId: invoice.merchantId,
              event: "invoice.paid",
              dedupeKey: `${invoice.id}:${txHash}`,
              payload: {
                invoiceId: invoice.id,
                number: invoice.number,
                merchantId: invoice.merchantId,
                amount: invoice.amount.toString(),
                paymentId: payment.id,
                txHash,
                ...(invoice.contractInvoiceId != null
                  ? { contractInvoiceId: invoice.contractInvoiceId.toString() }
                  : {}),
                contractPaymentId: verified.contractPaymentId.toString(),
              },
            });
          }
        }
        return payment;
      });

      await this.audit.record(user, "payment.confirmed", "Payment", id, {
        txHash,
        contractPaymentId: verified.contractPaymentId.toString(),
      });
      // A confirmed payment can settle an invoice linked by memo or contract id.
      const linkedInvoices =
        typeof this.prisma.invoice?.findMany === "function"
          ? await this.prisma.invoice
              .findMany({
                where: { OR: [{ paymentId: updated.id }, { txHash }] },
                select: { id: true, number: true, merchantId: true, amount: true },
              })
              .catch(() => [])
          : [];
      await createNotification(this.prisma, {
        type: "payment.settled",
        title: "Payment settled",
        body: `Payment ${updated.id} for ${updated.amount.toString()} stroops settled.`,
        merchantId: updated.merchantId,
        entityType: "Payment",
        entityId: updated.id,
        metadata: {
          paymentId: updated.id,
          merchantId: updated.merchantId,
          amount: updated.amount.toString(),
          fee: updated.fee.toString(),
          net: updated.net.toString(),
          txHash,
          contractPaymentId: verified.contractPaymentId.toString(),
          ledger: outcome.ledger,
          invoiceIds: linkedInvoices.map((invoice) => invoice.id),
        },
        dedupeKey: `payment.settled:${updated.id}:${txHash}`,
      });
      for (const invoice of linkedInvoices) {
        await createNotification(this.prisma, {
          type: "invoice.paid",
          title: "Invoice paid",
          body: `Invoice ${invoice.number} was paid by payment ${updated.id}.`,
          merchantId: invoice.merchantId,
          entityType: "Invoice",
          entityId: invoice.id,
          metadata: {
            invoiceId: invoice.id,
            number: invoice.number,
            merchantId: invoice.merchantId,
            paymentId: updated.id,
            amount: invoice.amount.toString(),
            txHash,
          },
          dedupeKey: `invoice.paid:${invoice.id}:${txHash}`,
        });
      }
      return toPaymentRecord(updated);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("transaction or contract payment id is already linked");
      }
      throw error;
    }
  }
}

@ApiTags("payments")
@Controller("payments")
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @ApiRoute({"summary":"Create a payment record","description":"Creates a pending payment and returns its wallet-ready intent when Soroban contracts are configured. Send a unique Idempotency-Key header to make retries safe.","body":"CreatePaymentInput","status":201,"response":"PaymentRecord","headers":[{"name":"Idempotency-Key","required":true,"description":"Caller-generated idempotency key for safe retries"}],"errors":[404,409,503]})
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(CreatePaymentSchema)) input: CreatePaymentInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.payments.create(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List payments","query":[{"name":"merchantId","description":"Merchant filter (scoped to caller access)"},{"name":"status","description":"Status filter","schema":{"type":"string","enum":["PENDING","SETTLED","PARTIALLY_REFUNDED","REFUNDED","FAILED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor returned as nextCursor","schema":{"type":"string"}}],"status":200,"response":"PaymentPage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(PaymentListQuerySchema)) query: PaymentListQuery,
  ) {
    return this.payments.list(user, query);
  }

  @ApiRoute({"summary":"Get a payment by id","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"PaymentRecord","errors":[404]})
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.payments.get(user, id);
  }

  @ApiRoute({"summary":"Build the payment transaction intent","description":"Returns an unsigned PaymentRouter create_payment transaction only for a pending payment whose merchant is active and has an on-chain registry id. Finalized payments, inactive merchants and merchants without a registry id return 409; an unconfigured router returns 503. Repeated requests for the same pending payment are allowed for checkout retries.","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"TransactionIntent","errors":[404,409,503]})
  @Get(":id/intent")
  intent(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.payments.intent(user, id);
  }

  @ApiRoute({"summary":"Confirm a payment transaction","description":"Verifies the signed transaction and PaymentRouter event on chain before marking the payment settled.","params":[{"name":"id","description":"Resource identifier"}],"body":"ConfirmPaymentInput","status":201,"response":"PaymentRecord","errors":[404,409,503]})
  @Post(":id/confirm")
  confirm(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(ConfirmPaymentSchema)) input: { txHash: string },
  ) {
    return this.payments.confirm(user, id, input.txHash);
  }
}

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
