#!/usr/bin/env node
/**
 * Read-only verification of deployments/testnet.json against Stellar Testnet.
 *
 * For every recorded contract this checks, over the public network:
 *   1. the contract instance exists and its executable WASM hash equals the
 *      recorded `wasmSha256`;
 *   2. the recorded upload and create transactions are present on Horizon and
 *      succeeded;
 *   3. the deployer account exists.
 *
 * No key is loaded and nothing is signed or submitted. Exit code 1 means at
 * least one recorded value does not match the network, so a stale deployment
 * record cannot be reported as verified.
 *
 * Run with the API's installed SDK:
 *   NODE_PATH=apps/api/node_modules node scripts/verify-testnet-deployments.cjs
 * Options:
 *   --json <path>       write a machine-readable record of the check
 *   --wasm-dir <path>   also compare each recorded hash with a WASM built from
 *                       the current source; any difference fails the check
 *
 * `--wasm-dir` is what proves "deployed code == reviewed source". Build with:
 *   pnpm contracts:build
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Address, Networks, rpc, xdr } = require("@stellar/stellar-sdk");

const ROOT = path.resolve(__dirname, "..");
const RECORD_PATH = path.join(ROOT, "deployments/testnet.json");
const record = JSON.parse(fs.readFileSync(RECORD_PATH, "utf8"));
const RPC_URL = process.env.STELLAR_RPC_URL ?? record.rpcUrl ?? "https://soroban-testnet.stellar.org";
const HORIZON_URL =
  process.env.STELLAR_HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const server = new rpc.Server(RPC_URL);

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Recorded camelCase contract name -> built artifact basename. */
function artifactPath(wasmDir, name) {
  const snake = name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return path.join(wasmDir, `wpay_${snake}.wasm`);
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function contractInstanceKey(contractId) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Returns the WASM hash currently attached to a deployed contract instance. */
async function onChainWasmHash(contractId) {
  const response = await server.getLedgerEntries(contractInstanceKey(contractId));
  const entry = response.entries?.[0];
  if (!entry) return null;
  // stellar-sdk v16 returns the entry value already parsed.
  const data = entry.val;
  const instance = data.contractData().val().instance();
  const executable = instance.executable();
  const kind = executable.switch().name;
  // A Stellar Asset Contract has no WASM; it must not be reported as a match.
  if (kind !== "contractExecutableWasm") return { kind, hash: null };
  return { kind, hash: Buffer.from(executable.wasmHash()).toString("hex") };
}

async function horizonTransaction(hash) {
  const response = await fetch(`${HORIZON_URL}/transactions/${hash}`);
  if (response.status === 404) return { found: false };
  if (!response.ok) throw new Error(`horizon ${response.status} for ${hash}`);
  const body = await response.json();
  return { found: true, successful: body.successful === true, ledger: body.ledger };
}

async function main() {
  const wasmDir = arg("--wasm-dir") ? path.resolve(ROOT, arg("--wasm-dir")) : undefined;
  const latest = await server.getLatestLedger();
  console.log(
    `rpc=${RPC_URL} network=${record.network} passphrase_matches=${Networks.TESTNET === "Test SDF Network ; September 2015"} latest_ledger=${latest.sequence}`,
  );

  const deployerResponse = await fetch(`${HORIZON_URL}/accounts/${record.deployer}`);
  const deployer = { address: record.deployer, exists: deployerResponse.ok };
  const rows = [];
  let failures = 0;

  for (const [name, contract] of Object.entries(record.contracts)) {
    const row = {
      contract: name,
      contractId: contract.contractId,
      recordedWasmSha256: contract.wasmSha256,
      onChainWasmSha256: null,
      instance: "missing",
      upload: { hash: contract.uploadTxHash, found: false, successful: false },
      create: { hash: contract.createTxHash, found: false, successful: false },
      ok: false,
      problems: [],
    };
    try {
      const instance = await onChainWasmHash(contract.contractId);
      if (instance) {
        row.instance = instance.kind;
        row.onChainWasmSha256 = instance.hash;
        if (instance.hash !== contract.wasmSha256) {
          row.problems.push(
            `wasm hash mismatch: record ${contract.wasmSha256}, chain ${instance.hash}`,
          );
        }
      } else {
        row.problems.push("contract instance not found on chain");
      }

      row.upload = { ...(await horizonTransaction(contract.uploadTxHash)), hash: contract.uploadTxHash };
      row.create = { ...(await horizonTransaction(contract.createTxHash)), hash: contract.createTxHash };
      if (!row.upload.found || !row.upload.successful) row.problems.push("upload tx missing or failed");
      if (!row.create.found || !row.create.successful) row.problems.push("create tx missing or failed");
    } catch (error) {
      row.problems.push(error instanceof Error ? error.message : String(error));
    }

    if (wasmDir) {
      const artifact = artifactPath(wasmDir, name);
      if (!fs.existsSync(artifact)) {
        row.builtWasmSha256 = null;
        row.problems.push(`built artifact missing: ${artifact}`);
      } else {
        row.builtWasmSha256 = sha256(artifact);
        if (row.builtWasmSha256 !== contract.wasmSha256) {
          row.problems.push(
            `built source differs from deployment: deployed ${contract.wasmSha256}, built ${row.builtWasmSha256}`,
          );
        }
      }
    }

    row.ok = row.problems.length === 0;
    if (!row.ok) failures += 1;
    rows.push(row);
    console.log(
      `${row.ok ? "OK  " : "FAIL"} ${name.padEnd(22)} ${contract.contractId} ${
        row.problems.length ? `— ${row.problems.join("; ")}` : ""
      }`,
    );
  }

  if (!deployer.exists) {
    failures += 1;
    console.log(`FAIL deployer account not found: ${record.deployer}`);
  }

  const result = {
    checkedAt: new Date().toISOString(),
    rpcUrl: RPC_URL,
    horizonUrl: HORIZON_URL,
    network: record.network,
    latestLedger: latest.sequence,
    deployedAt: record.deployedAt,
    deployer,
    wasmDir: wasmDir ?? null,
    contracts: rows,
    contractsChecked: rows.length,
    failures,
    ok: failures === 0,
  };

  const out = arg("--json");
  if (out) {
    fs.writeFileSync(path.resolve(ROOT, out), `${JSON.stringify(result, null, 2)}\n`);
    console.log(`record written: ${out}`);
  }
  console.log(
    failures === 0
      ? `verified ${rows.length}/${rows.length} recorded contracts against Testnet`
      : `${failures} verification failure(s) across ${rows.length} contracts`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
