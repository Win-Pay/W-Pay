import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { randomBytes } from "node:crypto";
import {
  CreatePaymentLinkSchema,
  UpdatePaymentLinkSchema,
  type CreatePaymentLinkInput,
  type PaymentLinkRecord,
  type PublicInvoiceRecord,
  type PublicPaymentLinkRecord,
  type UpdatePaymentLinkInput,
} from "@wpay/types";
import { clampPageSize, describeAsset } from "@wpay/config";
import { encodeCursor } from "@wpay/shared";
import { PrismaService } from "../prisma.service";
import { AuditService } from "../audit.service";
import { APP_CONFIG, type AppConfig } from "../config";
import {
  CurrentUser,
  Public,
  ZodPipe,
  requireMerchantAccess,
  type AuthUser,
} from "../common";
import { InvoicesModule, InvoicesService, invoiceNumber } from "./invoices";

/** A redeemed link issues an invoice valid for this long when the link has no expiry. */
const LINK_INVOICE_TTL_HOURS = 24;
const SLUG_ATTEMPTS = 5;

type PaymentLinkRow = {
  id: string;
  merchantId: string;
  slug: string;
  token: string;
  amount: bigint;
  memo: string | null;
  description: string | null;
  active: boolean;
  expiresAt: Date | null;
  maxUses: number | null;
  uses: number;
  createdAt: Date;
  updatedAt: Date;
};

