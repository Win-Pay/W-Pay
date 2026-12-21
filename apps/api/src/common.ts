import {
  ArgumentMetadata,
  BadRequestException,
  CanActivate,
  ConflictException,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NestMiddleware,
  PipeTransform,
  SetMetadata,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import type { Request, Response, NextFunction } from "express";
import { createHash, randomBytes } from "node:crypto";
import type { ZodSchema } from "zod";
import type { UserRole } from "@wpay/types";
import { decodeCursor } from "@wpay/shared";
import { APP_CONFIG, type AppConfig } from "./config";
import { PrismaService } from "./prisma.service";
import {
  MemoryRateLimitStore,
  RedisRateLimitStore,
  createRedisClient,
  type RateLimitStore,
} from "./rate-limit.store";
import { recordHttpRequest, recordRateLimitRejection } from "./http-metrics";
import { requestContext } from "./request-context";

/* ------------------------------------------------------------------ */
/* Request user                                                        */
/* ------------------------------------------------------------------ */

export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
  stellarAddress: string | null;
  /** When authenticated with an API key, the merchant it is scoped to. */
  scopedMerchantId: string | null;
  viaApiKey: boolean;
  /** Granted API key scopes; JWT users carry the wildcard `*`. */
  scopes?: string[];
}

/** Requires a linked wallet before building a wallet-signed transaction intent. */
export function requireStellarAddress(user: AuthUser): string {
  if (!user.stellarAddress) {
    throw new BadRequestException("a linked Stellar address is required for this action");
  }
  return user.stellarAddress;
}

export function requireWalletAddress(
  user: AuthUser,
  expectedAddress: string,
  message: string,
): string {
  const address = requireStellarAddress(user);
  if (address !== expectedAddress) throw new ForbiddenException(message);
  return address;
}

/**
 * Decodes an opaque page cursor emitted by `encodeCursor` into a Prisma
 * `cursor` clause. Invalid cursors are a client error, never a 500.
 */
export function pageCursor(
  cursor: string | undefined,
): { cursor: { id: string }; skip: number } | null {
  if (!cursor) return null;
  try {
    return { cursor: { id: decodeCursor(cursor) }, skip: 1 };
  } catch {
    throw new BadRequestException({
      statusCode: 400,
      code: "VALIDATION_FAILED",
      message: "invalid cursor",
    });
  }
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthUser => {
    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    if (!request.user) throw new UnauthorizedException("authentication required");
    return request.user;
  },
);

/* ------------------------------------------------------------------ */
/* Metadata + guards                                                  */
/* ------------------------------------------------------------------ */

export const IS_PUBLIC = "wpay:isPublic";
export const ROLES_KEY = "wpay:roles";
export const SCOPES_KEY = "wpay:scopes";

export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);
export const Roles = (...roles: UserRole[]): MethodDecorator & ClassDecorator =>
  SetMetadata(ROLES_KEY, roles);
export const Scopes = (...scopes: string[]): MethodDecorator & ClassDecorator =>
  SetMetadata(SCOPES_KEY, scopes);

/** True when a key scope list satisfies the required scope. */
export function hasApiKeyScope(granted: readonly string[], required: string): boolean {
  if (granted.includes("*") || granted.includes(required)) return true;
  const [resource] = required.split(":");
  return granted.includes(`${resource}:*`);
}

/**
 * Central route-to-scope map. Explicit `@Scopes(...)` metadata wins; otherwise
 * resource read/write scopes are derived from the route root and HTTP method.
 * Staff APIs require admin scopes so a limited key owned by an admin cannot
 * silently perform staff writes.
 */
