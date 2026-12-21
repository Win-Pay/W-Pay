# Deployments

## Current status

**All 16 contracts are deployed to Stellar Testnet, the API/Postgres/Redis are
hosted on Vercel/Neon/Upstash, and an end-to-end payment has settled on chain.**
The frontends are deployed against the hosted API. There is no mainnet
deployment and no external audit. Hosting details and the 2026-11-13 verification
record are in [README.md](README.md#live-deployments) and
[docs/VERCEL.md](docs/VERCEL.md).

The **current source-matched Testnet deployment** is
[`deployments/testnet-2026-12-18.json`](deployments/testnet-2026-12-18.json):
all 16 contracts were rebuilt from commit `8c6ce7a` with `rustc 1.100.1`, and
the fail-closed verifier confirmed the built, recorded and on-chain WASM hashes
all match. Fresh lifecycle and memo-binding evidence is recorded in
[`deployments/testnet-2026-12-18-lifecycle-e2e.json`](deployments/testnet-2026-12-18-lifecycle-e2e.json)
and [`deployments/testnet-2026-12-18-api-confirmation.json`](deployments/testnet-2026-12-18-api-confirmation.json).
The original 2026-11-12 record (`deployments/testnet.json`) and the 2026-11-22
isolated record are preserved unchanged as historical records. The hosted API
still uses the original contract ids until the owner updates its environment.

| Component | Status | Evidence |
| --- | --- | --- |
| Contracts (current source-matched, 2026-12-18) | **deployed on Testnet** | 16/16 rebuilt and redeployed; built = recorded = on-chain WASM hash; lifecycle evidence recorded |
| Contracts (historical original, 2026-11-12) | deployed on Testnet | 16/16 ids and transactions below; instances and create txs re-checked over RPC 2026-11-13; superseded for current source by the 2026-12-18 record |
| End-to-end payment | **verified on Testnet** | tx `db354f7f…e47d`, ledger 5698164, event + balances checked |
| API payment confirmation | **verified locally against Testnet** | payment `SETTLED`, `contractPaymentId=1`, fee/net `250000`/`9750000`; see the invoice-memo qualification below |
| API | **hosted** | <https://wpay-api-six.vercel.app> — `/v1/health` and `/v1/health/ready` 200; Neon and Soroban up; 16/16 contract flags |
| Postgres | **hosted** | Neon `neon-citrine-compass`, 7 migrations applied; repository has 22 migrations (`0008_settlement_automation`, `0009_payment_links`, `0010_notification_events`, `0010_refresh_token_rotated_at`, `0011_settlement_terminal_at`, `20261218000000_settlement_terminal_and_indexer_gap`, `20261219000000_webhook_delivery_deduplication`, `20261219000000_webhook_secret_encryption`, `20261220000000_data_retention_archives`, `20261221000000_authoritative_fee_tracking`, `20261222000000_account_lifecycle`, `20261223000000_api_key_scopes_and_pending_states`, `20261224000000_indexer_failure_resolution`, `20261224000100_user_token_version` and `20261225000000_refund_executed_status` pending owner deployment; see [docs/DEPLOYMENT_VERIFICATION.md](docs/DEPLOYMENT_VERIFICATION.md)) |
| Redis | **hosted** | Upstash `upstash-kv-indigo-marble`, used for rate limits and login lockout |
| Indexer | **scheduled catch-up** | daily Vercel cron plus 15-minute GitHub Actions run; not a resident worker (see README). Replay/consistency code is local and not redeployed |
| Checkout UI | **hosted against the API** | <https://wpay-web.vercel.app> |
| Merchant dashboard | **hosted against the API** | <https://wpay-merchant.vercel.app> |
| Admin dashboard | **hosted against the API** | <https://wpay-admin.vercel.app> |

The hosted record on 2026-11-13 covers health/readiness, CSRF cookies, CORS,
DB-backed login rejection and lockout, maintenance catch-up, the refund retry
route, error mapping, forged-token rejection and headless browser loads of all
three frontends with zero CSP violations. Those checks do not include a hosted
payment signed by a real Freighter extension. The `winpay.com` domain remains
misconfigured (see README); use the `*.vercel.app` origins.

Read-only re-check on 2026-12-04: `/v1/health` and `/v1/health/ready` remain
`200`, while `/v1/assets`, `/v1/admin/settlements/automation` and
`/v1/payment-links/...` return `404` on the hosted API. The hosted code predates
payment links/assets, notification inbox events and settlement automation, and
migrations `0008_settlement_automation`, `0009_payment_links`,
`0010_notification_events`, `0010_refresh_token_rotated_at`,
`0011_settlement_terminal_at`,
`20261218000000_settlement_terminal_and_indexer_gap`,
`20261219000000_webhook_delivery_deduplication`,
`20261219000000_webhook_secret_encryption`,
`20261220000000_data_retention_archives`,
`20261221000000_authoritative_fee_tracking`,
`20261222000000_account_lifecycle`,
`20261223000000_api_key_scopes_and_pending_states`,
`20261224000000_indexer_failure_resolution`,
`20261224000100_user_token_version` and
`20261225000000_refund_executed_status` are still pending. See
[docs/DEPLOYMENT_VERIFICATION.md](docs/DEPLOYMENT_VERIFICATION.md).

## Source-matched Testnet contract deployment (2026-12-18)

- Network: `testnet` (passphrase `Test SDF Network ; September 2015`)
- RPC: <https://soroban-testnet.stellar.org>
- Deployer: `GARP2YQFYRQG3EA5S7NB4QKFYVDE2XOIOYXF4APBI3DQFZU3WCXJFZDL`
  (new throwaway Friendbot-funded key; **not** multisig, **not** for production)
- Deployed: 2026-12-18T19:46:11Z
- Source commit: `8c6ce7ab21ce816fbd0daa935bc65be9f49302b1`
- Toolchain: `rustc 1.100.1 (20ddd0171 2026-11-25)`, `cargo 1.100.1 (3acc79c0c 2026-11-05)`, target `wasm32v1-none`
- Record: [`deployments/testnet-2026-12-18.json`](deployments/testnet-2026-12-18.json)
- Verification record: [`deployments/testnet-2026-12-18-verification.json`](deployments/testnet-2026-12-18-verification.json)
- Lifecycle evidence: [`deployments/testnet-2026-12-18-lifecycle-e2e.json`](deployments/testnet-2026-12-18-lifecycle-e2e.json)
- API memo-binding evidence: [`deployments/testnet-2026-12-18-api-confirmation.json`](deployments/testnet-2026-12-18-api-confirmation.json)

All 16 upload and create transactions returned `SUCCESS`. The verifier was run
with `--record deployments/testnet-2026-12-18.json --wasm-dir packages/contracts/target/wasm32v1-none/release` and
returned `verified 16/16 recorded contracts against testnet` (latest ledger
`6319937`): on-chain WASM hashes, recorded hashes and local built artifacts all
match, and RPC/Horizon passphrases match the recorded network. The previous
records were not modified.

| Contract | Contract id | Upload tx | Create tx | WASM sha256 |
| --- | --- | --- | --- | --- |
| paymentRouter | `CBU35XWFFQFA654V5ZQ7FCBLX6R5ZX6L6MK4QFML4JVUSLUBBN2UASKA` | `bbdfcbc82b603cd3e84ab01b943283ee00aa2071800405186a18fbac071460be` | `584a82c24171bcfffee292d07d98dadd04e7461114e22d75984ba100e9935291` | `86711fddd9664eaf83a8ff0ef6807b968879c483eed60235be5b70e6a2beda0f` |
| invoiceManager | `CBD5R2DKUQ4M4ALY5SICBP7LEGYD3FSXCLOZZXEFCFUQNVKBVCFWHDUX` | `93e5a8a954acb76349fface721dc2b51bedd744f33e4b38c07f56120942ae8b4` | `f50ef70b98276246b92fcdfc4e995a91581d744ca628f0d972d78997a5f39643` | `2778b96dcd4a4b52c290f844d4c1b54cf34ac9f7514e18ae5cf3fe56d3f0ee6c` |
| escrowManager | `CDGZK7ZJNEHB3AACZAXNAGKYQVKQISZ5QBN7BWLGZ7IPPUGZMPMPNGRP` | `c1228e180ad286b29c979d2be3bd0a9519fbcbdcbf55c49ea91e79f6e87a8b62` | `6e9803d1f0b9a4c911c2f27fde0f6a31cdbe1e19dcf30b2e13934cb085f58dc3` | `19fae2e325bc7f94036e2f7f7c91e4525edac6fb44fe3fd4beafb82f02342c64` |
| refundManager | `CADFSCWGYVJFQOQWGWB76F4LH6O7N2VTFCZ4GGME3UGC6AIDFRMO6Q3S` | `57c52ec71b3f3735268a13190cf8f197ddde6350efa83922286769320ada14e7` | `4d1e3f87269f8121ce494414d8020b640a6c169926834aa43318aa563831e9c8` | `85f1c47b81f0e1f29820e5e8927409150d7bb9513afc03cfad5dce75ccf359c9` |
| subscriptionManager | `CCSPD4LV3JTYKIALHD2BONAFCX4OCVVG7FGHJ5JZPHRVORVYYU4DDOFX` | `84751eb4299d863af682ccdf24128d54bb948d5c880fb1ecc6c6e29c6a7ea71f` | `1dcbdf519b54cf9d2e17bb3af18a999fea20228daf2369498a54951e45b8adf6` | `58165289ca841eeeb3f1f5ebb8533f3a37cd01d2c15ddb2d4e432c423323e1a2` |
| settlementManager | `CD7IDKOOPUV3JB6FH7ZXKGS4FS63R6GLYERRU3FZLDRY5G5WHVFQ2WZM` | `d0204cfa0e20d635d6413c3d74e46c9822ba3cb1fec3cc831387a1287fbda965` | `c137749ec923d6c4d5cefec894b445bf4b2d1024d2c26a6bf5ba3204433bce2b` | `39e90d5414262200e0f71509bde0b410ae3b0149c6927b24992a0bd3adc639c1` |
| merchantRegistry | `CA4YQUFEAZYSYLQADXNFUNGPSWMH3A5OZSZ65UD7JQQV3EB6VERDCMAT` | `6cd0fbf9db73eab81a8b71d69b4e62a47b7f243232b78341bb2388760ee0e495` | `00095b3b310dc274ba7643f57be1c3485d1444a592f9534de3398ce2a111acd1` | `7c47b7fbcb939c22baadf8e5a23a4a3f84a25c3c8132003fbac3ca4f20b9d647` |
| treasuryVault | `CBNM3YSGK4APVETKBYTFVLPJXWVPWV6Y46L6WHEXPIFNWVKJU65QCBZX` | `6fcc51ebaaea2fc8ad3541db626db3c6d4f967f16e13da7aac7d3044fc5e4d71` | `856824a37575fa202604aea57c4835ebc66fdbf00e358209d32ccde559b8f209` | `21f93dbcbd61d28aa00fcec4d269c820ed27a2a5bf754a0622787b4ca01fa3e8` |
| feeManager | `CC3NYXVF23O5WUUFHJRGPJOXL6LZCSIMLM5QF7PUSOA7OBESLDIZLFFS` | `899338aee9ce187638dbc1c72268defc9bdd7b3d52175c1cbcdf37e6efdfae8d` | `e19a87cc1594b8515473a7361e035237f58277a9b68b1722ab7eab2f5cbcc13d` | `25124f6da88b1479f56b1a7bb43a2aacd399c2ac9ee1faf5ae7be1208789c602` |
| configurationManager | `CBRFEQI33C6THU6LEPRADT2S2PV53LCBCEM4AVPB42PQ3FDLSQJJHBVM` | `0bfb4e4b026322aa71004d4905a0299548bbf569d71f8dcfc69ad0aac64555cf` | `7975e6ef68d99aff28f4c1e1c08bfce188a9dba47e6cba4d24d8796ec7dcaf5c` | `6f2e7660767ac0f2f97f8dec25c930209078f344cd1cb28c2a159fbe48fe43a7` |
| emergencyPause | `CD3MPQY5K6OIL2NYOXULP3EZXG2WSGOBIHEWYZTQ6GLZKFOPLVJLYKTE` | `a234ba28c5ae351ecde7d1db84230703e26f6aa59ffe09847134cf22502b94db` | `5f54c7b1e620d7ec2cb7411ca18f17a7dc4ff59a883f8cebee59181b07f498a4` | `0858c3cfbea478332988c84149c74c727d7c6821582735a512e8f4852e927818` |
| roleManager | `CCGACEEWFPEQLVY7WFIOQ6ZMNM5FZ4W2SAW3KPXORWZFJXZTQDPZ2WGO` | `e20fed1dabb352e7eca90ae61a6a5cd69467fb2598045edcd109aff643ba66d7` | `657ad0d562778a85fa38028575f5bb39928e3df153a31d957b47e227bf37ed42` | `41e97df17dd98a093f70aa0790bcce6bd882fb3e783ac13b30610dabddb4003c` |
| upgradeManager | `CBXTJLVGKA6SETJUHA7WA2JDLR7D6LQGOAVUXYNUZMD6CBRWOCMPPF7T` | `ba9f0db573b8a7ea1a8546c4d3c33e475ea97516879f0344e9e159b13f8bd66a` | `f4fbf6edef315f2ff1fbe30859c06bad478e118a8b45cb91db89657cfb6a1dc1` | `27fb6206e46bb6b73ef4aab5d3ca620feedd48071056b442dfe967513aad22fc` |
| priceOracle | `CBIXV3UWIC3SUHISNDMEIHBDZLIG475ASSLGBDSJRO2PPFKW3I2ISS75` | `9f95799af1045762e6ed42b4d49dfb39b32491d0bb664e18e5a715144a80b23c` | `df9ab4ffcb8f41dbdab6fd058e39901521f04cf2aba0c4f9e67aed163ffbadc3` | `490629d70b5ec11caf5fbefdb53fd47f94f8950da490cfd36d625c6c24929643` |
| governance | `CCHVQRRHS3LPRERVNL6OADGFQDPDMGTF2C2DL7RPDULLW6YZRKKAAAS7` | `9ed79070b7b4e2074a62e12ee2768e87f4074b723bf3c5b5ebc645cabe4ea28d` | `e78eeb40dc8011ce958f18c5765a5b9377f109663d6ba5bd93d50222d979943b` | `49643592d37c03316d455a774068ea1027ed8e053fc8ec92ff99d3a4a1998fed` |
| impactNft | `CAXMT2RZT2FKKJDFLQZD34ABO4OBB3POB3W5FVA3S5FT2ONR2MH37VJD` | `5a809e0ad521842db883b0d07e8cd977464dba5d396ff108ca284fc7bb673fbc` | `ef2de9027bfa1055018e38fb30c664877fbaabcbc98aaae706b4cf8cde4596b9` | `7276bfecff381c43d4159b416076660133de19dde7c0a4a2807963e6b139c4e8` |

### Lifecycle and memo-binding evidence (2026-12-18)

`scripts/e2e-lifecycle-testnet.cjs` executed the following against the new
record with a throwaway Testnet key (all txs `SUCCESS`; details, ledgers, state,
events and balance deltas are in the machine-readable record):

| Flow | Key transactions | Observed result |
| --- | --- | --- |
| Merchant reactivation | suspend `7742bfae…7d93`, reactivate `b1f7a488…9625` (ledger `6320052`) | `Active → Suspended → Active`; reactivation emitted `approve` event for merchant `1` |
| Fresh invoice payment with memo binding | create `641cf9bb…81f8`, pay `e3cc9930…cbaa` (ledger `6320055`) | Invoice `2` `Paid`, payment `2` `Settled`; memo `INV-20261218-D4AAED80`; fee `125,000`, net `4,875,000` |
| Checkout-path payment with invoice memo | `e1dee8c2…2dae` (ledger `6320057`) | Payment `3` `Settled` with memo `INV-20261218-APIBIND`; amount `2,500,000`, fee `62,500`, net `2,437,500` |
| Refund net cap and statuses | partial approve `e3ed81dc…dae1`, reject `448887fc…9185`, full net approve `a5f425c4…264f` | Over-net requests rejected (`#10`); `PartiallyRefunded` then `Refunded`; rejected refund moved no funds; fee stayed in treasury |
| Escrow release and dispute/resolve | release `92d16491…f492`, dispute `ca1f933f…074c`, resolve `c743160e…c359` | Escrow `3` `Released`; escrow `4` `Disputed → Released` to payee; locked returned to `0` |
| Subscription subscribe/charge/cancel | subscribe `c6e3d64b…deec`, charge `844c8e53…e1e6`, cancel `0279cadf…3a8f` | 2 cycles charged (`195,000` net / `5,000` fee each); cancel refunded `200,000`; status `Cancelled`; held `0` |
| Settlement window create/execute | open `7ba7d7cf…16cd`, execute `a308c819…2b99` (ledger `6320087`) | Window `2` `Executed`, total `750,000`, pool `0`; duplicate execute rejected (`#8`) |
| API memo-binding confirmation | local API confirm of `e1dee8c2…2dae` | Matching memo returned `201` (`PAID`/`SETTLED`); wrong-memo control returned `400` and stayed `OPEN` |

See [docs/TESTNET_VERIFICATION.md](docs/TESTNET_VERIFICATION.md#source-matched-rebuild-and-lifecycle-verification-2026-12-18)
for the full verification narrative and commands.

## Stellar Testnet contract deployment (verified, historical 2026-11-12)

- Network: `testnet` (passphrase `Test SDF Network ; September 2015`)
- RPC: <https://soroban-testnet.stellar.org>
- Deployer: `GC62GMOO5V4YHGP5UFJRO6E44ND4VTWFHK3Y4DISP5H33AQHKIS7GBIY`
  (throwaway friendbot-funded key; **not** multisig, **not** for production)
- Deployed: 2026-11-12T20:08:25Z
- Record: [`deployments/testnet.json`](deployments/testnet.json)
- Every `upload` and `create` transaction returned `SUCCESS`; each id below was
  read back with `getContractData(..., LedgerKeyContractInstance)`.
- Every recorded WASM hash matches the local `wasm32v1-none` release artifact
  byte-for-byte (16/16 re-verified on 2026-11-12).

| Contract | Contract id | Upload tx | Create tx | WASM sha256 |
| --- | --- | --- | --- | --- |
| paymentRouter | `CDKHZJ2PHJZ5VLS4AXJK3BYJ244XYEAFE23NLJ6YA7Q76RKSE4IREGHP` | `06251d75f096560eff322b3857e2dc11043a6a100e72fbde5493b34497c80cd0` | `65c42d5601a435597fad49dfbab6a45a31782529a44c8f14265fa4742dc91457` | `26028f4f5363f978883954e9c3c0bc7577158eb56a00941f0f41f19b1cb11412` |
| invoiceManager | `CDAAHUVJU2I5REE7EFMADE2WN2ZO7MIN6AZON436FXZOLUONDHGRCMUP` | `a79ac4ca8ef1e36362acb719ceea5c0fdb8618098ba67c045a4513b82d7635f1` | `fe5eb1c8a30ad5df2910e034d13f2a0423156445d058dfe1708caf3f1927a294` | `85e636ca08b27470eca815696086daa954115401d9e2b345b0d74b2e9acf4cf3` |
| escrowManager | `CDJUBZ75USVXHMAF66TBN23EOFZG2VIWQ6W3Z77VI4Z2JKQH3PJDCMJK` | `00adeaeabd2d73f53cec2159b1b92cbbd0c843a6e3985e2e8aeec31aa22ca34a` | `79a851ff61bf7496852b2de84e6abfef566f280372f9cd955dd309563da34732` | `f4b96de5cc89238f0a3befe368d6866379be563b4b39db28a174059f27c6cf7a` |
| refundManager | `CA7QDH52TBH3SEFZ77UARMPQITKSQBOIBP54WEKCP3USUEKLNEFH2WZU` | `d1ca68a16525dbd6a6138543859ccad984e8deded98d6ecc6a36420087ec8c00` | `230755d1ed977d02c87e7ed43511f53228490e0ca39d67f6364a012bb2d3dffc` | `42685c376a3497203bce862bed046ea0c7ce8904b18c30ef5135efef0a716114` |
| subscriptionManager | `CC4QH7OWO63FPRHTSB2OY4KMF3L7OOQWJEC7NDOUKZUIT3AD65KK3CSK` | `71ad2ad4efac40b3fe5450774b55db29af7388efab3dd8b9e9ee252a509bf337` | `ef78e4936a7eb0e00173a805f6b8c173cda2f7b69871745bdc6f5acc2990886b` | `c8101e4ccb14c841fec040cc96fc799a6c377346e201337d6b16723880c8194b` |
| settlementManager | `CA2WESKQCLRUGQOIO4GTBHHSNQSDYMV7CUFNTCNQ2HCZHX5TP3OVQLOE` | `04936a4066207ab38cdca9a446a60cb647cb6d211b7be9f5ca3a8e01f471aa76` | `aa13169f3dd924cb61fe5291313162aecc72e37b857122e6f3de6ec9faaf7d7c` | `a4900184f94ae5bad709f68f72cfcda82dea70212ecfb74526aa28392f5e604a` |
| merchantRegistry | `CBGOI75MKNJ7HDSYNWKRIDY7ESRRZDYHFGUESMKWZGJJCCY3EGIBLBZG` | `ddd8018968dfca5760fbd6c5ef0ff76db5e7c73e67062dbcc7aaf60221cbfdc1` | `d24479cba61d8bbd3e39284691ef81d73c79575540d8700f48f48942b5ea32dc` | `bbf99ed98b476186a3a04064cd575a62a60fb553b67c361d91bdd5725f42c80d` |
| treasuryVault | `CC2V7N74QEVEA3RZIDNSCSGNV26BFSHW666QU73IDIKROOAMYAIDEMYX` | `4f22436a2b6f15e73167b629a449a124939626b122f832d00c415c98aa919c6b` | `e0827c9a82b9027119937d2c7c57be6a63265222a137b6df6a2bd8a45bb2a681` | `04f3e1944027a6d79215945842b9f88a48aaaf97fe0811d9c4f93ee720b28a8f` |
| feeManager | `CDHLJ7E4XEOIBZROZ2F5F22TAHLTKRWK2CMTF7BK7ZRZRMR7E3A42W6J` | `832d47ec0e6f1aba5e3dd9d19e6def9feeedffd28e4e30771f2c0a7de927c71e` | `833d86f8e75a4e296f6978534030081b4beb2eb3b18ea62faebaf33f344a684d` | `f48e82e992663198e4e24101ac93fcfc072b6dd09b16de48bc119bfe4bc1aca8` |
| configurationManager | `CDIXKCZPSMK43LSDDTGMDW75KIKNCU4AMQEYVG6CJM535LLRKOB3CESE` | `aa05e7d7901c18a1285669a13cdc94c05fea5638ae31f8f427289ccc8bab1dd2` | `6a0889b5c4fa05f023c1bfe5c8780a324b145e62ca37b720a23b488fdd7efa97` | `5fd15d16c78a022133eb3d047b3132568882de819b52f53ee7e2e3266f7555e1` |
| emergencyPause | `CAHAMOC2QYSHO3NBYRNQJRYV5B3Y7FL2H3X6L3DY5U3HQEMLO2HELH73` | `1f164271159d46df7bfa61a9bec22fab35508e9b4ed188cfb6e0e8b53f251c45` | `2db661d706b2f74eb9307735c69b0ed1548f3b7d56666c482a6c6fdbafd4205c` | `59c566d263b75ff792fbf01ee28d7d2410e36f972a67f96496fe250d3c19ebd5` |
| roleManager | `CB37C5KBPP7NUVG27ZTXDLLBCNF46J6M6I4BCUMCIW4RDNZLJBMBQMYA` | `bed7ba38b31151dbaa66dee45e2a29ec19bde3883f48d567288b91e31bae6d55` | `c563f34ed6f1a9750a48397a4b63cc8c39240d0cf9d24aa80459c6d45337abe3` | `fe718ef24b7c892a0e7e941194333d544a58567eb090ad679ab83acc84e86cd1` |
| upgradeManager | `CCFL5PAAOEMPLBM36AJZUU5XTJDP6ZVVCWVUJJ7MP426DRSIYAF3UGRZ` | `75122464ba19ce5e8d83d4af6e5d7836c7eaf84ad649d3a4800ae8898ab691a8` | `af5bedf5428e3a0806aab895a77761969e6d02f449250826b4062d9be1046352` | `4b12257448b945df6f432b6dc897d09bba473a9eed12e6f65ba2842d3ccbd8bc` |
| priceOracle | `CBLXT3XSTQVYRDXSTSA4TX2EWFZVONLMFL2O3VFAUZVDQCF2FZ3KEIFX` | `bfa47bbb103cff18ea60f201b962668920454bca88a7416b53b6374181f8f97d` | `cbf312f666b4957869c250b804278c350bc54d4b541d2d9a81cc6dfa55c643d0` | `ea0a7c79e8d0de97ebba9d003f3935dd130f5ae22ae5b15548d5a5abccceb5e7` |
| governance | `CCDCKGQ6UKATVSS337GLN5TNKCK2O2EUABOK6RO3UD2CN254E6P2TW4Z` | `23deb6bf57980c0c22969f0316bb816ff84bd672348c2b2695b0af7b3fc0afcf` | `f677ec7a79aae0c03e118324aff26ba90b43b18ea8b953d697063a8d1abd72db` | `a20f7dee963f70ee499d1420bd6c8d10c4e33c7607a179c50dccd13c64bc67cc` |
| impactNft | `CCDFZQWPOHTWOHVWUHCYI2RCBYUJNFSZCRRHEYE5PB26YKDEIOILM5SJ` | `e5265f08e24dc22a3583aeddc6f17eb7f6fa4221916cf05811eda861dfc8e1f4` | `556218142eb968673ce644e29638f82b93ce148937a4ad1e099ff567ec06085f` | `09596d1aca78517f7041f166c646b09d027cced02effb54829b4bdd4427b23f0` |

> The table above is generated from `deployments/testnet.json` and is kept as the
> historical 2026-11-12 record. Do not hand-edit ids or hashes; the current
> source-matched deployment table is the 2026-12-18 section above. Re-run
> `node scripts/deploy-testnet.cjs` with a new `DEPLOYMENTS_FILE` when artifacts
> change.

## End-to-end Testnet payment (verified)

`scripts/e2e-testnet.cjs` deploys a Stellar Asset Contract for the test asset,
creates trustlines through Horizon, mints test tokens, initialises FeeManager,
MerchantRegistry and PaymentRouter, registers and approves a merchant, then pays
an invoice through `PaymentRouter`.

| Field | Value |
| --- | --- |
| Payment id | `1` |
| Transaction | `db354f7f04a6703b66f37a916c6e4994a017dd45c3689923e43cd9476257e47d` |
| Ledger | `5698164` |
| Amount | `10000000` stroops (1.0 token) |
| Fee / net | `250000` / `9750000` (250 bps) |
| Payer | `GC3AOR6HUH7VEVPGPQVSI3MI6EQTPD3WZQ2BLGJ7KUIF7C42YM5T6ATZ` |
| Merchant settlement | `GD6ZGJBQWVZXA652ORVM4NPOISP2HV3G2GFNO5PWLVQFGN3WQYG4UYLD` |
| Treasury | `GDUCNJFS3ATDWJWPWOVVUOMO6CWD4I6TXVJV7AAC52VAZOZQYTRFMXF4` |
| Token (SAC) | `CDCYAJJ3PEE5ZHCL5QZJTQPV27EDJTM2AALPUWTSS743VPH5ZQLOKRKW` |
| Record | [`deployments/testnet-e2e.json`](deployments/testnet-e2e.json) |

The script verified: transaction `SUCCESS`, `get_payment(1)` reports `Settled`,
treasury balance is exactly `250000`, merchant balance is exactly `9750000`,
and the `payment` contract event carries the same payer, merchant id, amount
and fee. Re-running the script verifies the recorded payment instead of
creating a second one.

### Testnet resource measurement

`pnpm measure:testnet` reads the record above, checks it over RPC/Horizon and
simulates a fresh `create_payment` with the public payer account. It loads no
secret and submits nothing. Measured 2026-11-12:

| Metric | Value |
| --- | --- |
| Recorded fee charged | 82,589 stroops |
| Recorded envelope / result / meta | 1,896 / 64 / 8,036 bytes |
| Simulated CPU instructions | 2,419,372 |
| Simulated disk read / write bytes | 372 / 1,532 |
| Simulated minimum resource fee | 83,770 stroops |
| Unsigned / assembled envelope | 308 / 1,840 bytes |
| Assembled fee field | 83,870 stroops |

The simulated fee differs from the recorded fee because the footprint and auth
entries depend on current ledger state. These are Testnet measurements, not a
mainnet price guarantee.

### API confirmation (real network, real database)

The running API was pointed at the Testnet contracts and the recorded payment
was confirmed through `POST /v1/payments/:id/confirm` (and the corresponding
invoice path):

- payment → `SETTLED`, `contractPaymentId=1`, fee `250000`,
  `txHash=db354f7f…e47d`
- Negative checks: a nonexistent hash returns `400 transaction is not
  successful (NOT_FOUND)`; the real hash with a non-matching amount returns
  `400 transaction does not match this invoice`; the invoice stays `OPEN`.

**Invoice-memo qualification (2026-11-13):** the historical confirmation used
tx `db354f7f…e47d`, whose memo is `e2e-invoice`, while invoice
`INV-202611-E09CA2` expects its invoice number as the memo. Verification now
binds the invocation memo to the invoice number, so this historical transaction
does not pass current invoice-level verification. It remains valid evidence that
the payment settled on-chain and that the API verifies contract arguments and
events; a fresh invoice payment must be made to demonstrate the memo-binding
path end to end.

This confirms the API does not mark a payment successful without on-chain
verification. It does not claim the hosted checkout is live: the API and
indexer are still local-only.

## How to record a real deployment

Only add a row after you have personally verified it on a block explorer:

```markdown
| Network | Contract | Id | Deploy tx | Wasm sha256 | Date | Verifier |
| --- | --- | --- | --- | --- | --- | --- |
| testnet | payment-router | C... | abc... | 1f2e... | 2026-01-01 | @handle |
```

Also record:

- admin addresses and whether they are multisig;
- fee configuration and caps at deploy time;
- the `STELLAR_NETWORK`, RPC URL and ledger of first event;
- a link to the verification call (`get_admin`, `fee`, `is_active`) output.

Do not copy contract ids from another project or from a test fixture. A
snapshot's `C...` id is not a deployment.

## Verifying recorded deployments

Run the read-only deployment verifier against `deployments/testnet.json`:

```bash
NODE_PATH=apps/api/node_modules node scripts/verify-testnet-deployments.cjs
```

Verify the current source-matched record against both the chain and a fresh
local WASM build (this is what `pnpm verify:testnet` runs):

```bash
pnpm verify:testnet
# equivalent to:
NODE_PATH=apps/api/node_modules node scripts/verify-testnet-deployments.cjs \
  --record deployments/testnet-2026-12-18.json \
  --wasm-dir packages/contracts/target/wasm32v1-none/release \
  --json deployments/testnet-2026-12-18-verification.json

# historical original record against the chain only:
pnpm verify:testnet:original
```

Before running any contract or deployer checks, the verifier queries both the
configured Soroban RPC endpoint (`getNetwork()`) and Horizon root
(`network_passphrase`), failing closed (exit code `1`, `ok: false`) if either
endpoint is unreachable, the recorded `network` is unknown, or either observed
passphrase disagrees with the expected network passphrase or with the other
endpoint.

