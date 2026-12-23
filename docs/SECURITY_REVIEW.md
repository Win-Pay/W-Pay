# W-Pay V2 — Security Review (Internal)

Date: 2026-12-04
Scope: commit `1de479f` plus the working-tree changes in
[ULTIMATE_GAP_ANALYSIS.md](ULTIMATE_GAP_ANALYSIS.md)

> **This is an internal self-review. It is not an independent security audit and
> must never be described as one.** No external auditor has reviewed this
> repository. The Rust contract suite could not be run in this environment
> because no Rust toolchain is installed.

## 1. What was reviewed

- Non-custodial boundary: wallet-signed payer/merchant transactions; the API
  holds only an operator key for settlement/refund execution.
- Authentication and sessions: JWT access tokens in memory, rotating refresh
  token in an `HttpOnly`/`Secure` cookie, CSRF header, SEP-53 wallet challenge,
  account lockout, API-key hashing.
- Authorization: role checks on API routes and contract roles; merchant ownership
  checks; admin-only operations.
- Money paths: invoice/payment confirmation from the contract event, token,
  payer, merchant, amount and memo; refund approval; settlement claims.
- Webhooks: HMAC, timestamp, SSRF URL guard, retries, DLQ.
- Indexer: event deduplication, durable cursors, replay, terminal-state
  protection.
- Input validation, error envelopes, CORS, rate limiting, dependency audit gates.
- Infrastructure: Docker/Helm/K8s/monitoring manifests, secret handling, backup
  encryption.

## 2. Authorization matrix (contract level)

| Capability | Required authority | Reversible / bounded | Notes |
| --- | --- | --- | --- |
| Pause / unpause | Pauser role | Yes | Narrow emergency power; separate from admin. Covers every value-moving and lifecycle entry point of the eight pausable contracts; containment and recovery actions stay available (see `CONTRACTS.md`) |
| Fee configuration | Admin or fee role | Bounded by on-chain cap | Fee changes cannot exceed the cap |
| Merchant registration / status | Admin or operator per contract | Yes | No access to merchant funds |
| Refund approval | Settlement operator | Per refund, amount-bounded | Refund must reference a settled payment |
| Settlement execution | Operator | Per claimed window | Atomic claims, retry/backoff, refund-aware amounts |
| Treasury withdrawal | Admin + timelock | Yes | No arbitrary seizure of merchant escrow |
| Contract upgrade | Admin + delay | Yes | Delay bounded 1 h–30 days; production should be 48–72 h |
| Governance action | Member quorum/majority, then explicit admin execution | Yes | Does not bypass upgrade delay |
| Escrow release/refund | Buyer, seller or arbiter per state | Yes | Dispute path documented; admin cannot confiscate |
| Subscription charge | Subscriber authorization with limits/expiry | Yes | Must not allow unlimited silent spending |

Source references: `packages/contracts/contracts/*/src/lib.rs`, especially
`access`, `pause`, `treasury-vault`, `upgrade-manager`, `escrow-manager`,
`refund-manager` and `subscription-manager`. The Rust tests that assert these
paths were **not executed** in this environment.

## 3. Findings

Severity reflects impact if exploited, not likelihood. “Open” means no
remediation is verified.