export function requiredScopesForRequest(
  path: string,
  method: string,
): string[] {
  const normalized = path.split("?")[0]!.replace(/^\/v1(?=\/|$)/, "").replace(/^\/+/, "");
  const root = normalized.split("/")[0] ?? "";
  const read = method === "GET" || method === "HEAD" || method === "OPTIONS";
  if (root === "auth") return [normalized === "auth/me" ? "profile:read" : "profile:write"];
  if (root === "assets") return ["merchants:read"];
  if (root === "transactions") return ["payments:write"];
  if (root === "admin" || root === "internal") return [read ? "admin:read" : "admin:write"];
  const resources = new Map<string, string>([
    ["merchants", "merchants"],
    ["payments", "payments"],
    ["invoices", "invoices"],
    ["payment-links", "payment-links"],
    ["escrows", "escrows"],
    ["refunds", "refunds"],
    ["subscriptions", "subscriptions"],
    ["settlements", "settlements"],
    ["treasury", "treasury"],
    ["webhooks", "webhooks"],
    ["notifications", "notifications"],
    ["analytics", "analytics"],
    ["api-keys", "api-keys"],
  ]);
  const resource = resources.get(root);
  if (resource) return [`${resource}:${read ? "read" : "write"}`];
  return [read ? "admin:read" : "admin:write"];
}

const WALLET_ACCOUNT_EMAIL = /^wallet_[A-Za-z0-9]+@wpay\.local$/;

/**
 * One rule for the effective role on every auth path (wallet login, refresh,
 * JWT access tokens, API keys):
 *  1. An address in ADMIN_ADDRESSES is ADMIN while it stays listed.
 *  2. A wallet-created account (email `wallet_<id>@wpay.local`) only holds ADMIN
 *     through that allowlist, so a stored ADMIN is ignored once the address is
 *     removed.
 *  3. Any other account keeps its stored role, which is how seeded email
 *     admins work.
 */
export function resolveEffectiveRole(
  user: { role: string; email?: string | null; stellarAddress: string | null },
  adminAddresses: readonly string[] = [],
): UserRole {
  if (user.stellarAddress && adminAddresses.includes(user.stellarAddress)) return "ADMIN";
  if (user.role === "ADMIN" && WALLET_ACCOUNT_EMAIL.test(user.email ?? "")) return "USER";
  return user.role as UserRole;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<
      Request & { user?: AuthUser }
    >();
    const authorization = request.header("authorization");

    if (authorization?.startsWith("Bearer ")) {
      const token = authorization.slice("Bearer ".length);
      try {
        const payload = await this.jwt.verifyAsync<{
          sub: string;
          email: string;
          role: UserRole;
          address: string | null;
          tv?: number;
        }>(token, { algorithms: ["HS256"] });
        // The version lives in Postgres, so every replica agrees. A lookup
        // failure falls into the catch below and rejects the request.
        const current = await this.prisma.user.findUnique({
          where: { id: payload.sub },
          select: { tokenVersion: true, role: true, email: true, stellarAddress: true },
        });
        if (!current || current.tokenVersion !== (payload.tv ?? 0)) {
          throw new UnauthorizedException("token revoked");
        }
        // Re-evaluate the role on every request instead of trusting the claim,
        // so removing an address from ADMIN_ADDRESSES takes effect at once.
        const role = resolveEffectiveRole(
          {
            role: current.role ?? payload.role,
            email: current.email ?? payload.email,
            stellarAddress:
              current.stellarAddress !== undefined ? current.stellarAddress : payload.address,
          },
          this.config.adminAddresses,
        );
        request.user = {
          id: payload.sub,
          email: payload.email,
          role,
          stellarAddress: payload.address ?? null,
          scopedMerchantId: null,
          viaApiKey: false,
          scopes: ["*"],
        };
        return true;
      } catch {
        throw new UnauthorizedException("invalid or expired token");
      }
    }

    const apiKey = request.header("x-api-key");
    if (apiKey) {
      const record = await this.prisma.apiKey.findFirst({
        where: { prefix: apiKeyPrefix(apiKey), keyHash: hashApiKey(apiKey), revokedAt: null },
        include: { user: true },
      });
      if (!record) throw new UnauthorizedException("invalid API key");
      request.user = {
        id: record.user.id,
        email: record.user.email,
        role: resolveEffectiveRole(record.user, this.config.adminAddresses),
        stellarAddress: record.user.stellarAddress,
        scopedMerchantId: record.merchantId,
        viaApiKey: true,
        scopes: record.scopes ?? [],
      };
      const requestPath = `${request.baseUrl ?? ""}${
        (request as Request & { route?: { path?: string } }).route?.path ?? request.path ?? request.url ?? ""
      }`;
      const explicit = this.reflector.getAllAndOverride<string[]>(SCOPES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      const required = explicit?.length
        ? explicit
        : requiredScopesForRequest(requestPath, request.method);
      const missing = required.filter((scope) => !hasApiKeyScope(record.scopes ?? [], scope));
      if (missing.length > 0) {
        throw new ForbiddenException({
          statusCode: 403,
          code: "INSUFFICIENT_SCOPE",
          message: `API key is missing required scope: ${missing.join(", ")}`,
        });
      }
      void this.prisma.apiKey
        .update({
          where: { id: record.id },
          data: { lastUsedAt: new Date() },
        })
        .catch(() => undefined);
      return true;
    }

    throw new UnauthorizedException("authentication required");
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;
    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const user = request.user;
    if (!user) return false;
    if (user.role === "ADMIN" || required.includes(user.role)) return true;
    throw new ForbiddenException("insufficient role");
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting (fixed window, Redis-backed with in-process fallback) */
/* ------------------------------------------------------------------ */

@Injectable()
export class RateLimitGuard implements CanActivate {
  /**
   * Counters live in Redis when REDIS_URL is set, so the quota is shared by
   * every replica. Without it the guard falls back to an in-process store,
   * which is correct for a single replica and for local development.
   */
  private readonly store: RateLimitStore;
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.limit = config.env.RATE_LIMIT_PER_MINUTE;
    this.windowMs = config.env.RATE_LIMIT_WINDOW_MS;
    this.store = config.env.REDIS_URL
      ? new RedisRateLimitStore(createRedisClient(config.env.REDIS_URL))
      : new MemoryRateLimitStore();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    if (request.method === "OPTIONS") return true;
    const key = request.user?.id ?? request.ip ?? "anonymous";
    const decision = await this.store.hit(key, this.windowMs);
    if (decision.count > this.limit) {
      recordRateLimitRejection();
      const response = context.switchToHttp().getResponse<Response>();
      const retryAfter = Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1000));
      response.setHeader("retry-after", String(retryAfter));
      throw new HttpException(
        { statusCode: 429, code: "RATE_LIMITED", message: "too many requests", retryAfter },
        429,
      );
    }
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* Validation, serialization, request logging                          */
/* ------------------------------------------------------------------ */

@Injectable()
export class ZodPipe implements PipeTransform {
  constructor(private readonly schema: ZodSchema) {}

  transform(value: unknown, _metadata: ArgumentMetadata): unknown {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        statusCode: 400,
        code: "VALIDATION_FAILED",
        message: "request validation failed",
        details: result.error.flatten(),
      });
    }
    return result.data;
  }
}

