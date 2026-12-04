/**
 * Environment-independent configuration plus validated server env parsing.
 *
 * Nothing here reads `process.env` at import time: the same module is bundled
 * into the browser apps, where `process` may not exist.
 */
import { z } from "zod";

export type StellarNetwork = "futurenet" | "testnet" | "mainnet";

export interface NetworkConfig {
  name: StellarNetwork;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  explorerUrl: string;
  friendbotUrl: string | null;
}

export const NETWORKS: Record<StellarNetwork, NetworkConfig> = {
  futurenet: {
    name: "futurenet",
    networkPassphrase: "Test SDF Future Network ; October 2022",
    rpcUrl: "https://rpc-futurenet.stellar.org",
    horizonUrl: "https://horizon-futurenet.stellar.org",
    explorerUrl: "https://stellar.expert/explorer/futurenet",
    friendbotUrl: "https://friendbot-futurenet.stellar.org",
  },
  testnet: {
    name: "testnet",
    networkPassphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    explorerUrl: "https://stellar.expert/explorer/testnet",
    friendbotUrl: "https://friendbot.stellar.org",
  },
  mainnet: {
    name: "mainnet",
    networkPassphrase: "Public Global Stellar Network ; September 2015",
    rpcUrl: "https://soroban-rpc.stellar.org",
    horizonUrl: "https://horizon.stellar.org",
    explorerUrl: "https://stellar.expert/explorer/public",
    friendbotUrl: null,
  },
};

export function networkConfig(name: string | undefined): NetworkConfig {
  const key = (name ?? "testnet") as StellarNetwork;
  const config = NETWORKS[key];
  if (!config) {
    throw new Error(`unknown STELLAR_NETWORK "${name}" (expected futurenet, testnet or mainnet)`);
  }
  return config;
}

/** Names of every contract, matching the crate names without the prefix. */
export const CONTRACT_NAMES = [
  "paymentRouter",
  "invoiceManager",
  "escrowManager",
  "refundManager",
  "subscriptionManager",
  "settlementManager",
  "merchantRegistry",
  "treasuryVault",
  "feeManager",
  "configurationManager",
  "emergencyPause",
  "roleManager",
  "upgradeManager",
  "priceOracle",
  "governance",
  "impactNft",
] as const;

export type ContractName = (typeof CONTRACT_NAMES)[number];
export type ContractIds = Partial<Record<ContractName, string>>;

/** Env var name for a contract, e.g. paymentRouter -> CONTRACT_PAYMENT_ROUTER_ID. */
export function contractEnvVar(name: ContractName): string {
  const snake = name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  return `CONTRACT_${snake}_ID`;
}

export function contractsFromEnv(env: NodeJS.ProcessEnv | Record<string, string | undefined>): ContractIds {
  const ids: ContractIds = {};
  for (const name of CONTRACT_NAMES) {
    const value = env[contractEnvVar(name)];
    if (value) ids[name] = value;
  }
  return ids;
}

export function requireContract(ids: ContractIds, name: ContractName): string {
  const id = ids[name];
  if (!id) {
    throw new Error(
      `contract ${name} is not configured; set ${contractEnvVar(name)} after deploying it`,
    );
  }
  return id;
}

const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);

export const ServerEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().regex(/^\d+[smhd]?$/, "use a duration such as 900, 15m, 1h or 7d").default("1h"),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  STELLAR_NETWORK: z.enum(["futurenet", "testnet", "mainnet"]).default("testnet"),
  STELLAR_RPC_URL: z.string().url().optional(),
  STELLAR_HORIZON_URL: z.string().url().optional(),
  SOROBAN_SOURCE_SECRET: z.string().min(1).optional(),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  WEB_PUBLIC_URL: z.string().url().default("http://localhost:3000"),
  /** Additional browser origins allowed by CORS, comma-separated. */
  CORS_ORIGINS: z.string().optional(),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  /**
   * Automatic settlement mode. `off` never batches, `prepare` creates durable
   * batches and intents for an operator, `execute` also signs and submits with
   * the dedicated SOROBAN_SOURCE_SECRET operator key.
   */
  SETTLEMENT_AUTOMATION: z.enum(["off", "prepare", "execute"]).default("off"),
  /** Only payments settled longer ago than this are batched. */
  SETTLEMENT_HOLD_HOURS: z.coerce.number().int().min(0).max(720).default(24),
  /** Maximum payees per automatic window (contract/API cap is 20). */
  SETTLEMENT_MAX_ENTRIES: z.coerce.number().int().min(1).max(20).default(20),
  /** On-chain transactions attempted per automatic execution pass. */
  SETTLEMENT_MAX_STEPS: z.coerce.number().int().min(1).max(20).default(5),
  /** Base delay between automatic execution retries; doubles per attempt. */
  SETTLEMENT_RETRY_MINUTES: z.coerce.number().int().min(1).max(1_440).default(30),
  /** Alert when a batch is still not executed after this many minutes. */
  SETTLEMENT_DELAY_ALERT_MINUTES: z.coerce.number().int().min(1).max(10_080).default(120),
  /** Operator address used to prepare intents when no signer secret is set. */
  SETTLEMENT_OPERATOR_ADDRESS: address.optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /** Enables the shared rate-limit counters; unset means in-process counters. */
  REDIS_URL: z.string().url().optional(),
  /** Explicit opt-in required to run production with per-process limits. */
  ALLOW_IN_MEMORY_RATE_LIMIT: z.enum(["0", "1"]).default("0"),
  /** Express `trust proxy` hop count; defaults to 1 in production behind Caddy/ingress. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  /** SameSite mode for the refresh/CSRF cookies; defaults to `none` in production. */
  REFRESH_COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).optional(),
  /** Optional parent domain for cookies in a first-party deployment. */
  COOKIE_DOMAIN: z.string().min(1).optional(),
  ADMIN_ADDRESSES: z.string().default(""),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
});

