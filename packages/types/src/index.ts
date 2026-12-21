/**
 * Shared domain types and request schemas.
 *
 * Amounts are always decimal strings of stroops (1 XLM = 10^7 stroops). They are
 * strings rather than numbers because Soroban amounts are i128 and JavaScript
 * numbers lose precision above 2^53.
 */
import { z } from "zod";

export const I128_MAX = 170141183460469231731687303715884105727n;

/** Non-negative integer amount as a decimal string, bounded by i128. */
export const AmountSchema = z
  .string()
  .regex(/^\d{1,39}$/, "amount must be a non-negative integer string")
  .refine((value) => {
    try {
      return BigInt(value) <= I128_MAX;
    } catch {
      return false;
    }
  }, "amount exceeds i128 range");

export const PositiveAmountSchema = AmountSchema.refine(
  (value) => BigInt(value) > 0n,
  "amount must be greater than zero",
);

/** Bounds shared with SubscriptionManager so API/SDK calls match on-chain validation. */
export const SUBSCRIPTION_MIN_INTERVAL_SECS = 60;
export const SUBSCRIPTION_MAX_INTERVAL_SECS = 365 * 24 * 60 * 60;
export const SUBSCRIPTION_MAX_CYCLES = 120;
export const SUBSCRIPTION_MAX_PLAN_AMOUNT = 1_000_000_000_000_000n;

/** Bounds shared with SettlementManager. */
export const SETTLEMENT_MAX_ENTRIES = 20;
export const SETTLEMENT_MAX_PERIOD_SECS = 90 * 24 * 60 * 60;

/** Stellar account (G...) or contract (C...) address. */
export const StellarAddressSchema = z
  .string()
  .regex(/^[GC][A-Z2-7]{55}$/, "invalid Stellar address");

export const StellarAccountAddressSchema = z
  .string()
  .regex(/^G[A-Z2-7]{55}$/, "invalid Stellar account address");

export const StellarContractAddressSchema = z
  .string()
  .regex(/^C[A-Z2-7]{55}$/, "invalid Stellar contract address");

/** Payment token identifiers are Soroban contract ids or the native asset. */
export const AssetTokenSchema = z.union([
  StellarContractAddressSchema,
  z.literal("native"),
]);

export const TreasuryWithdrawSchema = z.object({
  token: StellarContractAddressSchema,
  to: StellarAccountAddressSchema,
  amount: PositiveAmountSchema,
}).strict();
export type TreasuryWithdrawInput = z.infer<typeof TreasuryWithdrawSchema>;

export const SettlementBatchSchema = z.object({
  token: StellarContractAddressSchema,
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  entries: z.array(
    z.object({
      payee: StellarAccountAddressSchema,
      amount: PositiveAmountSchema,
      merchantId: z.string().min(1).max(128).optional(),
    }),
  ).min(1).max(SETTLEMENT_MAX_ENTRIES),
}).strict().superRefine((batch, context) => {
  const start = Math.floor(new Date(batch.periodStart).getTime() / 1000);
  const end = Math.floor(new Date(batch.periodEnd).getTime() / 1000);
  if (start >= end) {
    context.addIssue({ code: "custom", path: ["periodEnd"], message: "periodEnd must follow periodStart" });
  }
  if (start > Math.floor(Date.now() / 1000)) {
    context.addIssue({ code: "custom", path: ["periodStart"], message: "periodStart must not be in the future" });
  }
  if (end - start > SETTLEMENT_MAX_PERIOD_SECS) {
    context.addIssue({
      code: "custom",
      path: ["periodEnd"],
      message: `settlement period must not exceed ${SETTLEMENT_MAX_PERIOD_SECS} seconds`,
    });
  }

  const payees = new Set<string>();
  let total = 0n;
  batch.entries.forEach((entry, index) => {
    if (payees.has(entry.payee)) {
      context.addIssue({
        code: "custom",
        path: ["entries", index, "payee"],
        message: "duplicate payee in settlement batch",
      });
    }
    payees.add(entry.payee);
    total += BigInt(entry.amount);
  });
  if (total > I128_MAX) {
    context.addIssue({
      code: "custom",
      path: ["entries"],
      message: "settlement total exceeds i128 range",
    });
  }
});
export type SettlementBatchInput = z.infer<typeof SettlementBatchSchema>;

