import {
  BadRequestException,
  Body,
  Headers,
  Inject,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { randomBytes } from "node:crypto";
import {
  ConfirmPaymentSchema,
  CreateInvoiceSchema,
  InvoiceListQuerySchema,
  PayInvoiceIntentSchema,
  type InvoiceListQuery,
  type CreateInvoiceInput,
  type InvoiceRecord,
  type PayInvoiceIntentInput,
  type PublicInvoiceRecord,
  type TransactionIntent,
} from "@wpay/types";
import { clampPageSize, describeAsset, splitAmount } from "@wpay/config";
import { encodeCursor } from "@wpay/shared";
import { Prisma, createNotification, createWebhookDeliveries } from "@wpay/database";
import { expireInvoiceAndQueueWebhook } from "../invoice-expiry";
import { PrismaService } from "../prisma.service";
import { SorobanService } from "../soroban.service";
import { AuditService } from "../audit.service";
import { APP_CONFIG, type AppConfig } from "../config";
import {
  CurrentUser,
  Public,
  ZodPipe,
  assertMerchantActive,
  merchantScopeWhere,
  pageCursor,
  requireMerchantAccess,
  type AuthUser,
} from "../common";
import { ApiRoute } from "../openapi";
import { txWaitMs } from "../tx-wait";
import { runIdempotent } from "../idempotency";

type InvoiceRow = {
  id: string;
  number: string;
  merchantId: string;
  token: string;
  amount: bigint;
  memo: string | null;
  status: string;
  dueAt: Date;
  paidAt: Date | null;
  paymentId: string | null;
  contractInvoiceId: bigint | null;
  contractPaymentId: bigint | null;
  txHash: string | null;
  customerEmail: string | null;
  createdAt: Date;
};

export function toInvoiceRecord(row: InvoiceRow): InvoiceRecord {
  return {
    id: row.id,
    number: row.number,
    merchantId: row.merchantId,
    token: row.token,
    amount: row.amount.toString(),
    memo: row.memo,
    status: row.status as InvoiceRecord["status"],
    dueAt: row.dueAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
    paymentId: row.paymentId,
    contractInvoiceId: row.contractInvoiceId?.toString() ?? null,
    contractPaymentId: row.contractPaymentId?.toString() ?? null,
    txHash: row.txHash,
    customerEmail: row.customerEmail,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Bounded attempts when a generated invoice number collides with an existing row. */
export const INVOICE_NUMBER_ATTEMPTS = 5;

/**
 * True for a Prisma P2002 raised by the `Invoice.number` unique constraint.
 * Other unique conflicts (for example a payment link slug) must not be
 * mistaken for an invoice-number collision. A bare P2002 without meta counts as
 * a number conflict because invoice creation only writes generated unique values.
 */
export function isInvoiceNumberConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; meta?: { target?: unknown } };
  if (candidate.code !== "P2002") return false;
  const target = candidate.meta?.target;
  if (target === undefined) return true;
  if (Array.isArray(target)) {
    return target.some((field) => String(field).toLowerCase().includes("number"));
  }
  return String(target).toLowerCase().includes("number");
}

export function invoiceNumber(): string {
  const now = new Date();
  const period = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  // 8 random bytes (64 bits) make monthly collisions negligible while keeping
  // the uppercase INV-YYYYMM-<hex> customer format and lookup normalization.
  return `INV-${period}-${randomBytes(8).toString("hex").toUpperCase()}`;
}

@Injectable()
export class InvoicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly soroban: SorobanService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(
    user: AuthUser,
    input: CreateInvoiceInput,
    idempotencyKey?: string,
  ): Promise<InvoiceRecord> {
    return runIdempotent(this.prisma, {
      scope: `invoice.create:${user.id}`,
      key: idempotencyKey,
      request: input,
      execute: async () => {
        const merchant = await this.prisma.merchant.findUnique({ where: { id: input.merchantId } });
        if (!merchant) throw new NotFoundException("merchant not found");
        requireMerchantAccess(user, merchant);
        assertMerchantActive(merchant, "create invoices");
        if (input.dueAt.getTime() <= Date.now()) {
          throw new ConflictException("dueAt must be in the future");
        }
        let row: InvoiceRow | null = null;
        for (let attempt = 0; attempt < INVOICE_NUMBER_ATTEMPTS && !row; attempt += 1) {
          try {
            row = await this.prisma.invoice.create({
              data: {
                number: invoiceNumber(),
                merchantId: merchant.id,
                token: input.token,
                amount: BigInt(input.amount),
                memo: input.memo ?? null,
                dueAt: input.dueAt,
                customerEmail: input.customerEmail ?? null,
                status: "OPEN",
              },
            });
          } catch (error) {
            if (!isInvoiceNumberConflict(error)) throw error;
          }
        }
        if (!row) throw new ConflictException("could not allocate a unique invoice number; retry");
        await this.audit.record(user, "invoice.created", "Invoice", row.id, { number: row.number });
        return toInvoiceRecord(row);
      },
    });
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; status?: string; limit?: number; cursor?: string },
  ): Promise<{ items: InvoiceRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const staff = user.role === "ADMIN" || user.role === "OPERATOR";
    const rows = await this.prisma.invoice.findMany({
      where: {
        ...(query.merchantId ? { merchantId: query.merchantId } : {}),
        ...(query.status ? { status: query.status as InvoiceRecord["status"] } : {}),
        ...(staff ? {} : { merchant: merchantScopeWhere(user) }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...pageCursor(query.cursor),
    });
    const items = rows.slice(0, limit).map(toInvoiceRecord);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async get(user: AuthUser, id: string): Promise<InvoiceRecord> {
    const row = await this.prisma.invoice.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("invoice not found");
    requireMerchantAccess(user, row.merchant);
    return toInvoiceRecord(row);
  }

  /**
   * Public checkout view: no merchant-internal fields.
   *
   * `memo` is always the canonical on-chain `PaymentRouter` memo (`row.number`)
   * used by `payIntent` and verified by `confirmPayment`; any merchant-supplied
   * note stored on `row.memo` is exposed as `reference`.
   */
  async publicInvoice(number: string): Promise<PublicInvoiceRecord> {
    const row = await this.prisma.invoice.findUnique({
      where: { number },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("invoice not found");
    const feeBps = await this.soroban.effectiveFeeBps(row.merchant);
    const { fee, net } = splitAmount(row.amount, feeBps);
    return {
      ...toInvoiceRecord(row),
      memo: row.number,
      reference: row.memo,
      customerEmail: null,
      paymentId: null,
      merchantName: row.merchant.name,
      merchantWebsite: row.merchant.website,
      merchantDescription: row.merchant.description,
      feeBps,
      fee: fee.toString(),
      net: net.toString(),
      asset: describeAsset(this.config.network.name, row.token),
      paymentLinkId: row.paymentLinkId ?? null,
    };
  }

  async cancel(user: AuthUser, id: string): Promise<InvoiceRecord> {
    const row = await this.prisma.invoice.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("invoice not found");
    requireMerchantAccess(user, row.merchant);
    const updated = await this.prisma.invoice.updateMany({
      where: { id, status: "OPEN" },
      data: { status: "CANCELLED" },
    });
    if (updated.count === 0) {
      throw new ConflictException("only open invoices can be cancelled");
    }
    await this.audit.record(user, "invoice.cancelled", "Invoice", id, {});
    await createNotification(this.prisma, {
      type: "invoice.cancelled",
      title: "Invoice cancelled",
      body: `Invoice ${row.number} was cancelled.`,
      merchantId: row.merchantId,
      entityType: "Invoice",
      entityId: id,
      metadata: {
        invoiceId: id,
        number: row.number,
        merchantId: row.merchantId,
        amount: row.amount.toString(),
      },
      dedupeKey: `invoice.cancelled:${id}`,
    });
    return toInvoiceRecord(await this.prisma.invoice.findUniqueOrThrow({ where: { id } }));
  }

  /** Builds the payment intent the customer's own wallet signs for this invoice. */
  async payIntent(number: string, input: PayInvoiceIntentInput): Promise<TransactionIntent> {
    const row = await this.prisma.invoice.findUnique({
      where: { number },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("invoice not found");
    assertMerchantActive(row.merchant, "pay invoices");
    if (row.status !== "OPEN") throw new ConflictException("invoice is not open");
    if (row.dueAt.getTime() < Date.now()) {
      // Persist the expiry so public listings stop advertising a payable invoice.
      const expired = await expireInvoiceAndQueueWebhook(this.prisma, row);
      if (expired) {
        await createNotification(this.prisma, {
          type: "invoice.expired",
          title: "Invoice expired",
          body: `Invoice ${row.number} expired without payment.`,
          merchantId: row.merchantId,
          entityType: "Invoice",
          entityId: row.id,
          metadata: {
            invoiceId: row.id,
            number: row.number,
            merchantId: row.merchantId,
            dueAt: row.dueAt.toISOString(),
            amount: row.amount.toString(),
          },
          dedupeKey: `invoice.expired:${row.id}`,
        });
      }
      throw new ConflictException("invoice has expired");
    }
    if (!this.soroban.has("paymentRouter")) {
      throw new ConflictException("Soroban contracts are not configured");
    }
    if (!row.merchant.registryId) {
      throw new ConflictException("merchant is not registered on chain");
    }

    const feeBps = await this.soroban.effectiveFeeBps(row.merchant);
    // Build the transaction first; never persist a PENDING payment for a
    // customer who was not given anything to sign.
    const intent = await this.soroban.paymentIntent({
      payer: input.payer,
      merchantId: row.merchant.registryId,
      token: row.token,
      amount: row.amount,
      memo: row.number,
    });
    if (!intent) throw new ConflictException("unable to build invoice payment");

    const { fee, net } = splitAmount(row.amount, feeBps);
    let payment = await this.prisma.payment.findFirst({
      where: {
        merchantId: row.merchantId,
        payerAddress: input.payer,
        token: row.token,
        memo: row.number,
        amount: row.amount,
        status: "PENDING",
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (!payment) {
      payment = await this.prisma.payment.create({
        data: {
          merchantId: row.merchantId,
          payerAddress: input.payer,
          token: row.token,
          amount: row.amount,
          fee,
          net,
          quotedFee: fee,
          memo: row.number,
          status: "PENDING",
        },
      });
    }

    return { ...intent, paymentId: payment.id };
  }

  /**
   * Public checkout confirmation. Verifies the transaction against the network
   * before linking it to the invoice; the transaction must contain a
   * PaymentRouter payment for this invoice's merchant, token and amount.
   */
  async confirmPayment(number: string, txHash: string): Promise<InvoiceRecord> {
    const row = await this.prisma.invoice.findUnique({
      where: { number },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("invoice not found");
    if (row.status === "PAID") {
      if (row.txHash === txHash) return toInvoiceRecord(row);
      throw new ConflictException("invoice was already paid by a different transaction");
    }
    if (row.status !== "OPEN") throw new ConflictException("invoice is not open");
    if (!this.soroban.configured) {
      throw new ServiceUnavailableException("Soroban contracts are not configured");
    }
    if (!row.merchant.registryId) {
      throw new ConflictException("merchant is not registered on chain");
    }

    const outcome = await this.soroban.gateway.awaitTransaction(txHash, txWaitMs());
    if (outcome.status !== "SUCCESS") {
      throw new BadRequestException(`transaction is not successful (${outcome.status})`);
    }
    const verified = await this.soroban.verifyPaymentTransaction(txHash, outcome.ledger, {
      merchantId: row.merchant.registryId,
      token: row.token,
      amount: row.amount,
      memo: row.number,
    });
    if (!verified) {
      throw new BadRequestException(
        "transaction does not contain a PaymentRouter payment with this invoice memo",
      );
    }
    if (
      verified.merchantId !== row.merchant.registryId ||
      verified.token !== row.token ||
      verified.amount !== row.amount ||
      verified.memo !== row.number
    ) {
      throw new BadRequestException("transaction does not match this invoice");
    }
    // Expiry is judged at ledger close time, not at confirmation time: a
    // payment submitted before the deadline remains valid even if the customer
    // waits to confirm it.
    if (verified.createdAt && verified.createdAt.getTime() > row.dueAt.getTime()) {
      const expired = await expireInvoiceAndQueueWebhook(this.prisma, row, { txHash });
      if (expired) {
        await createNotification(this.prisma, {
          type: "invoice.expired",
          title: "Invoice expired",
          body: `Invoice ${row.number} expired before payment was submitted.`,
          merchantId: row.merchantId,
          entityType: "Invoice",
          entityId: row.id,
          metadata: {
            invoiceId: row.id,
            number: row.number,
            merchantId: row.merchantId,
            dueAt: row.dueAt.toISOString(),
            amount: row.amount.toString(),
            txHash,
          },
          dedupeKey: `invoice.expired:${row.id}`,
        });
      }
      throw new BadRequestException("payment was submitted after the invoice expired");
    }

    try {
      const finalized = await this.prisma.$transaction(
        async (
          tx,
        ): Promise<{
          invoice: InvoiceRow;
          settledPayment: {
            id: string;
            merchantId: string;
            amount: bigint;
            fee: bigint;
            net: bigint;
          } | null;
        }> => {
        let payment = await tx.payment.findFirst({
          where: {
            OR: [{ txHash }, { contractPaymentId: verified.contractPaymentId }],
          },
        });
        if (
          payment &&
          (payment.merchantId !== row.merchantId ||
            payment.token !== row.token ||
            payment.amount !== verified.amount ||
            (payment.memo !== null && payment.memo !== row.number))
        ) {
          throw new ConflictException("transaction is linked to an unrelated payment record");
        }
        if (payment?.status === "SETTLED" && payment.txHash !== txHash) {
          throw new ConflictException("transaction is already linked to another payment");
        }
        let settledPayment: {
          id: string;
          merchantId: string;
          amount: bigint;
          fee: bigint;
          net: bigint;
        } | null = null;
        if (!payment) {
          const candidates = await tx.payment.findMany({
            where: {
              merchantId: row.merchantId,
              payerAddress: verified.payer,
              token: row.token,
              memo: row.number,
              amount: row.amount,
              status: "PENDING",
            },
            take: 2,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          });
          payment = candidates.length === 1 ? candidates[0]! : null;
        }
        if (payment && payment.status === "PENDING") {
          const claimedPayment = await tx.payment.updateMany({
            where: { id: payment.id, status: "PENDING" },
            data: {
              status: "SETTLED",
              txHash,
              ledger: outcome.ledger,
              contractPaymentId: verified.contractPaymentId,
              contractMerchantId: verified.merchantId,
              feeDrift:
                (payment.quotedFee ?? payment.fee) !== verified.fee ||
                payment.net !== verified.amount - verified.fee,
              fee: verified.fee,
              net: verified.amount - verified.fee,
              settledAt: new Date(),
            },
          });
          payment = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });
          if (claimedPayment.count > 0) {
            settledPayment = {
              id: payment.id,
              merchantId: payment.merchantId,
              amount: payment.amount,
              fee: payment.fee,
              net: payment.net,
            };
          }
        } else if (!payment) {
          payment = await tx.payment.create({
            data: {
              merchantId: row.merchantId,
              payerAddress: verified.payer,
              token: verified.token,
              amount: verified.amount,
              fee: verified.fee,
              net: verified.amount - verified.fee,
              memo: row.number,
              status: "SETTLED",
              txHash,
              ledger: outcome.ledger,
              contractPaymentId: verified.contractPaymentId,
              contractMerchantId: verified.merchantId,
              settledAt: new Date(),
            },
          });
          settledPayment = {
            id: payment.id,
            merchantId: payment.merchantId,
            amount: payment.amount,
            fee: payment.fee,
            net: payment.net,
          };
        }
        const marked = await tx.invoice.updateMany({
          where: { id: row.id, status: "OPEN" },
          data: {
            status: "PAID",
            paidAt: row.paidAt ?? verified.createdAt ?? new Date(),
            paymentId: payment.id,
            contractPaymentId: verified.contractPaymentId,
            txHash,
          },
        });
        if (marked.count === 0) {
          const current = await tx.invoice.findUniqueOrThrow({ where: { id: row.id } });
          if (current.status === "PAID" && current.txHash === txHash) {
            return { invoice: current, settledPayment: null };
          }
          throw new ConflictException("invoice was finalised by another transaction");
        }
        await createWebhookDeliveries(tx, {
          merchantId: row.merchantId,
          event: "invoice.paid",
          dedupeKey: `${row.id}:${txHash}`,
          payload: {
            invoiceId: row.id,
            number: row.number,
            merchantId: row.merchantId,
            amount: row.amount.toString(),
            paymentId: payment.id,
            txHash,
            ...(row.contractInvoiceId != null
              ? { contractInvoiceId: row.contractInvoiceId.toString() }
              : {}),
            contractPaymentId: verified.contractPaymentId.toString(),
          },
        });
        if (settledPayment) {
          await createWebhookDeliveries(tx, {
            merchantId: settledPayment.merchantId,
            event: "payment.settled",
            dedupeKey: `${settledPayment.id}:${txHash}`,
            payload: {
              paymentId: settledPayment.id,
              merchantId: settledPayment.merchantId,
              txHash,
              contractPaymentId: verified.contractPaymentId.toString(),
              ledger: outcome.ledger,
              amount: settledPayment.amount.toString(),
              fee: settledPayment.fee.toString(),
              net: settledPayment.net.toString(),
            },
          });
        }
        return {
          invoice: await tx.invoice.findUniqueOrThrow({ where: { id: row.id } }),
          settledPayment,
        };
      });
      await this.audit.record(null, "invoice.paid", "Invoice", row.id, {
        txHash,
        contractPaymentId: verified.contractPaymentId.toString(),
        ...(finalized.settledPayment ? { paymentId: finalized.settledPayment.id } : {}),
      });
      await createNotification(this.prisma, {
        type: "invoice.paid",
        title: "Invoice paid",
        body: `Invoice ${row.number} was paid in transaction ${txHash.slice(0, 12)}…`,
        merchantId: row.merchantId,
        entityType: "Invoice",
        entityId: row.id,
        metadata: {
          invoiceId: row.id,
          number: row.number,
          merchantId: row.merchantId,
          amount: row.amount.toString(),
          paymentId: finalized.invoice.paymentId,
          txHash,
          contractPaymentId: verified.contractPaymentId.toString(),
        },
        dedupeKey: `invoice.paid:${row.id}:${txHash}`,
      });
      if (finalized.settledPayment) {
        await createNotification(this.prisma, {
          type: "payment.settled",
          title: "Payment settled",
          body: `Payment ${finalized.settledPayment.id} for ${finalized.settledPayment.amount.toString()} stroops settled.`,
          merchantId: finalized.settledPayment.merchantId,
          entityType: "Payment",
          entityId: finalized.settledPayment.id,
          metadata: {
            paymentId: finalized.settledPayment.id,
            merchantId: finalized.settledPayment.merchantId,
            amount: finalized.settledPayment.amount.toString(),
            invoiceId: row.id,
            txHash,
            contractPaymentId: verified.contractPaymentId.toString(),
          },
          dedupeKey: `payment.settled:${finalized.settledPayment.id}:${txHash}`,
        });
      }
      return toInvoiceRecord(finalized.invoice);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("transaction or contract payment id is already linked");
      }
      throw error;
    }
  }
}

@ApiTags("invoices")
@Controller("invoices")
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @ApiRoute({"summary":"Create an invoice","body":"CreateInvoiceInput","status":201,"response":"InvoiceRecord","headers":[{"name":"Idempotency-Key","description":"Optional caller-generated key for safe retries"}],"errors":[400,404,409]})
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(CreateInvoiceSchema)) input: CreateInvoiceInput,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return this.invoices.create(user, input, idempotencyKey);
  }

  @ApiRoute({"summary":"List invoices","query":[{"name":"merchantId","description":"Merchant filter (scoped to caller access)"},{"name":"status","description":"Status filter","schema":{"type":"string","enum":["OPEN","PAID","CANCELLED","EXPIRED"]}},{"name":"limit","description":"Maximum items per page","schema":{"type":"integer","minimum":1,"maximum":100,"default":20}},{"name":"cursor","description":"Opaque cursor returned as nextCursor","schema":{"type":"string"}}],"status":200,"response":"InvoicePage","errors":[400]})
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query(new ZodPipe(InvoiceListQuerySchema)) query: InvoiceListQuery,
  ) {
    return this.invoices.list(user, query);
  }

  @ApiRoute({"summary":"Get a public checkout invoice","description":"Public checkout view by invoice number; no authentication required.","public":true,"params":[{"name":"number","description":"Human-readable invoice number"}],"status":200,"response":"PublicInvoiceRecord","errors":[404]})
  @Public()
  @Get("public/:number")
  publicInvoice(@Param("number") number: string) {
    return this.invoices.publicInvoice(number);
  }

  @ApiRoute({"summary":"Build the public invoice payment intent","description":"Public checkout endpoint returning an unsigned payment transaction for the invoice.","public":true,"params":[{"name":"number","description":"Human-readable invoice number"}],"body":"PayInvoiceIntentInput","status":201,"response":"TransactionIntent","errors":[404,409,503]})
  @Public()
  @Post("public/:number/intent")
  payIntent(
    @Param("number") number: string,
    @Body(new ZodPipe(PayInvoiceIntentSchema)) input: PayInvoiceIntentInput,
  ) {
    return this.invoices.payIntent(number, input);
  }

  @ApiRoute({"summary":"Confirm a public invoice payment","description":"Public checkout endpoint verifying the transaction and marking the invoice paid.","public":true,"params":[{"name":"number","description":"Human-readable invoice number"}],"body":"ConfirmPaymentInput","status":201,"response":"InvoiceRecord","errors":[404,409,503]})
  @Public()
  @Post("public/:number/confirm")
  confirmPayment(
    @Param("number") number: string,
    @Body(new ZodPipe(ConfirmPaymentSchema)) input: { txHash: string },
  ) {
    return this.invoices.confirmPayment(number, input.txHash);
  }

  @ApiRoute({"summary":"Get an invoice by id","params":[{"name":"id","description":"Resource identifier"}],"status":200,"response":"InvoiceRecord","errors":[404]})
  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.invoices.get(user, id);
  }

  @ApiRoute({"summary":"Cancel an invoice","params":[{"name":"id","description":"Resource identifier"}],"status":201,"response":"InvoiceRecord","errors":[404,409]})
  @Post(":id/cancel")
  cancel(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.invoices.cancel(user, id);
  }
}

@Module({
  controllers: [InvoicesController],
  providers: [InvoicesService],
  exports: [InvoicesService],
})
export class InvoicesModule {}