export type ServerEnv = z.infer<typeof ServerEnvSchema>;

export function parseServerEnv(env: NodeJS.ProcessEnv): {
  env: ServerEnv;
  contracts: ContractIds;
  adminAddresses: string[];
} {
  const parsed = ServerEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid environment: ${issues}`);
  }
  const adminAddresses = parsed.data.ADMIN_ADDRESSES.split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const candidate of adminAddresses) {
    if (!address.safeParse(candidate).success) {
      throw new Error(`ADMIN_ADDRESSES contains an invalid address: ${candidate}`);
    }
  }
  if (parsed.data.SETTLEMENT_AUTOMATION !== "off") {
    if (!parsed.data.SOROBAN_SOURCE_SECRET && !parsed.data.SETTLEMENT_OPERATOR_ADDRESS) {
      throw new Error(
        "SETTLEMENT_AUTOMATION requires SOROBAN_SOURCE_SECRET or SETTLEMENT_OPERATOR_ADDRESS so intents have an operator",
      );
    }
    if (parsed.data.SETTLEMENT_AUTOMATION === "execute" && !parsed.data.SOROBAN_SOURCE_SECRET) {
      throw new Error(
        "SETTLEMENT_AUTOMATION=execute requires a dedicated SOROBAN_SOURCE_SECRET operator signer",
      );
    }
  }
  return { env: parsed.data, contracts: contractsFromEnv(env), adminAddresses };
}

/** Fee in stroops for `amount` at `bps`, rounded down (matches FeeManager). */
export function feeFor(amount: bigint, bps: number): bigint {
  if (bps < 0 || bps > 1000) throw new Error("fee bps must be between 0 and 1000");
  if (amount < 0n) throw new Error("amount must not be negative");
  return (amount * BigInt(bps)) / 10_000n;
}

export function splitAmount(amount: bigint, bps: number): { fee: bigint; net: bigint } {
  const fee = feeFor(amount, bps);
  return { fee, net: amount - fee };
}

/** Converts a human decimal string ("12.5") into stroops for 7-decimal assets. */
export function toStroops(value: string, decimals = 7): bigint {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error(`invalid decimal amount: ${value}`);
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) {
    throw new Error(`too many decimal places for ${decimals}-decimal asset`);
  }
  const padded = fraction.padEnd(decimals, "0");
  return BigInt(whole + padded);
}

export function fromStroops(value: bigint, decimals = 7): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Stellar asset registry.
 *
 * Assets are addressed on chain by their Stellar Asset Contract (SAC) id, not
 * by ticker. The registry is curated: an asset is only `verified` when both its
 * issuer account and its SAC id on the given network are the canonical values.
 * Anything else is reported as unverified so a checkout can never present an
 * impostor token as USDC.
 */
export type AssetType = "native" | "credit_alphanum4" | "credit_alphanum12";
export type AssetRiskLevel = "low" | "medium" | "high";

export interface StellarAssetDefinition {
  code: string;
  /** Issuer account (G...); null for native XLM. */
  issuer: string | null;
  network: StellarNetwork;
  type: AssetType;
  /** Deployed Stellar Asset Contract id (C...); null for an undeployed asset. */
  contractId: string | null;
  decimals: number;
  /** Curated issuer + SAC match. Unverified assets are never presented as trusted. */
  verified: boolean;
  riskLevel: AssetRiskLevel;
  /** A trustline is required on a classic Stellar account before receiving it. */
  trustlineRequired: boolean;
  label: string;
}

const USDC_MAINNET_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDC_TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

/**
 * Curated, network-scoped assets. XLM has no issuer and no trustline. USDC is
 * Circle's native Stellar issuance; the SAC ids come from Circle's published
 * contract list (mainnet `CCW67…MI75`, testnet `CBIEL…DAMA`).
 */
export const STELLAR_ASSETS: readonly StellarAssetDefinition[] = [
  {
    code: "XLM",
    issuer: null,
    network: "mainnet",
    type: "native",
    contractId: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
    decimals: 7,
    verified: true,
    riskLevel: "low",
    trustlineRequired: false,
    label: "Stellar Lumens (XLM)",
  },
  {
    code: "XLM",
    issuer: null,
    network: "testnet",
    type: "native",
    contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    decimals: 7,
    verified: true,
    riskLevel: "low",
    trustlineRequired: false,
    label: "Stellar Lumens (XLM) — Testnet",
  },
  {
    code: "XLM",
    issuer: null,
    network: "futurenet",
    type: "native",
    contractId: "CB64D3G7SM2RTH6JSGG34DDTFTQ5CFDKVDZJZSODMCX4NJ2HV2KN7OHT",
    decimals: 7,
    verified: true,
    riskLevel: "low",
    trustlineRequired: false,
    label: "Stellar Lumens (XLM) — Futurenet",
  },
  {
    code: "USDC",
    issuer: USDC_MAINNET_ISSUER,
    network: "mainnet",
    type: "credit_alphanum4",
    contractId: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
    decimals: 7,
    verified: true,
    riskLevel: "low",
    trustlineRequired: true,
    label: "USD Coin (USDC) — Circle",
  },
  {
    code: "USDC",
    issuer: USDC_TESTNET_ISSUER,
    network: "testnet",
    type: "credit_alphanum4",
    contractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    decimals: 7,
    verified: true,
    riskLevel: "low",
    trustlineRequired: true,
    label: "USD Coin (USDC) — Circle Testnet",
  },
];

/** Asset descriptor returned by the API; `code` is null when unrecognised. */
export interface StellarAssetInfo {
  network: StellarNetwork;
  /** Value as stored on payment/invoice records (`native` or a SAC/account id). */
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

export function listAssets(network: StellarNetwork): StellarAssetDefinition[] {
  return STELLAR_ASSETS.filter((asset) => asset.network === network);
}

/** Looks up a verified asset by asset code and issuer on a network. */
export function assetByCode(
  network: StellarNetwork,
  code: string,
  issuer: string | null,
): StellarAssetDefinition | null {
  return (
    STELLAR_ASSETS.find(
      (asset) =>
        asset.network === network &&
        asset.code.toUpperCase() === code.toUpperCase() &&
        asset.issuer === issuer,
    ) ?? null
  );
}

/**
 * Resolves a payment token (`native` or a SAC/account address) into registry
 * metadata. Unknown tokens are returned as unverified rather than guessed: the
 * caller must not display a familiar ticker for an unregistered contract.
 */
export function describeAsset(network: StellarNetwork, token: string): StellarAssetInfo {
  const trimmed = token.trim();
  if (trimmed.toLowerCase() === "native") {
    const xlm = assetByCode(network, "XLM", null);
    const xlmSac = STELLAR_ASSETS.find(
      (asset) => asset.network === network && asset.type === "native",
    )?.contractId;
    return {
      network,
      token: "native",
      code: "XLM",
      issuer: null,
      contractId: xlmSac ?? null,
      type: "native",
      decimals: xlm?.decimals ?? 7,
      verified: true,
      riskLevel: xlm?.riskLevel ?? "low",
      trustlineRequired: false,
      label: xlm?.label ?? "Stellar Lumens (XLM)",
    };
  }
  const match = STELLAR_ASSETS.find(
    (asset) =>
      asset.network === network &&
      (asset.contractId === trimmed || asset.issuer === trimmed),
  );
  if (match) {
    return { ...match, token: trimmed };
  }
  return {
    network,
    token: trimmed,
    code: null,
    issuer: null,
    contractId: trimmed.startsWith("C") ? trimmed : null,
    type: null,
    decimals: 7,
    verified: false,
    riskLevel: "high",
    trustlineRequired: true,
    label: "Unverified asset",
  };
}

/** Idempotency / cursor helpers shared by the API and SDK. */
export const DEFAULT_PAGE_SIZE = 20;

export function clampPageSize(limit: number | undefined): number {
  if (!limit || Number.isNaN(limit)) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(limit), 1), 100);
}