const MAX_U64 = 18_446_744_073_709_551_615n;
export const SettlementLinkInputSchema = z.object({
  windowId: z.string()
    .max(20)
    .regex(/^[1-9][0-9]*$/)
    .refine((value) => BigInt(value) <= MAX_U64, "windowId exceeds u64 range"),
}).strict();
export type SettlementLinkInput = z.infer<typeof SettlementLinkInputSchema>;

export const TxHashSchema = z.string().regex(/^[0-9a-f]{64}$/i, "invalid transaction hash");

export type AssetType = "native" | "credit_alphanum4" | "credit_alphanum12";
export type AssetRiskLevel = "low" | "medium" | "high";

/**
 * Curated asset metadata. `code` is null for a token the registry does not
 * recognise, and `verified` is false: never render an unknown contract as a
 * familiar ticker.
 */
export interface AssetRecord {
  network: "futurenet" | "testnet" | "mainnet";
  /** Value stored on payments/invoices: `native` or a SAC/account id. */
  token: string;
  code: string | null;
  issuer: string | null;
  contractId: string | null;
  type: AssetType | null;
  decimals: number;
  verified: boolean;
  riskLevel: AssetRiskLevel;
  trustlineRequired: boolean;
  label: string;
}

export interface AssetListResponse {
  network: "futurenet" | "testnet" | "mainnet";
  items: AssetRecord[];
}

export const PaginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/, "invalid cursor").optional(),
});

export type Pagination = z.infer<typeof PaginationSchema>;

export const ResourceIdSchema = z.string().min(1).max(128);
const OptionalResourceIdSchema = ResourceIdSchema.optional();

export const merchantStatuses = ["PENDING", "ACTIVE", "SUSPENDED", "CLOSED"] as const;
export const MerchantStatusSchema = z.enum(merchantStatuses);
export type MerchantStatus = z.infer<typeof MerchantStatusSchema>;

export const paymentStatuses = [
  "PENDING",
  "SETTLED",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "FAILED",
] as const;
export const PaymentStatusSchema = z.enum(paymentStatuses);
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;

export const invoiceStatuses = ["OPEN", "PAID", "CANCELLED", "EXPIRED"] as const;
export const InvoiceStatusSchema = z.enum(invoiceStatuses);
export type InvoiceStatus = z.infer<typeof InvoiceStatusSchema>;

export const escrowStatuses = [
  "CREATED",
  "FUNDED",
  "RELEASED",
  "REFUNDED",
  "DISPUTED",
  "RESOLVED",
] as const;
export const EscrowStatusSchema = z.enum(escrowStatuses);
export type EscrowStatus = z.infer<typeof EscrowStatusSchema>;

export const EscrowResolveSchema = z.object({
  releaseToPayee: z.boolean().optional(),
}).strict();
export type EscrowResolveInput = z.infer<typeof EscrowResolveSchema>;

export const refundStatuses = ["PENDING", "APPROVED", "EXECUTED", "REJECTED"] as const;
export const RefundStatusSchema = z.enum(refundStatuses);
export type RefundStatus = z.infer<typeof RefundStatusSchema>;

export const subscriptionStatuses = ["PENDING", "ACTIVE", "CANCELLED", "LAPSED"] as const;
export const SubscriptionStatusSchema = z.enum(subscriptionStatuses);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export const PaymentListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  status: PaymentStatusSchema.optional(),
});
export type PaymentListQuery = z.infer<typeof PaymentListQuerySchema>;

export const InvoiceListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  status: InvoiceStatusSchema.optional(),
});
export type InvoiceListQuery = z.infer<typeof InvoiceListQuerySchema>;

export const MerchantListQuerySchema = PaginationSchema.extend({
  status: MerchantStatusSchema.optional(),
});
export type MerchantListQuery = z.infer<typeof MerchantListQuerySchema>;

export const EscrowListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  status: EscrowStatusSchema.optional(),
});
export type EscrowListQuery = z.infer<typeof EscrowListQuerySchema>;

export const RefundListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  status: RefundStatusSchema.optional(),
});
export type RefundListQuery = z.infer<typeof RefundListQuerySchema>;

export const PaymentLinkListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
});
export type PaymentLinkListQuery = z.infer<typeof PaymentLinkListQuerySchema>;

export const SettlementListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
});
export type SettlementListQuery = z.infer<typeof SettlementListQuerySchema>;