| ID | Finding | Severity | Status | Evidence / next action |
| --- | --- | --- | --- | --- |
| S-01 | Production admin and settlement authority is a single hot key | Critical | OPEN — blocked | `docs/KEY_MANAGEMENT.md` design; ceremony not executed. Remove admin seed from API; use 2-of-3 multisig and a dedicated operator signer |
| S-02 | Deployed contracts are not proved equal to current source for 3 contracts | Critical | OPEN — blocked | On-chain hashes match records, not a rebuild. Rebuild with Rust and verify `--wasm-dir` |
| S-03 | No independent audit | Critical | OPEN — external | Internal review only; commission auditor before Mainnet |
| S-04 | Soroban persistent storage TTL is not extended | High | FIXED IN CODE — redeploy pending | Shared `ttl` policy: writes and payment-path reads extend records, privileged and guarded calls extend the instance, and every contract has a permissionless `extend_ttl`. Ledger-advance tests cover it. Deployed contracts need an upgrade or redeploy |
| S-05 | No production backup/restore evidence | High | OPEN — blocked | Local encrypted drill passes; production secrets absent |
| S-06 | Resident workers/alerting are absent, so failures can be silent | High | OPEN | Indexer/webhook cron catch-up only; deploy workers and Alertmanager target |
| S-07 | Real-wallet E2E is manual, not CI | High | OPEN | One recorded Freighter run; add a controlled runner or a required manual gate |
| S-08 | Escrow/subscription lifecycle lacks live Testnet evidence | High | OPEN | Add transaction hashes and reconciliation for both |
| S-09 | Contract fuzz/invariant testing is absent | High | OPEN — blocked | Add proptest/fuzz targets and run in CI |
| S-10 | Auth/route behavior depends on serverless cron for background work | Medium | ACCEPTED RISK (Testnet) | Documented; not safe for Mainnet volume |
| S-11 | `SOROBAN_SOURCE_SECRET` in an env var is not HSM-backed | High | OPEN | Use a scoped signer service with limits and audit logs |
| S-12 | SEP-1 file is unsigned | Low | ACCEPTED | `SIGNING_KEY` intentionally absent; no signed-toml claim |
| S-13 | No PITR/off-site backup | High | OPEN | Enable provider PITR; ship ciphertext to a separate account/region |

No critical *code* vulnerability was confirmed in this review. That statement is
limited by the unrun Rust suite and the absence of an independent audit; it is
not a clean bill of health.

## 4. Financial invariants

These must hold; the TS money helpers and API suites exercise parts of them, but
the on-chain invariants are not re-proved here.

1. Sum of settled payments minus refunds and fees equals the contract balance
   for the asset (per merchant and globally).
2. A payment cannot be marked `SETTLED`/`PAID` without a successful ledger
   transaction whose contract event matches token, payer, merchant, amount and
   reference.
3. A refund cannot exceed the settled amount and must reference an existing
   payment.
4. Settlement windows cannot claim the same payment twice; `batchKey` is unique.
5. Fee basis points never exceed the configured cap; integer math only.
6. Escrow release plus refund never exceeds the funded amount.
7. A subscription charge cannot exceed the subscriber's authorized amount or
   occur after expiry/revocation.

Evidence: `packages/config/src/money.test.ts` (fixed-seed invariants),
`apps/api/src/**/*.test.ts` (217 tests, real PostgreSQL), migration `0008`
constraints. Rust invariant tests: **not run**.

## 5. Threat model summary

Primary threats and controls:

| Threat | Control | Residual risk |
| --- | --- | --- |
| API compromise | No customer keys stored; operator key scoped; rate limits; audit logs | Hot operator key can execute allowed settlement/refund operations until rotated |
| Forged payment confirmation | Contract event + transaction result verification | RPC trust; mitigated by direct ledger/event checks and indexer reconciliation |
| Webhook forgery/replay | AES-256-GCM encrypted signing secrets, HMAC overlap rotation, timestamp checks, unique event id and retained delivery log | Key-manager rotation still requires a coordinated deployment and operational drill |
| SSRF via webhook URL | Allowlist/guard, no private ranges | DNS rebinding is an inherent risk; guard is unit-tested, not pen-tested |
| Indexer outage | Durable cursor, idempotent upserts, replay, DLQ | No resident worker; cron latency |
| Key loss/compromise | Multisig design, pause, rotation runbook | Ceremony not executed; recovery not tested |
| DB loss | Encrypted logical backup, restore drill, replayable projections | No PITR/off-site copy; off-chain merchant data is not on chain |
| Admin abuse | Roles, timelock, no escrow confiscation | Single hot key today |

Full threat model: [THREAT_MODEL.md](THREAT_MODEL.md).

## 6. Regulatory note

W-Pay is non-custodial software. KYB/AML/sanctions/privacy obligations depend on
the operator's jurisdiction and on whether fiat rails or custodial services are
added. **No compliance certification exists and none is claimed.** A licensed
partner is required for fiat on/off-ramps.

## 7. Audit-preparation package

Ready for an auditor:

- 16 contract inventory and deployment record (`deployments/testnet.json`,
  `DEPLOYMENTS.md`).
- Authorization matrix (above) and threat model.
- Financial invariants (above).
- API/indexer test evidence and commands.
- Known risks and open findings (this document).
- Deployment hashes and Testnet transaction hashes.

Missing before audit: a Rust build/test run, fuzz targets, and the finalized
Mainnet authority design.