/** Converts BigInt (i128 amounts) to strings so responses serialize. */
export function serializeBigInts<T>(value: T): T {
  if (typeof value === "bigint") return value.toString() as unknown as T;
  if (Array.isArray(value)) return value.map((entry) => serializeBigInts(entry)) as unknown as T;
  if (value instanceof Date) return value as unknown as T;
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = serializeBigInts(entry);
    }
    return result as T;
  }
  return value;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** Keeps a caller-supplied correlation id only if it is short and log-safe. */
export function resolveRequestId(header: string | undefined): string {
  return header !== undefined && REQUEST_ID_PATTERN.test(header)
    ? header
    : randomBytes(8).toString("hex");
}

@Injectable()
export class RequestLogger implements NestMiddleware {
  private readonly logger = new Logger("http");

  use(request: Request, response: Response, next: NextFunction): void {
    const id = resolveRequestId(request.header("x-request-id"));
    const context: { ip: string | null; requestId: string; errorCode?: string } = {
      ip: request.ip ?? null,
      requestId: id,
    };
    response.setHeader("x-request-id", id);
    const startedAt = process.hrtime.bigint();
    response.on("finish", () => {
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      // Pattern such as `/v1/payments/:id`, never the raw path or its ids.
      const pattern = (request as Request & { route?: { path?: unknown } }).route?.path;
      const route = typeof pattern === "string" ? pattern : "unmatched";
      recordHttpRequest({
        method: request.method,
        route,
        status: response.statusCode,
        durationSeconds,
      });
      const user = (request as Request & { user?: AuthUser }).user;
      // Only the kind of caller is logged: no tokens, keys, emails or ids.
      this.logger.log(
        JSON.stringify({
          event: "http_request",
          requestId: id,
          method: request.method,
          route,
          status: response.statusCode,
          durationMs: Math.round(durationSeconds * 1000),
          principal: user ? (user.viaApiKey ? "api_key" : "user") : "anonymous",
          ...(context.errorCode ? { code: context.errorCode } : {}),
        }),
      );
    });
    requestContext.run(context, () => next());
  }
}

