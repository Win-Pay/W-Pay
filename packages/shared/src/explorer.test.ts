import { describe, expect, it } from "vitest";
import {
  collectTransactionHashes,
  explorerNetwork,
  transactionExplorerUrl,
} from "./explorer";

const HASH = "A".repeat(64);
const LOWER_HASH = "a".repeat(64);

describe("explorerNetwork", () => {
  it("maps canonical passphrases and network names", () => {
    expect(explorerNetwork("Public Global Stellar Network ; September 2015")).toBe("public");
    expect(explorerNetwork("Test SDF Network ; September 2015")).toBe("testnet");
    expect(explorerNetwork("mainnet")).toBe("public");
    expect(explorerNetwork("PUBLIC")).toBe("public");
    expect(explorerNetwork("testnet")).toBe("testnet");
    expect(
      explorerNetwork({
        network: "mainnet",
        networkPassphrase: "Public Global Stellar Network ; September 2015",
      }),
    ).toBe("public");
    expect(explorerNetwork({ networkPassphrase: "Test SDF Network ; September 2015" })).toBe(
      "testnet",
    );
    expect(explorerNetwork({ network: "testnet", networkPassphrase: null })).toBe("testnet");
  });

  it("returns null for unsupported, custom and missing networks", () => {
    expect(explorerNetwork("Test SDF Future Network ; October 2022")).toBeNull();
    expect(explorerNetwork("futurenet")).toBeNull();
    expect(explorerNetwork("custom-network")).toBeNull();
    expect(explorerNetwork("")).toBeNull();
    expect(explorerNetwork(null)).toBeNull();
    expect(explorerNetwork(undefined)).toBeNull();
    expect(explorerNetwork({ network: null, networkPassphrase: null })).toBeNull();
  });
});

describe("transactionExplorerUrl", () => {
  it("builds public and testnet transaction links", () => {
    expect(transactionExplorerUrl(HASH, "mainnet")).toBe(
      `https://stellar.expert/explorer/public/tx/${LOWER_HASH}`,
    );
    expect(transactionExplorerUrl(HASH, "Test SDF Network ; September 2015")).toBe(
      `https://stellar.expert/explorer/testnet/tx/${LOWER_HASH}`,
    );
  });

  it("refuses invalid hashes and unsupported networks", () => {
    expect(transactionExplorerUrl("abc", "mainnet")).toBeNull();
    expect(transactionExplorerUrl(`${HASH}0`, "mainnet")).toBeNull();
    expect(transactionExplorerUrl(`0x${HASH.slice(2)}`, "mainnet")).toBeNull();
    expect(transactionExplorerUrl(null, "mainnet")).toBeNull();
    expect(transactionExplorerUrl(undefined, "mainnet")).toBeNull();
    expect(transactionExplorerUrl(HASH, "futurenet")).toBeNull();
    expect(transactionExplorerUrl(HASH, "Test SDF Future Network ; October 2022")).toBeNull();
    expect(transactionExplorerUrl(HASH, "custom")).toBeNull();
    expect(transactionExplorerUrl(HASH, null)).toBeNull();
  });
});

describe("collectTransactionHashes", () => {
  it("finds nested txHash fields and ignores other values", () => {
    expect(
      collectTransactionHashes({
        txHash: HASH,
        nested: { transaction_hash: LOWER_HASH, amount: "100" },
        list: [{ txHash: "not-a-hash" }, { transactionHash: HASH }],
        other: "b".repeat(64),
      }),
    ).toEqual([LOWER_HASH]);
    expect(collectTransactionHashes(null)).toEqual([]);
    expect(collectTransactionHashes("plain")).toEqual([]);
    expect(collectTransactionHashes({ txHash: 42 })).toEqual([]);
  });
});
