import { describe, expect, it } from "vitest";
import {
  assetByCode,
  describeAsset,
  listAssets,
  STELLAR_ASSETS,
} from "./index";

describe("Stellar asset registry", () => {
  it("resolves native XLM on every network", () => {
    for (const network of ["mainnet", "testnet", "futurenet"] as const) {
      const info = describeAsset(network, "native");
      expect(info.code).toBe("XLM");
      expect(info.issuer).toBeNull();
      expect(info.verified).toBe(true);
      expect(info.trustlineRequired).toBe(false);
    }
  });

  it("resolves native XLM by its network-native SAC address", () => {
    const info = describeAsset(
      "testnet",
      "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    );
    expect(info.code).toBe("XLM");
    expect(info.type).toBe("native");
    expect(info.verified).toBe(true);
  });

  it("resolves verified USDC by its Stellar Asset Contract id", () => {
    const info = describeAsset(
      "testnet",
      "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    );
    expect(info.code).toBe("USDC");
    expect(info.issuer).toBe("GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
    expect(info.verified).toBe(true);
    expect(info.trustlineRequired).toBe(true);
  });

  it("does not recognise a mainnet SAC id on testnet", () => {
    const info = describeAsset(
      "testnet",
      "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
    );
    expect(info.code).toBeNull();
    expect(info.verified).toBe(false);
    expect(info.riskLevel).toBe("high");
  });

  it("reports an unknown contract as unverified instead of guessing a ticker", () => {
    const impostor = `C${"A".repeat(55)}`;
    const info = describeAsset("testnet", impostor);
    expect(info.code).toBeNull();
    expect(info.contractId).toBe(impostor);
    expect(info.verified).toBe(false);
    expect(info.label).toBe("Unverified asset");
  });

  it("matches asset code and issuer case-insensitively", () => {
    expect(
      assetByCode("mainnet", "usdc", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")
        ?.code,
    ).toBe("USDC");
    expect(
      assetByCode("mainnet", "USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
    ).toBeNull();
  });

  it("scopes the listing to one network", () => {
    const testnet = listAssets("testnet");
    expect(testnet.map((asset) => asset.code).sort()).toEqual(["USDC", "XLM"]);
    expect(testnet.every((asset) => asset.network === "testnet")).toBe(true);
  });

  it("keeps every verified entry internally consistent", () => {
    for (const asset of STELLAR_ASSETS) {
      if (!asset.verified) continue;
      if (asset.type === "native") {
        expect(asset.issuer).toBeNull();
        expect(asset.trustlineRequired).toBe(false);
        expect(asset.contractId).toMatch(/^C[A-Z2-7]{55}$/);
      } else {
        expect(asset.issuer).toMatch(/^G[A-Z2-7]{55}$/);
        expect(asset.contractId).toMatch(/^C[A-Z2-7]{55}$/);
        expect(asset.trustlineRequired).toBe(true);
      }
    }
  });
});
