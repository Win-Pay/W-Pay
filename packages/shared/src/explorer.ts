/**
 * Stellar explorer URL helpers shared by checkout and the operations
 * dashboards. Only networks with a canonical Stellar Expert route produce a
 * link; futurenet and custom networks return null instead of a broken URL.
 */
export type ExplorerNetwork = "public" | "testnet";

export interface NetworkIdentity {
  network?: string | null;
  networkPassphrase?: string | null;
}

const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

const TX_HASH_PATTERN = /^[0-9a-fA-F]{64}$/;

/** Maps a passphrase or network name to a Stellar Expert route segment. */
export function explorerNetwork(
  identity: string | NetworkIdentity | null | undefined,
): ExplorerNetwork | null {
  if (!identity) return null;
  const raw =
    typeof identity === "string"
      ? identity
      : (identity.networkPassphrase ?? identity.network ?? "");
  const value = raw.trim();
  if (!value) return null;
  if (value === MAINNET_PASSPHRASE) return "public";
  if (value === TESTNET_PASSPHRASE) return "testnet";
  switch (value.toUpperCase()) {
    case "MAINNET":
    case "PUBLIC":
      return "public";
    case "TESTNET":
      return "testnet";
    default:
      return null;
  }
}

/**
 * Builds a Stellar Expert transaction URL for a confirmed 64-hex hash.
 * Returns null for missing/invalid hashes and unsupported networks.
 */
export function transactionExplorerUrl(
  hash: string | null | undefined,
  identity: string | NetworkIdentity | null | undefined,
): string | null {
  if (typeof hash !== "string") return null;
  const normalized = hash.trim();
  if (!TX_HASH_PATTERN.test(normalized)) return null;
  const network = explorerNetwork(identity);
  if (!network) return null;
  return `https://stellar.expert/explorer/${network}/tx/${normalized.toLowerCase()}`;
}

/** Extracts canonical 64-hex transaction hashes from nested audit metadata. */
export function collectTransactionHashes(value: unknown): string[] {
  const found = new Set<string>();
  const visit = (node: unknown, key: string | null, depth: number): void => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === "string") {
      if (
        key &&
        /(tx_?hash|transaction_?hash)/i.test(key) &&
        TX_HASH_PATTERN.test(node.trim())
      ) {
        found.add(node.trim().toLowerCase());
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key, depth + 1);
      return;
    }
    if (typeof node === "object") {
      for (const [childKey, childValue] of Object.entries(
        node as Record<string, unknown>,
      )) {
        visit(childValue, childKey, depth + 1);
      }
    }
  };
  visit(value, null, 0);
  return [...found];
}