export const SubscriptionPlanListQuerySchema = PaginationSchema.extend({
  merchantId: ResourceIdSchema,
});
export type SubscriptionPlanListQuery = z.infer<typeof SubscriptionPlanListQuerySchema>;

export const SubscriptionListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  subscriber: StellarAccountAddressSchema.optional(),
});
export type SubscriptionListQuery = z.infer<typeof SubscriptionListQuerySchema>;

export const AuditLogListQuerySchema = PaginationSchema.extend({
  action: z.string().min(1).max(128).optional(),
  entity: z.string().min(1).max(128).optional(),
});
export type AuditLogListQuery = z.infer<typeof AuditLogListQuerySchema>;

export const NotificationListQuerySchema = PaginationSchema.extend({
  merchantId: OptionalResourceIdSchema,
  unreadOnly: z.enum(["true", "false", "1", "0"])
    .transform((value) => value === "true" || value === "1")
    .optional(),
}).strict();
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;

export const userRoles = ["USER", "MERCHANT", "OPERATOR", "ADMIN"] as const;
export const UserRoleSchema = z.enum(userRoles);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const webhookEvents = [
  "payment.settled",
  "payment.refunded",
  "invoice.paid",
  "invoice.expired",
  "escrow.released",
  "escrow.disputed",
  "refund.requested",
  "refund.approved",
  "refund.rejected",
  "subscription.charged",
  "merchant.status_changed",
] as const;
export const WebhookEventSchema = z.enum(webhookEvents);
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;

export interface WebhookEventDataMap {
  "payment.settled": {
    paymentId: string;
    merchantId: string;
    txHash: string;
    contractPaymentId: string;
    ledger: number;
    amount: string;
    fee: string;
    net: string;
  };
  "payment.refunded": {
    paymentId: string;
    merchantId: string;
    contractPaymentId: string;
    refunded: string;
    amount: string;
    status: "PARTIALLY_REFUNDED" | "REFUNDED";
    txHash: string;
  };
  "invoice.paid": {
    invoiceId: string;
    number: string;
    merchantId: string;
    amount: string;
    paymentId: string | null;
    txHash: string;
    contractInvoiceId?: string;
    contractPaymentId?: string;
  };
  "invoice.expired": {
    invoiceId: string;
    number: string;
    merchantId: string;
    amount: string;
    dueAt: string;
    status: "EXPIRED";
    contractInvoiceId?: string;
    txHash?: string;
  };
  "escrow.released": {
    escrowId: string;
    merchantId: string;
    contractEscrowId: string;
    previousStatus: string;
    status: "RELEASED";
    resolved: boolean;
    amount: string;
    payerAddress: string;
    payeeAddress: string;
    arbiterAddress: string;
    txHash: string;
  };
  "escrow.disputed": {
    escrowId: string;
    merchantId: string;
    contractEscrowId: string;
    previousStatus: string;
    status: "DISPUTED";
    resolved: boolean;
    amount: string;
    payerAddress: string;
    payeeAddress: string;
    arbiterAddress: string;
    txHash: string;
  };
  "refund.requested": {
    refundId: string;
    paymentId: string;
    merchantId: string;
    amount: string;
    reason: string;
    contractRefundId: string;
    txHash: string;
  };
  "refund.approved": {
    refundId: string;
    paymentId: string;
    merchantId: string;
    amount: string;
    contractRefundId: string;
    txHash: string;
  };
  "refund.rejected": {
    refundId: string;
    paymentId: string;
    merchantId: string;
    amount: string;
    reason: string;
    contractRefundId: string;
    txHash: string;
  };
  "subscription.charged": {
    subscriptionId: string;
    planId: string;
    merchantId: string;
    contractSubId: string;
    amount: string;
    cyclesCharged: string;
    prepaid: string;
    status: string;
    txHash: string;
  };
  "merchant.status_changed": {
    merchantId: string;
    registryId: string | null;
    previousStatus: string;
    status: "ACTIVE" | "SUSPENDED" | "CLOSED";
    txHash?: string;
  };
}

export type WebhookEventData<Event extends WebhookEvent = WebhookEvent> =
  WebhookEventDataMap[Event];

