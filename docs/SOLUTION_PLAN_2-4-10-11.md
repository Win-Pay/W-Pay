# Solution plan: issues #2, #4, #10 and #11

How each issue would be solved. This document only describes the approach; no source, workflow or migration files are changed here, and nothing here touches production.

**Findings that change the plan:**

- **#2 and #4 are operations tasks**, not code changes. #2 needs the owner's Neon and Vercel access; #4 needs the owner to set production secrets. They are planned as runbooks, and the steps that need credentials are marked **owner**.
- **The repo has moved since #2 was written.** `packages/database/prisma/migrations/` now has 22 directories (the issue says 8), including two directories that share the `0010_` prefix. Migration `0008_settlement_automation` is only one of many that would be pending.
- **Part of #10 is already done.** `apps/indexer/src/indexer.ts` handles a `subscription.lapsed` event (it sets `LAPSED`), and `apps/indexer/src/decode.ts` decodes it. The rest of #10 is still accurate.
- **#10's text was cut off** in the copy of the issue used for this plan, so only the visible requirements are covered. Check the original for anything after "never reconciles prepaid remaining after the".

## #2: apply pending migrations and redeploy (runbook, owner)

1. **List what is pending.** Against the Neon database, compare `_prisma_migrations` (finished rows) with the directories in `packages/database/prisma/migrations/`. Expect many more than one. Do not assume only `0008` is missing.
2. **Review the pending migrations before running them.** Read each one for destructive statements (drops, type changes, NOT NULL additions without defaults). The two `0010_` directories (`0010_notification_events` and `0010_refresh_token_rotated_at`) sort alphabetically, so Prisma applies them in that order; confirm they do not depend on each other in the other order.
3. **Backup.** Take a Neon branch or a `pg_dump` and confirm it restores. This depends on #4: the scheduled backup has never succeeded, so do not rely on it.
4. **Migrate.** Run `pnpm db:migrate` with the owner's `DATABASE_URL` for the production database (`?sslmode=require`), from a clean checkout of the commit being deployed. Do not paste the URL into issues or logs.
5. **Confirm.** The count of finished rows in `_prisma_migrations` equals the number of migration directories.
6. **Redeploy** the API on Vercel from the same commit (the frontends only if their code changed).
7. **Verify.** The health endpoint reports healthy, and `GET /v1/admin/settlements/automation` with an admin token returns 200 instead of 404.
8. **Roll back plan.** Write down the Neon branch to restore from, and the previous Vercel deployment to promote, before step 4.

## #4: scheduled backup failure (owner action, then verify)

`docs/DISASTER_RECOVERY.md` already records the situation. Of the two failures:

- **`restore-drill`** failed on `invalid URI query parameter "schema"`. This was fixed: `scripts/lib/postgres-url.mjs` strips Prisma-only parameters, with a test run by `pnpm test:scripts`.
- **`backup`** fails at preflight because the `production` environment has neither `DATABASE_URL` nor `BACKUP_GPG_PASSPHRASE`. No code change can fix this.

Steps:

1. **Owner:** add both as environment secrets under Settings, then Environments, then `production`. Use a strong passphrase and store it in a password manager, since a backup can't be decrypted without it.
2. **Owner:** consider adding protection rules to the `production` environment (required reviewers or a branch restriction), which the doc notes it lacks.
3. Run the workflow manually (`workflow_dispatch`) and check that `backup`, `verify-backup` and `restore-drill` all pass.
4. Download the artifact once and do a manual restore into a scratch database to prove the passphrase and dump work.
5. Close the issue once a scheduled run succeeds, and update the "Current state" paragraph in `DISASTER_RECOVERY.md`, which currently says production backup is blocked.

## #10: indexer subscription projection (`apps/indexer/src/indexer.ts`, `apps/indexer/src/decode.ts`, `apps/api/src/modules/operations.ts`)

Problems visible in the code:

- **Creation:** `operations.ts` stores `prepaid = plan.amount * cycles` and `cyclesCharged: 0` when the subscription is created, but the contract charges the first cycle inside `subscribe` and does not emit a separate charge event. The indexer's creation case sets `nextDueAt` from `Date.now()` (around line 1804) instead of the event or ledger time.
- **Charge events:** the charge case (around lines 1822 to 1829) adds `projection.cyclesCharged` to the stored counter, but the contract publishes the cumulative count, so cycles are double-counted. It also advances `nextDueAt` from the stored value by one interval without accounting for the first charge.
- **Lapse and reconciliation:** the `subscription.lapsed` case exists. What remains is making `prepaid` authoritative from the event (it already accepts `projection.prepaid` when present) and reconciling it on later events.

