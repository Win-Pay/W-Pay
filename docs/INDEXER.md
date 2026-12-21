# Indexer

The indexer (`apps/indexer`) turns Soroban contract events into the Postgres
read model used by the API and dashboards. Money stays on-chain; the database is
a projection that can be rebuilt by replaying events.

## Runtime

```
INDEXER_START_LEDGER   first ledger to read when no checkpoint exists (default 1)
INDEXER_BATCH_SIZE     events requested per contract per tick (default 100)
INDEXER_INTERVAL_MS    poll interval (default 5000)
INDEXER_PORT           health/metrics HTTP port (default 4100)
CONTRACT_*_ID          one id per contract; unset contracts are skipped (use the ids from deployments/testnet-2026-12-18.json for the current source-matched Testnet deployment)
STELLAR_RPC_URL        single-endpoint override (legacy-compatible)
STELLAR_RPC_URLS       ordered failover list; takes precedence over STELLAR_RPC_URL
STELLAR_RPC_FALLBACK_URLS  endpoints appended after the primary endpoint(s)
STELLAR_RPC_*_MS / STELLAR_RPC_MAX_ATTEMPTS / STELLAR_RPC_CIRCUIT_*  shared resilience bounds
```

The indexer shares `ResilientRpcClient` and `resolveRpcUrls`/`rpcResilienceFromEnv`
from `@wpay/config` and `@wpay/sdk` with the API. See
[ENVIRONMENT.md](ENVIRONMENT.md#stellar-rpc-endpoints-and-resilience) for the
full variable table, precedence and defaults.

`main.ts` runs one pass immediately, then ticks on the interval. A tick that
overlaps a previous one is skipped. Each configured contract runs independently:
a failure for one contract is logged with its contract name and does not stop
later contracts from ingesting and checkpointing. `GET /health` returns HTTP
`200` with `status: "ok"` only when the latest run succeeded, PostgreSQL queries
succeeded (`databaseUp: true`), there are zero unresolved failures, and zero
contracts failed; otherwise it returns HTTP `503` with `status: "degraded"`.
The JSON payload includes `lastRun`, `lastAttemptAt`, `lastSuccessAt`,
`lastError`, separate `lastRunError` and `lastDatabaseError` fields (so a DB
query failure never erases an ingestion error), `databaseUp`, `unresolvedFailures`,
per-contract status (`status`, `lastLedger`, `error`, `lastSuccessLedger`,
`lastSuccessAt`), `failedContracts`, and an aggregated `rpc` health report with
redacted per-endpoint circuit state, failure counts and the last endpoint used.

`GET /metrics` always returns parseable Prometheus text format (HTTP `200`) even
when PostgreSQL is unreachable, exposing `wpay_indexer_last_success_timestamp_seconds`,
`wpay_indexer_last_attempt_timestamp_seconds`, `wpay_indexer_last_run_timestamp_seconds`
(which tracks the last clean success and does not advance on failed ticks),
`wpay_indexer_last_run_ok`, `wpay_indexer_database_up`,
`wpay_indexer_run_failures_total`, `wpay_indexer_metrics_errors_total`,
`wpay_indexer_unresolved_failures`, `wpay_indexer_contracts_failed`,
`wpay_indexer_rpc_healthy_endpoints`, `wpay_indexer_rpc_open_endpoints`, and
per-contract `wpay_indexer_contract_status`, `wpay_indexer_contract_last_ledger`,
and `wpay_indexer_contract_last_success_timestamp_seconds` series. Operators use:

| Route | Role | Purpose |
| --- | --- | --- |
| `GET /v1/admin/indexer/status` | `OPERATOR` | Checkpoints, last run and health |
| `GET /v1/admin/indexer/failures` | `OPERATOR` | Unresolved and resolved dead letters |
| `POST /v1/admin/indexer/failures/:id/resolve` | `OPERATOR` | Mark a reviewed failure resolved (audit-logged) |
| `POST /v1/admin/indexer/replay` | `ADMIN` | Reset a contract checkpoint and replay bounded pages (audit-logged) |
| `GET /v1/admin/indexer/consistency` | `OPERATOR` | Cross-check checkpoints, failures and projection invariants |

The admin dashboard Indexer tab shows the consistency report (checkpoints, lag,
stale contracts, unresolved failures/gaps and projection invariants) to both
staff roles. It also provides an `ADMIN`-only replay form with the configured
contract, optional `fromLedger` and `maxPages` (1–50) inputs, a confirmation
that explains checkpoint mutation and audit logging, result counts, and a
continuation control while `done` is false.

## RPC failover and cancellation

Every `getEvents` call goes through `ResilientRpcClient`:

- Reads are bounded by `STELLAR_RPC_TIMEOUT_MS` per attempt and retried up to
  `STELLAR_RPC_MAX_ATTEMPTS` across the ordered endpoint list with bounded
  exponential backoff and jitter. Definitive JSON-RPC errors (for example a
  retention/cursor rejection) are not retried; the existing cursor fallback
  still resumes from the last ledger or the provider's oldest retained ledger.
- Transient failures (timeouts, transport errors, HTTP 429/5xx, transient
  JSON-RPC errors) mark the endpoint circuit; after
  `STELLAR_RPC_CIRCUIT_FAILURE_THRESHOLD` consecutive failures it opens for
  `STELLAR_RPC_CIRCUIT_COOLDOWN_MS`, is skipped, and then probes half-open.
  The indexer never calls `sendTransaction`, so the single-shot submission rule
  is not weakened here.
- `Indexer.lastRpcEndpoint` and `Indexer.rpcHealth()` expose the redacted last
  endpoint and per-endpoint state; the same report is folded into `/health` and
  the two `wpay_indexer_rpc_*` metrics. Endpoint URLs with credentials are
  redacted in errors and reports.
- Contract isolation is unchanged: `runOnce()` catches each contract's failure
  independently, records a `failed` result with a sanitized error, keeps its
  checkpoint, and continues with the remaining contracts. A failover outage
  therefore delays only the affected pass and does not stall healthy contracts
  or advance checkpoints past missing events.

## Ingestion algorithm

`Indexer.runOnce()` loops over every configured contract and isolates failures
per contract. A thrown RPC, database or domain-unique-conflict error produces a
`failed` `IngestResult` for that contract, leaves its checkpoint untouched, and
lets the remaining contracts continue in the same pass. The next tick retries
the failed contract from its unchanged checkpoint. Configured entries without
an id produce a `skipped` result. Results carry `contract`, `contractId`,
`status` (`succeeded` | `failed` | `skipped`), counters, `lastLedger` and a
sanitized `error` for failed contracts.

For each configured contract (`Indexer.ingestContract`):

1. Read the `IndexerCheckpoint` for the contract id (`lastLedger` plus the
   RPC `cursor`). The ledger fallback is
   `max(checkpoint.lastLedger, INDEXER_START_LEDGER)`.
2. If the checkpoint has a cursor, call `getEvents({ cursor, filters, limit })`
   so the pass resumes exactly where the previous page ended, including the
   middle of a ledger. If the RPC rejects the cursor (provider retention window
   expired), log it and fall back to
   `getEvents({ startLedger: lastLedger + 1, filters, limit })`; duplicates are
   absorbed by the unique event index. Without a cursor, start at `startLedger`
   and request `endLedger = startLedger + 5`, because some RPC providers return
   no events for an exact single-ledger range.
3. For each event: decode topics/value, plan a projection, then in **one
   Postgres transaction** insert `IndexedEvent` and apply the projection.
4. A duplicate `(contractId, txHash, eventIndex)` raises Prisma `P2002`; the
   transaction rolls back and the event is counted as `skipped`. A crash can
   therefore never persist an event without its projection (or vice versa).
5. Persist the new cursor and ledger. A non-full batch checkpoints at
   `latestLedger`; a full batch keeps the last processed ledger so events in the
   same ledger are not skipped. The checkpoint is only upserted when one of the
   two values changed.

## Event decoding and projections

`decode.ts` maps contract topics to kinds for `PaymentRouter`,
`RefundManager`, `EscrowManager`, `InvoiceManager`, `SubscriptionManager`,
`SettlementManager` and `MerchantRegistry`. `indexer.ts` applies:

| Event | Effect |
| --- | --- |
| `payment` | Verify the payload token matches the configured/local payment token, settle the matching `Payment`, set contract id/ledger/fee/net, mark linked invoice PAID. A token mismatch or missing token is dead-lettered explicitly |
| `refund_requested` / `refund_approved` / `refund_rejected` | Link the contract refund id and update status |
| `refund` | Update refunded amount/status (`PARTIALLY_REFUNDED`/`REFUNDED`) |
| `escrow_created` / escrow status | Link contract escrow id, move `CREATED` → `FUNDED` → final status |
| `invoice_created` / `invoice_paid` / invoice status | Link contract invoice id, mark paid, link payment |
| `plan_created` / plan status | Link `planIdOnChain`, toggle active |
| `subscription_created` / `charged` / `cancelled` | Link contract sub id, advance cycles/prepaid/next due, cancel |
| `subscription_lapsed` / `topped_up` | Persist `LAPSED` with the remaining prepaid balance; add prepaid cycles and reactivate `LAPSED → ACTIVE` when prepaid covers the plan amount |
| `settlement_opened` / `closed` / `executed` / `cancelled` | Link and advance settlement window |
| merchant registered/status/settlement | Link `registryId`, update status/settlement address |

### Event fixtures and drift checks

The decoder tests consume contract-generated fixtures checked in at
`apps/indexer/fixtures/contract-events.json` (`decode.fixtures.test.ts`), not
only hand-built ScVal payloads. Fixtures are produced by
`packages/contracts/event-fixtures`, which invokes the real contracts on the
Soroban test host and records each emitted event's base64-XDR topics and value.
They cover every event from the seven indexed contracts plus scalar, map,
tuple, bytes, i128, symbol and optional payload shapes.

Keep fixtures synchronized with contract event schemas:

```bash
pnpm contracts:fixtures        # regenerate after intentional event changes
pnpm contracts:fixtures:check  # CI check; fails on topic/data drift
pnpm --filter @wpay/indexer test
```

The contracts CI job runs `contracts:fixtures:check`; the JavaScript job runs
the fixture-consuming decoder tests. Contract changes that are not reflected in
the checked-in fixture fail the Rust check, and a regenerated fixture with a
stale decoder fails the TypeScript tests. See
[docs/CONTRACTS.md](CONTRACTS.md#events) for event schema ownership and the
update workflow.

### Payment token schema migration (#87)

`PaymentRouter.create_payment` now emits the `payment` event payload as
`(payer, merchant_id, amount, fee, token)` (topic `payment`, id as the second
topic). The indexer decoder and API transaction verifier both understand this
shape:

- The indexer verifies the event token against the payment's token before
  settling or linking. A missing token on a legacy event, or a token that does
  not match the expected payment, produces an explicit rejection/dead-letter
  (`payment token mismatch` / `payment event missing token`), never a silent
  match. Pending-payment candidate selection also filters by token.
- `POST /v1/payments/:id/confirm` (`SorobanService.verifyPaymentTransaction`)
  requires the event token to match the invocation/expected token when present;
  for backwards compatibility with contracts deployed before this change it
  tolerates a legacy four-element payload because the `create_payment`
  invocation itself still binds the token. A present token mismatch is always
  rejected.
- **Rollout order:** deploy the updated `PaymentRouter` (and regenerate
  `apps/indexer/fixtures/contract-events.json` with `pnpm contracts:fixtures`)
  before running the updated indexer against new traffic. An updated indexer
  pointed at an older deployed router will reject tokenless old-format
  `payment` events explicitly; pause the indexer and redeploy the router or
  drain/replay those events after the upgrade. Replayed events are deduplicated
  by `(contractId, txHash, eventIndex)`, so replaying after redeploy is safe.

### Terminal-state protection

Retries and out-of-order replays must not move a record backwards. Projections
apply conditional updates from an allowed source state and treat a terminal
record as already applied:

- refunded amounts are monotonic; a stale `refund` event cannot lower `refunded`.
- refund lifecycle moves forward only (`PENDING → APPROVED → EXECUTED` or
  `PENDING → REJECTED`); `refund.approved` records on-chain execution as
  `EXECUTED`, and a stale event cannot reopen or overwrite an `EXECUTED` or
  `REJECTED` refund.
- invoices move to `PAID`/`CANCELLED`/`EXPIRED` only from `OPEN`.
- escrows and subscriptions advance from their current state; a replayed
  `created`/`charged` event is a no-op.
- settlement windows only move forward (`OPEN → CLOSED → EXECUTED`,
  `OPEN|CLOSED → CANCELLED`).
- merchant status applies from an allowed source state
  (`PENDING|ACTIVE|SUSPENDED → CLOSED`, `ACTIVE → SUSPENDED`, etc.).

The integration suite includes a replay test that applies a stale event after a
terminal projection and asserts the terminal state is unchanged.

### Linking heuristics

API-created records do not know the contract id until an event arrives. The
indexer therefore matches a single unambiguous candidate:

- payments: unique PENDING payment with the same amount, payer and token (and
  merchant when the event carries the registry id); a tokenless legacy
  `payment` event is rejected explicitly rather than matched without a token;
- refunds/invoices/plans/escrows/settlements: unique record with matching
  amount (or period/token for settlements) and no contract id yet.

If zero or more than one candidate exists, the projection is skipped and the
event remains recorded (`applied=false`) with an `IndexerFailure` row. This is
intentional: the indexer never guesses which invoice a payment belongs to.
Operators can reconcile from the `IndexedEvent` payload or the failure row. A
settled payment is never re-pointed at another transaction, and a contract id
already linked to a different row is rejected.

## Failures, retries and dead letters

- Malformed events (`kind=unknown` or an undecodable value) and projection
  planning errors are persisted with the event and record an `IndexerFailure`
  that has no stored projection; they require a decoder/data fix.
- An ambiguous projection stores the planned projection JSON. Each `runOnce()`
  first calls `retryFailures(50)`, which re-applies stored projections in a
  transaction. A successful retry sets `resolvedAt`; a failed retry increments
  `attempts` and keeps the row for the next tick.
- Later successful application of the same event resolves any prior failure.
- `IndexerFailure` is unique on `(contractId, eventIndex)`, so replays do not
  multiply rows. Unresolved failures turn the health check to `degraded` and are
  visible through metrics and the admin endpoints; they are never silently
  dropped. Integration tests cover retry recovery and persistent ambiguity.

## Replay and recovery

- The checkpoint is per contract in `IndexerCheckpoint` and stores both the last
  ledger and the RPC cursor. `Indexer.resetCheckpoint(contract, fromLedger)`
  upserts `lastLedger` and clears the cursor, forcing ledger mode.
- `Indexer.replay(contract, { fromLedger, maxPages })` resets the checkpoint and
  calls `ingestContract` until a partial page or the page cap (default 10,
  hard cap 100; the admin route caps the request at 50). The RPC request stays
  bounded so the HTTP endpoint fits inside a serverless timeout; call it again
  to continue from the advanced cursor.
  `done` is true only after a final partial page. Inserts are idempotent and
  projections converge on event state.
- `POST /v1/admin/indexer/replay` exposes the same operation:
  ```bash
  curl -s "$API/v1/admin/indexer/replay" -X POST \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
    -d '{"contract":"PaymentRouter","fromLedger":123456,"maxPages":10}' | jq
  ```
  The route validates that the contract is configured, is audit-logged, and
  returns `pages`, `fetched`, `inserted`, `skipped`, `applied`, `failed`,
  `lastLedger` and `done`. Do not reset a checkpoint without a ledger that
  actually covers the incident; replay is not a substitute for a backup.
- The database can be rebuilt from a backup and a replay plus off-chain records
  (users, merchant profiles, invoices) that do not exist on-chain.

## Consistency checks

`Indexer.consistency(staleAfterMinutes = 30)` produces a read-only report at
`GET /v1/admin/indexer/consistency`: event counts by kind and ledger range,
configured contracts with checkpoint/staleness, unresolved failures and maximum
attempts, plus projection invariants:

| Counter | Meaning |
| --- | --- |
| `settledWithoutContractLink` | A settled payment has no `txHash` or `contractPaymentId` |
| `paidInvoicesWithoutPayment` | A `PAID` invoice has no linked payment |
| `executedWindowsWithoutTx` | An `EXECUTED` settlement window has no transaction hash |
| `unknownEvents` | Events decoded as `kind=unknown` (decoder gap or new contract event) |

`ok` is true only when every configured contract has a fresh checkpoint, there
are no unresolved failures, and all invariant counters are zero. A nonzero
counter is an investigation trigger, not proof of lost funds; inspect the event
or failure row before editing data.

## Reconciliation

`Indexer.reconcile(merchantId)` compares:
indexed `payment` events, settled payments, payments linked to a contract id,
and pending payments. Use it after a replay or when investigating a mismatch
between chain balances and dashboard totals.

## Limitations

- Polling, not streaming; latency is bounded by `INDEXER_INTERVAL_MS`.
- The RPC range workaround (`endLedger = startLedger + 5`) can re-fetch events
  that are deduplicated by the unique index; it does not lose them. An expired
  cursor does the same when falling back to the recorded ledger.
- Event schemas are decoded by topic order and checked by generated fixtures.
  A contract event shape change requires regenerating
  `apps/indexer/fixtures/contract-events.json` and updating `decode.ts` and its
  tests; `pnpm contracts:fixtures:check` fails until the fixture is regenerated.
- Ambiguous projections are skipped rather than guessed; they need operator
  reconciliation or a later retry once the matching local record exists.
- Malformed events and projection-planning errors are dead-lettered and only
  clear after a code/data fix; retrying them does not change their outcome.