export const notificationEventTypes = [
  "payment.settled",
  "payment.failed",
  "invoice.paid",
  "invoice.cancelled",
  "invoice.expired",
  "refund.requested",
  "refund.approved",
  "refund.rejected",
  "escrow.funded",
  "escrow.released",
  "escrow.refunded",
  "escrow.disputed",
  "escrow.resolved",
  "payment_link.redeemed",
  "merchant.approved",
  "merchant.suspended",
  "merchant.reactivated",
  "merchant.closed",
  "settlement.delayed",
  "settlement.failed",
  "general",
] as const;
export const NotificationEventTypeSchema = z.enum(notificationEventTypes);
export type NotificationEventType = z.infer<typeof NotificationEventTypeSchema>;

/** In-app inbox record returned by GET /v1/notifications. */
export interface NotificationRecord {
  id: string;
  userId: string | null;
  merchantId: string | null;
  channel: string;
  type: NotificationEventType | string;
  title: string;
  body: string;
  readAt: string | null;
  entityType: string | null;
  entityId: string | null;
  metadata: unknown;
  createdAt: string;
}

const email = z.string().email().max(320);
const password = z.string().min(10).max(128);

export const RegisterSchema = z.object({
  email,
  password,
  displayName: z.string().min(1).max(80).optional(),
});
export type RegisterInput = z.infer<typeof RegisterSchema>;

export const LoginSchema = z.object({ email, password });
export type LoginInput = z.infer<typeof LoginSchema>;

export const RequestPasswordResetSchema = z.object({ email });
export type RequestPasswordResetInput = z.infer<typeof RequestPasswordResetSchema>;

export const RequestEmailVerificationSchema = z.object({ email });
export type RequestEmailVerificationInput = z.infer<typeof RequestEmailVerificationSchema>;

const AccountTokenSchema = z.object({ token: z.string().min(32).max(128) });

export const VerifyEmailSchema = AccountTokenSchema;
export type VerifyEmailInput = z.infer<typeof VerifyEmailSchema>;

export const ResetPasswordSchema = AccountTokenSchema.extend({ newPassword: password });
export type ResetPasswordInput = z.infer<typeof ResetPasswordSchema>;

export const ChangePasswordSchema = z
  .object({ currentPassword: password, newPassword: password })
  .refine((value) => value.currentPassword !== value.newPassword, {
    path: ["newPassword"],
    message: "new password must differ from the current password",
  });
export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>;

export interface AccountActionAccepted {
  accepted: true;
}

export interface PasswordChanged {
  changed: true;
}

export const WalletChallengeSchema = z.object({
  address: StellarAddressSchema,
});
export type WalletChallengeInput = z.infer<typeof WalletChallengeSchema>;

export const WalletVerifySchema = z.object({
  address: StellarAddressSchema,
  nonce: z.string().min(16).max(128),
  signature: z.string().min(16).max(256),
});
export type WalletVerifyInput = z.infer<typeof WalletVerifySchema>;

/** Link shown on public checkout, so only web schemes are accepted. */
const HttpUrlSchema = z
  .string()
  .url()
  .max(200)
  .refine((value) => /^https?:\/\//i.test(value), "must be an http or https URL");

export const CreateMerchantSchema = z.object({
  name: z.string().min(1).max(64),
  ownerAddress: StellarAddressSchema,
  settlementAddress: StellarAddressSchema,
  feeBps: z.number().int().min(0).max(1000).default(250),
  website: HttpUrlSchema.optional(),
  description: z.string().max(500).optional(),
});
export type CreateMerchantInput = z.infer<typeof CreateMerchantSchema>;

export const UpdateMerchantSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  settlementAddress: StellarAddressSchema.optional(),
  website: HttpUrlSchema.nullable().optional(),
  description: z.string().max(500).nullable().optional(),
});
export type UpdateMerchantInput = z.infer<typeof UpdateMerchantSchema>;

export const UpdateMerchantSettlementSchema = z.object({
  settlementAddress: StellarAddressSchema,
});
export type UpdateMerchantSettlementInput = z.infer<typeof UpdateMerchantSettlementSchema>;

export const CreatePaymentSchema = z.object({
  merchantId: z.string().min(1),
  token: StellarContractAddressSchema,
  amount: PositiveAmountSchema,
  memo: z.string().max(64).optional(),
  payerAddress: StellarAddressSchema.optional(),
});
export type CreatePaymentInput = z.infer<typeof CreatePaymentSchema>;

