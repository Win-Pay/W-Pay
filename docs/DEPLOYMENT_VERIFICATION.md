# Deployment Verification — 2026-12-04

This record covers **read-only** verification of the hosted API and the 16
recorded Stellar Testnet contracts. No deployment, migration or transaction was
submitted in this pass. No Mainnet system was touched.

Environment: Node 24.22.2, pnpm 12.16.1, `@stellar/stellar-sdk` from
`apps/api/node_modules`. No `cargo`, no hosted database credentials, no Vercel
token.

## 1. Hosted API

Origin: `https://wpay-api-six.vercel.app`

| Endpoint | Status | Interpretation |
| --- | --- | --- |
| `GET /v1/health` | `200` | Process is up |
| `GET /v1/health/ready` | `200` | Reported ready |
| `GET /v1/assets` | `404` | Route does not exist on the hosted build |
| `GET /v1/admin/settlements/automation` | `404` | Route does not exist on the hosted build |

Conclusion: the hosted API is an **older build** that predates the payment-link
and asset-registry commit. The repository contains migrations `0008` and `0009`
but the hosted database migration count cannot be queried from here. Deployment
is **BLOCKED BY EXTERNAL ACTION** (Neon `DATABASE_URL`, Vercel token).

Required owner procedure:

1. Take a provider snapshot or a verified logical backup.
2. Apply `prisma migrate deploy` (9 migrations; `0008` and `0009` are additive).
3. Deploy the current API build.
4. Re-run the four checks above; the last two must stop returning `404`.
5. Confirm the hosted `_prisma_migrations` table has 9 applied rows and run the
   hosted payment-link/asset smoke checks.

Rollback: revert the Vercel deployment first; the additive columns/tables do not
need to be dropped for the old code to run.

## 2. Testnet contracts

Command:

```bash
pnpm verify:testnet
```

Result: `verified 16/16 recorded contracts against Testnet`, RPC
`https://soroban-testnet.stellar.org`, latest ledger `6072821`, network
passphrase matched. For every contract the verifier checked that:

1. the instance exists and its executable is `contractExecutableWasm`;
2. the on-chain WASM hash equals the recorded `wasmSha256`;
3. the recorded upload and create transactions exist on Horizon and succeeded;
4. the deployer account exists.

