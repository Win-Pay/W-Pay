# Solution plan: issues #12 and #13

How each issue would be solved. This document only describes the approach; no source, test or contract files are changed here.

**Finding: both issues describe an older state of the code.** Reading the current `main` shows that much of what they ask for is already in place. The plan below lists what is already done, and only the real remaining gaps become work.

## #12: MerchantRegistry scalar settlement updates

### What is already true

- **The scalar payload is decoded.** `MerchantRegistry.update_settlement` publishes `(symbol "settle", id)` with the new address as the event data (`merchant-registry/src/lib.rs`, around line 234). In `apps/indexer/src/decode.ts` both places that read it use `asString(args[0] ?? event.data)` (around lines 367 and 607), with a comment explaining the scalar payload. The generic `tuple()` helper still returns `[]` for non-array data, but these two call sites fall back to `event.data`, so the first argument is no longer lost.
- **A false projection is recorded as a failure.** In `ingestContract` (`indexer.ts`, around lines 436 to 480), after the raw `IndexedEvent` is stored, a projection that returns `false` creates an `IndexerFailure` with the rejection reason, or "projection could not match a unique local record" when none is given. For `merchant.settlement`, the apply step returns `count > 0`, so an unknown merchant is recorded as a failure.
- **Contract-generated fixtures exist** (commit `7bb662f`), which is the right base for tests.

### What is still wrong

- **A `null` projection is silent.** In `decode.ts` around line 608, `if (!registryId || !settlement) return null;`. In `ingestContract`, `if (!projection) return { didApply: false, ... }` runs after the raw event is stored and creates **no** `IndexerFailure`. So a settlement event whose address cannot be read (wrong shape, empty value, or a future change in the contract) is dropped without trace. The same pattern applies to every other event kind that returns `null` for a malformed payload.

### Plan

1. **Separate "not interesting" from "malformed".** Give `planEvent` a way to say which: return `null` only for kinds the indexer deliberately ignores, and throw a `ProjectionPlanError` (or return `{ error }`) for a known kind with an unusable payload. `ingestContract` already records `planError` as a failure ("projection planning failed: ..."), so no new storage is needed.
2. **Apply it to `merchant.settlement` first.** A missing registry id or an address that fails validation (a Stellar address check, not just non-empty) becomes a planning error. Then audit the other `return null` branches in `planEvent` and convert the ones that mean "known event, bad data".
3. **Tests:**
   - the contract-generated `settle` fixture projects to `merchant.settlement` with the address;
   - a tuple-shaped payload (the old assumption) still works if it appears;
   - an empty or invalid payload creates an `IndexerFailure` with a clear reason;
   - an unknown merchant creates a failure and the event stays replayable;
   - replaying the same event twice leaves one row and one failure state.
4. **Docs:** a line in `docs/INDEXER.md` that every known event kind either projects or records a failure, and never drops silently.

## #13: deterministic matching of `payment.settled`

### What is already true

- **Token is part of the match.** The contract publishes `(payer, merchant_id, amount, fee, token)` for `payment` events (`payment-router/src/lib.rs`, around lines 154 to 158). `applyPaymentSettled` in `indexer.ts` (around line 1020) first looks up an existing payment by `contractPaymentId` or `txHash`, and its candidate query adds `token: p.token`. If nothing matches the token but a payment matches without it, the event is rejected with an explicit "payment token mismatch" failure.
- **The contract payment id is persisted** on the linked payment (the update passes `contractPaymentId`), a unique id is enforced, and a payment id already linked to another row is rejected.
- **Amount, payer and merchant are re-checked** after the match, and a settled payment is never re-pointed at a different transaction.
- **Ambiguity is a durable failure,** not a silent mislink: `single(candidates)` returns nothing for two candidates, and the event becomes an `IndexerFailure` ("no unique local payment matches ...").
- **Replay is already idempotent** through the unique event index.

### What is still missing

- **Memo is not in the event** and not used. The contract does not publish it, so a unique match among identical intents is impossible without a contract or API change.
- **The quarantine record has no candidate ids.** The failure reason is a string without the ids of the two or more candidate payments.
- **There is no relink flow.** `POST indexer/failures/:id/resolve` (`apps/api/src/modules/platform.ts`, around line 1338) only marks a failure resolved with a note. It does not attach the on-chain payment to a database payment, so a payment can stay `PENDING` after a confirmed on-chain settlement.
- **No reconciliation report** lists on-chain settled payments that have no linked `Payment` row.
- **Integration tests** for the listed cases (two identical pending payments, two tokens, payment created after the event, replay, wrong amount, wrong merchant) were not found; `indexer.integration.test.ts` has none of those scenarios by name.

### Plan

1. **Record candidates.** When a match is ambiguous, store the candidate payment ids in the failure (`projection` is already a JSON column, so add `candidateIds`, or write them into a new nullable `details` column). Return them from the failures list API.
2. **Relink endpoint.** `POST /v1/admin/indexer/failures/:id/relink` (role `OPERATOR` or `ADMIN`) with `{ paymentId }`. In one transaction it checks that the failure is unresolved and of kind `payment.settled`; that the chosen payment is `PENDING`, unlinked, and agrees with the event on token, amount, payer and merchant (the same checks as the automatic path); then it re-runs `applyPaymentSettled` with that payment forced, sets `contractPaymentId`, and marks the failure resolved with `resolvedBy` and a note. It writes an audit record (`indexer.failure.relink`) with the candidate ids, the chosen id and the operator. A payment already linked elsewhere returns 409.
3. **CLI wrapper** (optional): `pnpm indexer:relink <failureId> <paymentId>`, calling the same service so the admin API and CLI share one code path.
4. **Reconciliation report.** A query and admin endpoint (`GET /v1/admin/indexer/reconciliation/payments`) that lists `payment` events in `IndexedEvent` whose contract payment id has no `Payment` row, with age and amount, plus a gauge `unlinked_settled_payments` and a line in the indexer health output, so the number is measurable and alertable.
5. **Prevent the ambiguity at the source (contract or API change, separate PR).** Options, in order of cost: (a) have the API reserve a unique intent (a nonce or reference) in the transaction memo and have the contract publish it in the event; (b) include the memo or a payment reference in the `payment` event. Either is a contract change, so it needs a redeploy, which `docs/TESTNET_VERIFICATION.md` already describes, and event fixtures must be regenerated. Until then, ambiguity is handled by steps 1 and 2.
6. **Tests (PostgreSQL integration, plus projector unit tests):**
   - two pending payments with the same payer, merchant, amount and token produce one failure with both candidate ids, and relinking one settles it and leaves the other pending;
   - two pending payments with the same amount in different tokens link only the one with the matching token;
   - a payment created after the event arrived is linked by a later replay or relink;
   - replaying a settled event twice changes nothing;
   - wrong amount and wrong merchant are rejected with their reasons;
   - the relink endpoint refuses a payment that disagrees with the event, or one already linked, and the API cannot settle the same payment twice.
7. **Docs:** `docs/INDEXER.md` gets the matching rules (in order), the quarantine behaviour and the relink and reconciliation steps.

## Order

1. #12 steps 1 and 2 (stop silent drops), because #13's reporting builds on failures being recorded.
2. #13 steps 1, 2, 4 and 6 (candidate ids, relink, report, tests).
3. #13 step 5 (contract or API change), as a separate PR with redeploy notes.