Plan:

1. **Treat event values as authoritative.** On a charge, set `cyclesCharged = projection.cyclesCharged` (an assignment, not an addition) and set `prepaid` from the event when it is present, falling back to subtraction only when it is not.
2. **Creation alignment.** On creation, set `cyclesCharged = 1`, `prepaid = plan.amount * (cycles - 1)` and `nextDueAt = eventTimestamp + intervalSecs`, using the ledger close time from the event, not `Date.now()`. Make the API's pre-creation row (`operations.ts`) consistent with this, or let the indexer overwrite it.
3. **Next due time.** Compute `nextDueAt` from the contract's own next-due value when the event carries it; otherwise from the event timestamp, not the stored value, so retries and replays are idempotent.
4. **Lapse.** Keep the `LAPSED` transition and add tests for it, including a top-up that restores `ACTIVE` when `prepaid >= plan.amount` (the code at around line 1893 already checks this).
5. **Replays.** Make each handler idempotent (re-applying the same event leaves the same row), and add a test for out-of-order and duplicate events.
6. **Backfill.** Write a one-off reconciliation script that recomputes `cyclesCharged`, `prepaid` and `nextDueAt` for existing rows from the stored events table, run first in dry-run mode and reviewed before it writes.
7. **Tests:** extend `decode.test.ts` and add indexer tests for: create then charge (counter and prepaid correct), cumulative-count events, lapse, top-up, replay and a multi-cycle subscription through to completion.

## #11: subscription charging keeper (`apps/api/src/maintenance.ts`, `apps/api/src/soroban.service.ts`, `packages/sdk/src/builders.ts`)

Confirmed in the code: `packages/sdk/src/builders.ts` defines `chargeSubscription(subscriptionId)` (line 216), and nothing in `apps/api/src` calls it. `soroban.service.ts` has an `operatorSigner()` limited by an allow-list (`SETTLEMENT_OPERATOR_METHODS` in `operator-signer.ts`), and `maintenance.ts` already runs the optional settlement worker.

Plan:

1. **Dependency on #10.** The keeper decides what is due from `nextDueAt`, `status` and `prepaid`, so land #10 first or the keeper will charge on wrong data.
2. **Signing policy.** Extend the allow-list in `operator-signer.ts` to permit the subscription manager's `charge` method for the operator key, with a test that no other method on that contract becomes allowed.
3. **Service method.** Add `chargeSubscription(subscriptionId)` to `SorobanService`: build the call with the SDK builder, sign with `operatorSigner()`, submit, wait for confirmation and return the outcome (charged, lapsed or already charged).
4. **Due scan.** A new `SubscriptionChargeService` (modelled on `SettlementAutomationService`): select subscriptions where `status = ACTIVE` and `nextDueAt <= now`, ordered by `nextDueAt`, limited per pass, with a database lock (`FOR UPDATE SKIP LOCKED` or an advisory lock) so two maintenance replicas never charge the same subscription.
5. **Attempts and retry.** Record attempts (a `SubscriptionChargeAttempt` table, or columns for attempt count, last error and next retry time) with exponential backoff and a cap, after which an alert is raised and the subscription stays visible for manual action. Treat a contract rejection for "not yet due" as success-without-charge, not as a failure.
6. **Wire into maintenance.** Run it as another step in `maintenance.ts`, behind a flag (`SUBSCRIPTION_KEEPER_ENABLED`) like settlement automation, and include its result in the maintenance summary.
7. **Do not double charge.** The indexer is the source of truth for state afterwards; the keeper must not update `cyclesCharged` or `prepaid` itself, only record the attempt, and leave the projection to the indexer's charge event.
8. **Metrics and docs.** Counters for due, charged, failed and lapsed, an alert when the oldest due subscription is more than one interval late, and a short runbook entry.
9. **Tests:** only due, active subscriptions are selected; a successful charge is recorded; failures back off and then stop; concurrent runs do not double charge; the signer refuses any other contract method.

## Order

1. #4 (owner sets secrets) and #2 (owner runs migrations) can proceed in parallel, and #2 should wait for a verified backup.
2. #10 (projection fixes and backfill).
3. #11 (the keeper, on top of correct data).