export function toPaymentLinkRecord(row: PaymentLinkRow): PaymentLinkRecord {
  return {
    id: row.id,
    merchantId: row.merchantId,
    slug: row.slug,
    token: row.token,
    amount: row.amount.toString(),
    memo: row.memo,
    description: row.description,
    active: row.active,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    maxUses: row.maxUses,
    uses: row.uses,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Soroban token clients need a contract address. A classic G... issuer cannot be
 * paid through the router, and the literal `native` is not an Address: XLM is
 * paid via its native SAC id (e.g. CDLZ…/CAS3…), which the asset registry exposes.
 */
function assertPayableToken(token: string): void {
  if (/^C[A-Z2-7]{55}$/.test(token)) return;
  throw new BadRequestException(
    "token must be a Stellar Asset Contract id (C...); use the native XLM SAC address for XLM",
  );
}

function linkSlug(): string {
  return `pay-${randomBytes(6).toString("hex")}`;
}

@Injectable()
export class PaymentLinksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(user: AuthUser, input: CreatePaymentLinkInput): Promise<PaymentLinkRecord> {
    const merchant = await this.prisma.merchant.findUnique({ where: { id: input.merchantId } });
    if (!merchant) throw new NotFoundException("merchant not found");
    requireMerchantAccess(user, merchant);
    assertPayableToken(input.token);
    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException("expiresAt must be in the future");
    }
    if (input.maxUses !== undefined && input.maxUses < 1) {
      throw new ConflictException("maxUses must be at least 1");
    }

    let row: PaymentLinkRow | null = null;
    for (let attempt = 0; attempt < SLUG_ATTEMPTS && !row; attempt += 1) {
      const slug = input.slug ?? linkSlug();
      try {
        row = await this.prisma.paymentLink.create({
          data: {
            merchantId: merchant.id,
            slug,
            token: input.token,
            amount: BigInt(input.amount),
            memo: input.memo ?? null,
            description: input.description ?? null,
            expiresAt: input.expiresAt ?? null,
            maxUses: input.maxUses ?? null,
            createdById: user.viaApiKey ? null : user.id,
          },
        });
      } catch (error) {
        // A caller-chosen slug that already exists is a conflict, not a retry.
        if (input.slug) throw new ConflictException("slug is already in use");
        if ((error as { code?: string }).code !== "P2002") throw error;
      }
    }
    if (!row) throw new ConflictException("could not allocate a unique slug; retry");
    await this.audit.record(user, "payment_link.created", "PaymentLink", row.id, {
      slug: row.slug,
    });
    return toPaymentLinkRecord(row);
  }

  async list(
    user: AuthUser,
    query: { merchantId?: string; limit?: number; cursor?: string },
  ): Promise<{ items: PaymentLinkRecord[]; nextCursor: string | null }> {
    const limit = clampPageSize(query.limit);
    const staff = user.role === "ADMIN" || user.role === "OPERATOR";
    const rows = await this.prisma.paymentLink.findMany({
      where: {
        ...(query.merchantId ? { merchantId: query.merchantId } : {}),
        ...(staff
          ? {}
          : {
              merchant: user.viaApiKey
                ? { id: user.scopedMerchantId ?? undefined }
                : { ownerUserId: user.id },
            }),
      },
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const items = rows.slice(0, limit).map(toPaymentLinkRecord);
    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1]!.id) : null };
  }

  async get(user: AuthUser, id: string): Promise<PaymentLinkRecord> {
    const row = await this.prisma.paymentLink.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment link not found");
    requireMerchantAccess(user, row.merchant);
    return toPaymentLinkRecord(row);
  }

  async update(user: AuthUser, id: string, input: UpdatePaymentLinkInput): Promise<PaymentLinkRecord> {
    const row = await this.prisma.paymentLink.findUnique({
      where: { id },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment link not found");
    requireMerchantAccess(user, row.merchant);
    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw new ConflictException("expiresAt must be in the future");
    }
    if (input.maxUses !== undefined && input.maxUses !== null && input.maxUses < row.uses) {
      throw new ConflictException("maxUses cannot be lower than the number of redemptions");
    }
    const updated = await this.prisma.paymentLink.update({
      where: { id },
      data: {
        ...(input.active !== undefined ? { active: input.active } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
      },
    });
    await this.audit.record(user, "payment_link.updated", "PaymentLink", id, input);
    return toPaymentLinkRecord(updated);
  }

  private async publicRow(slug: string) {
    const row = await this.prisma.paymentLink.findUnique({
      where: { slug },
      include: { merchant: true },
    });
    if (!row) throw new NotFoundException("payment link not found");
    return row;
  }

  private redeemable(row: {
    active: boolean;
    expiresAt: Date | null;
    maxUses: number | null;
    uses: number;
  }): boolean {
    if (!row.active) return false;
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return false;
    if (row.maxUses !== null && row.uses >= row.maxUses) return false;
    return true;
  }

  async publicLink(slug: string): Promise<PublicPaymentLinkRecord> {
    const row = await this.publicRow(slug);
    return {
      ...toPaymentLinkRecord(row),
      merchantName: row.merchant.name,
      merchantWebsite: row.merchant.website,
      merchantDescription: row.merchant.description,
      asset: describeAsset(this.config.network.name, row.token),
      redeemable: this.redeemable(row),
    };
  }

  /**
   * Issues a fresh invoice for a payer. The redemption counter is claimed with a
   * conditional UPDATE so concurrent requests cannot exceed `maxUses`.
   */
  async redeem(slug: string): Promise<PublicInvoiceRecord> {
    const row = await this.publicRow(slug);
    if (!this.redeemable(row)) {
      throw new ConflictException("payment link is no longer accepting payments");
    }
    if (!this.sorobanReady()) {
      throw new ConflictException("Soroban contracts are not configured");
    }
    if (!row.merchant.registryId) {
      throw new ConflictException("merchant is not registered on chain");
    }
    const now = new Date();
    const dueAt =
      row.expiresAt ?? new Date(now.getTime() + LINK_INVOICE_TTL_HOURS * 60 * 60 * 1000);

    const invoice = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.paymentLink.updateMany({
        where: {
          id: row.id,
          active: true,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          ...(row.maxUses !== null ? { uses: { lt: row.maxUses } } : {}),
        },
        data: { uses: { increment: 1 } },
      });
      if (claim.count === 0) {
        throw new ConflictException("payment link is no longer accepting payments");
      }
      return tx.invoice.create({
        data: {
          number: invoiceNumber(),
          merchantId: row.merchantId,
          token: row.token,
          amount: row.amount,
          memo: row.memo,
          dueAt,
          status: "OPEN",
          paymentLinkId: row.id,
        },
      });
    });
    await this.audit.record(null, "payment_link.redeemed", "PaymentLink", row.id, {
      invoiceNumber: invoice.number,
    });
    return this.invoices.publicInvoice(invoice.number);
  }

  private sorobanReady(): boolean {
    return Boolean(this.config.contracts.paymentRouter);
  }
}

@ApiTags("payment-links")
@Controller("payment-links")
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinksService) {}

  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(CreatePaymentLinkSchema)) input: CreatePaymentLinkInput,
  ) {
    return this.links.create(user, input);
  }

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: { merchantId?: string; limit?: string; cursor?: string },
  ) {
    return this.links.list(user, {
      merchantId: query.merchantId,
      limit: query.limit ? Number(query.limit) : undefined,
      cursor: query.cursor,
    });
  }

  @Public()
  @Get("public/:slug")
  publicLink(@Param("slug") slug: string) {
    return this.links.publicLink(slug);
  }

  @Public()
  @Post("public/:slug/redeem")
  redeem(@Param("slug") slug: string) {
    return this.links.redeem(slug);
  }

  @Get(":id")
  get(@CurrentUser() user: AuthUser, @Param("id") id: string) {
    return this.links.get(user, id);
  }

  @Patch(":id")
  update(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
    @Body(new ZodPipe(UpdatePaymentLinkSchema)) input: UpdatePaymentLinkInput,
  ) {
    return this.links.update(user, id, input);
  }
}

@Module({
  imports: [InvoicesModule],
  controllers: [PaymentLinksController],
  providers: [PaymentLinksService],
})
export class PaymentLinksModule {}