export const ConfirmPaymentSchema = z.object({
  txHash: TxHashSchema,
  contractPaymentId: z.string().regex(/^\d+$/).optional(),
});
export type ConfirmPaymentInput = z.infer<typeof ConfirmPaymentSchema>;

export const PayInvoiceIntentSchema = z.object({
  payer: StellarAddressSchema,
});
export type PayInvoiceIntentInput = z.infer<typeof PayInvoiceIntentSchema>;

export const CreateInvoiceSchema = z.object({
  merchantId: z.string().min(1),
  token: StellarContractAddressSchema,
  amount: PositiveAmountSchema,
  /** Merchant-facing reference note (surfaced as `reference` on public checkout; on-chain memo is always `invoice.number`). */
  memo: z.string().max(64).optional(),
  dueAt: z.coerce.date(),
  customerEmail: email.optional(),
});
export type CreateInvoiceInput = z.infer<typeof CreateInvoiceSchema>;

export const PaymentLinkSlugSchema = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "use lowercase letters, digits and dashes");

export const CreatePaymentLinkSchema = z.object({
  merchantId: z.string().min(1),
  token: StellarContractAddressSchema,
  amount: PositiveAmountSchema,
  /** Merchant-facing reference note copied to redeemed invoices as `reference` (on-chain memo is always `invoice.number`). */
  memo: z.string().max(64).optional(),
  description: z.string().max(200).optional(),
  /** When the link stops accepting new payments. */
  expiresAt: z.coerce.date().optional(),
  /** Optional cap on redemptions; omit for unlimited. */
  maxUses: z.number().int().min(1).max(100_000).optional(),
  /** Optional caller-chosen slug; generated when omitted. */
  slug: PaymentLinkSlugSchema.optional(),
});
export type CreatePaymentLinkInput = z.infer<typeof CreatePaymentLinkSchema>;

export const UpdatePaymentLinkSchema = z
  .object({
    active: z.boolean().optional(),
    description: z.string().max(200).nullable().optional(),
    expiresAt: z.coerce.date().nullable().optional(),
    maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "at least one field is required");
export type UpdatePaymentLinkInput = z.infer<typeof UpdatePaymentLinkSchema>;

export interface PaymentLinkRecord {
  id: string;
  merchantId: string;
  slug: string;
  token: string;
  amount: string;
  memo: string | null;
  description: string | null;
  active: boolean;
  expiresAt: string | null;
  maxUses: number | null;
  uses: number;
  createdAt: string;
  updatedAt: string;
}

/** Public view of a payment link plus merchant branding and the resolved asset. */
export interface PublicPaymentLinkRecord extends PaymentLinkRecord {
  merchantName: string;
  merchantWebsite: string | null;
  merchantDescription: string | null;
  asset: AssetRecord;
  /** False when the link is expired, inactive or exhausted. */
  redeemable: boolean;
}

/** Maximum window between creating an escrow and its `releaseAt` timestamp. */
export const ESCROW_MAX_RELEASE_HORIZON_DAYS = 365;
export const ESCROW_MAX_RELEASE_HORIZON_MS =
  ESCROW_MAX_RELEASE_HORIZON_DAYS * 24 * 60 * 60 * 1000;

/**
 * Returns why `releaseAt` is invalid for a new escrow, or `null` when it is
 * strictly in the future and within the release horizon. Mirrors
 * `validation::require_future_within` in `wpay-common`.
 */
export function escrowReleaseAtError(releaseAt: Date, nowMs: number = Date.now()): string | null {
  const releaseMs = releaseAt.getTime();
  if (releaseMs <= nowMs) {
    return "releaseAt must be in the future";
  }
  if (releaseMs - nowMs > ESCROW_MAX_RELEASE_HORIZON_MS) {
    return `releaseAt must be no more than ${ESCROW_MAX_RELEASE_HORIZON_DAYS} days in the future`;
  }
  return null;
}

export const CreateEscrowSchema = z.object({
  merchantId: z.string().min(1),
  payerAddress: StellarAddressSchema,
  payeeAddress: StellarAddressSchema,
  arbiterAddress: StellarAddressSchema,
  token: StellarContractAddressSchema,
  amount: PositiveAmountSchema,
  releaseAt: z.coerce.date(),
}).superRefine((value, ctx) => {
  const message = escrowReleaseAtError(value.releaseAt);
  if (message) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["releaseAt"], message });
  }
});
export type CreateEscrowInput = z.infer<typeof CreateEscrowSchema>;