| Contract | Contract id | Recorded = on-chain WASM SHA-256 |
| --- | --- | --- |
| paymentRouter | `CDKHZJ2PHJZ5VLS4AXJK3BYJ244XYEAFE23NLJ6YA7Q76RKSE4IREGHP` | `26028f4f5363f978883954e9c3c0bc7577158eb56a00941f0f41f19b1cb11412` |
| invoiceManager | `CDAAHUVJU2I5REE7EFMADE2WN2ZO7MIN6AZON436FXZOLUONDHGRCMUP` | `85e636ca08b27470eca815696086daa954115401d9e2b345b0d74b2e9acf4cf3` |
| escrowManager | `CDJUBZ75USVXHMAF66TBN23EOFZG2VIWQ6W3Z77VI4Z2JKQH3PJDCMJK` | `f4b96de5cc89238f0a3befe368d6866379be563b4b39db28a174059f27c6cf7a` |
| refundManager | `CA7QDH52TBH3SEFZ77UARMPQITKSQBOIBP54WEKCP3USUEKLNEFH2WZU` | `42685c376a3497203bce862bed046ea0c7ce8904b18c30ef5135efef0a716114` |
| subscriptionManager | `CC4QH7OWO63FPRHTSB2OY4KMF3L7OOQWJEC7NDOUKZUIT3AD65KK3CSK` | `c8101e4ccb14c841fec040cc96fc799a6c377346e201337d6b16723880c8194b` |
| settlementManager | `CA2WESKQCLRUGQOIO4GTBHHSNQSDYMV7CUFNTCNQ2HCZHX5TP3OVQLOE` | `a4900184f94ae5bad709f68f72cfcda82dea70212ecfb74526aa28392f5e604a` |
| merchantRegistry | `CBGOI75MKNJ7HDSYNWKRIDY7ESRRZDYHFGUESMKWZGJJCCY3EGIBLBZG` | `bbf99ed98b476186a3a04064cd575a62a60fb553b67c361d91bdd5725f42c80d` |
| treasuryVault | `CC2V7N74QEVEA3RZIDNSCSGNV26BFSHW666QU73IDIKROOAMYAIDEMYX` | `04f3e1944027a6d79215945842b9f88a48aaaf97fe0811d9c4f93ee720b28a8f` |
| feeManager | `CDHLJ7E4XEOIBZROZ2F5F22TAHLTKRWK2CMTF7BK7ZRZRMR7E3A42W6J` | `f48e82e992663198e4e24101ac93fcfc072b6dd09b16de48bc119bfe4bc1aca8` |
| configurationManager | `CDIXKCZPSMK43LSDDTGMDW75KIKNCU4AMQEYVG6CJM535LLRKOB3CESE` | `5fd15d16c78a022133eb3d047b3132568882de819b52f53ee7e2e3266f7555e1` |
| emergencyPause | `CAHAMOC2QYSHO3NBYRNQJRYV5B3Y7FL2H3X6L3DY5U3HQEMLO2HELH73` | `59c566d263b75ff792fbf01ee28d7d2410e36f972a67f96496fe250d3c19ebd5` |
| roleManager | `CB37C5KBPP7NUVG27ZTXDLLBCNF46J6M6I4BCUMCIW4RDNZLJBMBQMYA` | `fe718ef24b7c892a0e7e941194333d544a58567eb090ad679ab83acc84e86cd1` |
| upgradeManager | `CCFL5PAAOEMPLBM36AJZUU5XTJDP6ZVVCWVUJJ7MP426DRSIYAF3UGRZ` | `4b12257448b945df6f432b6dc897d09bba473a9eed12e6f65ba2842d3ccbd8bc` |
| priceOracle | `CBLXT3XSTQVYRDXSTSA4TX2EWFZVONLMFL2O3VFAUZVDQCF2FZ3KEIFX` | `ea0a7c79e8d0de97ebba9d003f3935dd130f5ae22ae5b15548d5a5abccceb5e7` |
| governance | `CCDCKGQ6UKATVSS337GLN5TNKCK2O2EUABOK6RO3UD2CN254E6P2TW4Z` | `a20f7dee963f70ee499d1420bd6c8d10c4e33c7607a179c50dccd13c64bc67cc` |
| impactNft | `CCDFZQWPOHTWOHVWUHCYI2RCBYUJNFSZCRRHEYE5PB26YKDEIOILM5SJ` | `09596d1aca78517f7041f166c646b09d027cced02effb54829b4bdd4427b23f0` |

Dated machine-readable record: `deployments/testnet-verification-2026-12-04.json`.
Original record `deployments/testnet.json` was not modified.

**Boundary:** this proves the deployed instances match the *deployment record*.
It does not prove the deployed WASM matches the current Rust source. The three
contracts changed after the 2026-11-30 rebuild (PaymentRouter, RefundManager,
MerchantRegistry) need a Rust build and redeploy. `verify-testnet-deployments.cjs
--wasm-dir <release-dir>` performs that comparison when artifacts exist.

## 3. Testnet transaction evidence (re-checked)

| Scenario | Transaction | Ledger | Horizon result |
| --- | --- | --- | --- |
| Payment / fee split | `db354f7f04a6703b66f37a916c6e4994a017dd45c3689923e43cd9476257e47d` | 5698164 | successful |
| Invoice create | `e1df66667e8c9107f5be75b2e3f5f12c968f6686714ef6a05b84fab4151ae867` | 5871815 | successful |
| Invoice payment (250 bps) | `22f2405878a07068d2cf4cedb3b4718de5a7a618a1cff60d56edf2e68a6137dd` | 5871816 | successful |
| Automatic settlement window 4 | `921f583681ca16cdc12ac3a04ac1f260d5c26987666f3bd5758264ec35eb4319` | 5871867 | successful |
| Real Freighter checkout | `c21ae1659d6f90ba363c8866bf34ad969a1f97b2bf40897f370ed46504740092` | 5881013 | successful |

These are Testnet transactions. They are not evidence of Mainnet behaviour.

## 4. Local deployment artifacts

| Check | Result |
| --- | --- |
| Web production build | pass (`pnpm --filter @wpay/web build`) |
| SEP-1 `/.well-known/stellar.toml` | `200`, `text/plain; charset=utf-8` from `next start` |
| Database migrations | 9/9 on empty PostgreSQL 16 |
| Schema drift | none |
| Encrypted backup + restore | 23 tables, 9 migrations match |

## 5. What is not verified

- Hosted database migration count (no credentials).
- Hosted route behaviour after redeploy (not deployed).
- Deployed contracts vs current source (no Rust artifacts).
- Web frontend deployment of the new QR/SEP-1 change (not deployed).
- Mainnet anything.