/* ------------------------------------------------------------------ */
/* API keys + access rules                                             */
/* ------------------------------------------------------------------ */

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function apiKeyPrefix(key: string): string {
  return key.slice(0, 12);
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = `wpay_${randomBytes(24).toString("base64url")}`;
  return { key, prefix: apiKeyPrefix(key), hash: hashApiKey(key) };
}

export interface MerchantScope {
  id: string;
  ownerUserId: string | null;
}

/**
 * Access rule shared by merchant-scoped endpoints: admins/operators see
 * everything, API keys see their merchant (or all if unscoped), and a user sees
 * the merchants they own.
 */
export function canAccessMerchant(
  user: Pick<AuthUser, "id" | "role" | "scopedMerchantId" | "viaApiKey">,
  merchant: MerchantScope,
): boolean {
  if (user.role === "ADMIN" || user.role === "OPERATOR") return true;
  if (user.viaApiKey && user.scopedMerchantId !== null) {
    return user.scopedMerchantId === merchant.id;
  }
  return merchant.ownerUserId === user.id;
}

/**
 * Prisma `where` fragment for a list of merchants, using the same rule as
 * `canAccessMerchant`: staff see everything, a merchant-scoped API key sees only
 * its merchant, everyone else sees what they own. Never returns `undefined`
 * values, which Prisma would treat as "no filter" and widen the scope.
 */
export function merchantScopeWhere(
  user: Pick<AuthUser, "id" | "role" | "scopedMerchantId" | "viaApiKey">,
): { id: string } | { ownerUserId: string } | Record<string, never> {
  if (user.role === "ADMIN" || user.role === "OPERATOR") return {};
  if (user.viaApiKey && user.scopedMerchantId !== null) return { id: user.scopedMerchantId };
  return { ownerUserId: user.id };
}

export function requireMerchantAccess(
  user: Pick<AuthUser, "id" | "role" | "scopedMerchantId" | "viaApiKey">,
  merchant: MerchantScope,
): void {
  if (!canAccessMerchant(user, merchant)) throw new ForbiddenException("merchant access denied");
}

/**
 * Shared merchant lifecycle policy for payable/collection flows.
 * Only ACTIVE merchants may issue new payment flows (payments, invoices,
 * payment links, escrows, subscriptions). Refunds and settlement of already
 * collected funds remain permitted during SUSPENDED/CLOSED states so existing
 * obligations can still be settled or refunded.
 */
export function assertMerchantActive(
  merchant: { status: string },
  action = "perform this action",
): void {
  if (merchant.status === "ACTIVE") return;
  throw new ConflictException({
    statusCode: 409,
    code: "MERCHANT_NOT_ACTIVE",
    message: `merchant is not active (status: ${merchant.status}); cannot ${action}`,
  });
}

/**
 * Fails closed unless the caller has a verified Stellar address matching the
 * target subscriber, and respects merchant-scoped API key boundaries.
 */
export function requireSubscriberOwnership(
  user: AuthUser,
  subscriber: string,
  merchantId?: string,
  message = "subscriber must match the authenticated wallet",
): string {
  if (
    user.viaApiKey &&
    user.scopedMerchantId !== null &&
    merchantId !== undefined &&
    user.scopedMerchantId !== merchantId
  ) {
    throw new ForbiddenException("merchant access denied");
  }
  return requireWalletAddress(user, subscriber, message);
}

/** Wrap a promise so a failing side effect never breaks the request. */
export function fireAndForget(promise: Promise<unknown>, onError?: (error: unknown) => void): void {
  promise.catch((error: unknown) => onError?.(error));
}