export const RefundReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) => !/[\u0000-\u001f\u007f]/.test(value),
    "reason must not contain control characters",
  );

export const RequestRefundSchema = z.object({
  paymentId: z.string().min(1),
  amount: PositiveAmountSchema,
  reason: RefundReasonSchema,
});
export type RequestRefundInput = z.infer<typeof RequestRefundSchema>;

export const RejectRefundSchema = z.object({
  reason: RefundReasonSchema.optional(),
}).strict();
export type RejectRefundInput = z.infer<typeof RejectRefundSchema>;

export const PlanAmountSchema = PositiveAmountSchema.refine(
  (value) => BigInt(value) <= SUBSCRIPTION_MAX_PLAN_AMOUNT,
  "amount exceeds the maximum plan amount",
);

export const CreatePlanSchema = z.object({
  merchantId: z.string().min(1),
  token: StellarContractAddressSchema,
  amount: PlanAmountSchema,
  intervalSecs: z
    .number()
    .int()
    .min(SUBSCRIPTION_MIN_INTERVAL_SECS)
    .max(SUBSCRIPTION_MAX_INTERVAL_SECS),
});
export type CreatePlanInput = z.infer<typeof CreatePlanSchema>;

export const SubscribeSchema = z.object({
  planId: z.string().min(1),
  subscriber: StellarAddressSchema,
  cycles: z.number().int().min(1).max(SUBSCRIPTION_MAX_CYCLES),
});
export type SubscribeInput = z.infer<typeof SubscribeSchema>;

export const TopUpSubscriptionSchema = z.object({
  cycles: z.number().int().min(1).max(SUBSCRIPTION_MAX_CYCLES),
});
export type TopUpSubscriptionInput = z.infer<typeof TopUpSubscriptionSchema>;

export const CreateWebhookSchema = z.object({
  merchantId: z.string().min(1),
  url: z.string().url().max(500),
  events: z.array(WebhookEventSchema).min(1),
});
export type CreateWebhookInput = z.infer<typeof CreateWebhookSchema>;

export const UpdateWebhookSchema = z
  .object({
    url: z.string().url().max(500).optional(),
    events: z.array(WebhookEventSchema).min(1).optional(),
    active: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "at least one field must be provided");
export type UpdateWebhookInput = z.infer<typeof UpdateWebhookSchema>;

/**
 * Canonical API key scopes. Resource endpoints require `<resource>:read` for
 * GET/HEAD and `<resource>:write` for mutations. Staff APIs use admin:read and
 * admin:write. The wildcard `*` is reserved for migration backfills and is
 * never accepted from callers.
 */
export const apiKeyScopes = [
  "profile:read",
  "profile:write",
  "merchants:read",
  "merchants:write",
  "payments:read",
  "payments:write",
  "invoices:read",
  "invoices:write",
  "payment-links:read",
  "payment-links:write",
  "escrows:read",
  "escrows:write",
  "refunds:read",
  "refunds:write",
  "subscriptions:read",
  "subscriptions:write",
  "settlements:read",
  "settlements:write",
  "treasury:read",
  "treasury:write",
  "webhooks:read",
  "webhooks:write",
  "notifications:read",
  "notifications:write",
  "analytics:read",
  "api-keys:read",
  "api-keys:write",
  "admin:read",
  "admin:write",
] as const;
export const ApiKeyScopeSchema = z.enum(apiKeyScopes);
export type ApiKeyScope = z.infer<typeof ApiKeyScopeSchema>;

/** Least-privilege default granted to keys created without explicit scopes. */
export const DEFAULT_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  "profile:read",
  "merchants:read",
  "payments:read",
  "invoices:read",
  "payment-links:read",
  "escrows:read",
  "refunds:read",
  "subscriptions:read",
  "settlements:read",
  "treasury:read",
  "webhooks:read",
  "notifications:read",
  "analytics:read",
];

export const IdempotencyKeySchema = z
  .string()
  .min(1, "Idempotency-Key must be 1-255 characters")
  .max(255, "Idempotency-Key must be 1-255 characters")
  .regex(/^[A-Za-z0-9._:-]+$/, "Idempotency-Key contains invalid characters");

export const CreateApiKeySchema = z.object({
  name: z.string().min(1).max(60),
  merchantId: z.string().optional(),
  scopes: z.array(ApiKeyScopeSchema).min(1).max(apiKeyScopes.length).optional(),
});
export type CreateApiKeyInput = z.infer<typeof CreateApiKeySchema>;

/** Allow-all marker for a wildcard scope check; callers can never request it. */
export const API_KEY_WILDCARD_SCOPE = "*";

export interface MerchantRecord {
  id: string;
  registryId: string | null;
  name: string;
  ownerAddress: string;
  settlementAddress: string;
  feeBps: number;
  status: MerchantStatus;
  website: string | null;
  description: string | null;
  createdAt: string;
}

export interface PaymentRecord {
  id: string;
  merchantId: string;
  payerAddress: string;
  token: string;
  amount: string;
  fee: string;
  net: string;
  feeDrift: boolean;
  refunded: string;
  status: PaymentStatus;
  memo: string | null;
  txHash: string | null;
  contractPaymentId: string | null;
  createdAt: string;
  settledAt: string | null;
}

export interface EffectiveFeeRate {
  feeBps: number;
  source: "fee_manager" | "database_fallback";
}

export interface InvoiceRecord {
  id: string;
  number: string;
  merchantId: string;
  token: string;
  amount: string;
  memo: string | null;
  status: InvoiceStatus;
  dueAt: string;
  paidAt: string | null;
  paymentId: string | null;
  contractInvoiceId: string | null;
  contractPaymentId: string | null;
  txHash: string | null;
  customerEmail: string | null;
  createdAt: string;
}

/** Public checkout view: invoice plus merchant details and the platform fee split. */
export interface PublicInvoiceRecord extends InvoiceRecord {
  /**
   * Canonical on-chain `PaymentRouter` memo submitted by `payIntent` and
   * verified by `confirmPayment`. Always equals `number`.
   */
  memo: string;
  /**
   * Optional merchant-supplied reference note (from `CreateInvoiceSchema.memo`
   * or `CreatePaymentLinkSchema.memo`). Displayed separately from the chain `memo`.
   */
  reference: string | null;
  merchantName: string;
  merchantWebsite: string | null;
  merchantDescription: string | null;
  feeBps: number;
  fee: string;
  net: string;
  /** Resolved asset (code, issuer, network, verification) for this invoice. */
  asset: AssetRecord;
  /** Set when the invoice was created by redeeming a payment link. */
  paymentLinkId: string | null;
}

export type EscrowParticipantRole = "PAYER" | "PAYEE" | "ARBITER";
export type EscrowAction = "release" | "refund" | "dispute" | "resolve";

export interface EscrowRecord {
  id: string;
  merchantId: string;
  payerAddress: string;
  payeeAddress: string;
  arbiterAddress: string;
  token: string;
  amount: string;
  releaseAt: string;
  status: EscrowStatus;
  contractEscrowId: string | null;
  createdAt: string;
  /** Recorded escrow roles held by the authenticated wallet, if any. */
  viewerRoles: EscrowParticipantRole[];
  /**
   * Action intents the authenticated caller may request now, based on their
   * recorded role (or staff resolve access), escrow state and release time.
   * The contract remains the final authority when the transaction is signed.
   */
  allowedActions: EscrowAction[];
}

export interface RefundRecord {
  id: string;
  paymentId: string;
  merchantId: string;
  payerAddress: string;
  token: string;
  amount: string;
  reason: string;
  status: RefundStatus;
  contractRefundId: string | null;
  txHash: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface SubscriptionPlanRecord {
  id: string;
  merchantId: string;
  token: string;
  amount: string;
  intervalSecs: number;
  active: boolean;
  planIdOnChain: string | null;
  createdAt: string;
}

export interface SubscriptionRecord {
  id: string;
  planId: string;
  subscriber: string;
  prepaid: string;
  cyclesCharged: number;
  nextDueAt: string;
  status: SubscriptionStatus;
  createdAt: string;
}

/** Envelope returned by every list endpoint. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ApiErrorBody {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  requestId?: string;
}

/** Unsigned transaction the client must sign and submit. */
export interface TransactionIntent {
  xdr: string;
  networkPassphrase: string;
  contractId: string;
  method: string;
  description: string;
  /** Set when the intent is tied to a pending database row (e.g. an invoice). */
  paymentId?: string;
}
