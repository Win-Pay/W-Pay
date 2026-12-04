# Incident Response Plan

Status: **documented, not exercised.** No incident drill has been run. On-call
contacts, status-page ownership and escalation targets must be filled in by the
operator before production use.

This plan covers the W-Pay API, indexer, webhooks, databases and the Stellar
contracts it uses. The chain is authoritative for funds; the database is a
projection.

## 1. Severity

| Severity | Definition | Examples | Response target |
| --- | --- | --- | --- |
| SEV-1 | Funds at risk, wrong funds movement, or payment confirmation unavailable | Compromised admin/operator key, contract paused unexpectedly, duplicate settlement, API fully down | Immediate; page owner |
| SEV-2 | Major feature unavailable or data integrity uncertain | Hosted DB down, indexer > 1 h behind, webhook delivery failing, refund execution stuck | < 30 min |
| SEV-3 | Degraded but payments still work | One dashboard down, RPC latency, one webhook endpoint failing | < 4 h |
| SEV-4 | Cosmetic/documentation | Broken link, stale count | Next business day |

## 2. Roles

| Role | Responsibility | Assigned to |
| --- | --- | --- |
| Incident commander | Declares severity, coordinates, approves containment | **Unassigned — operator must name** |
| Technical lead | API/indexer/database remediation | **Unassigned** |
| Key custodian | Pause/rotate/multisig actions | **Unassigned — two signers required once multisig exists** |
| Communications | Merchant/customer updates, status page | **Unassigned** |
| Scribe | Timeline, evidence links, postmortem | **Unassigned** |

No names are invented here. A plan without named owners is a gap (see
`ULTIMATE_GAP_ANALYSIS.md` G-06/G-12).

## 3. First 15 minutes

1. Declare severity and open an incident channel/issue.
2. Capture the timeline: first symptom (UTC), detection source, affected origin.
3. Check, in order:
   - `GET /v1/health` and `/v1/health/ready`
   - `GET /v1/health/metrics`
   - `GET /v1/admin/indexer/consistency`
   - `GET /v1/admin/settlements/reconciliation`
   - hosting/database provider status
4. Do **not** delete logs, database rows or deployment records.
5. If funds may have moved wrongly: pause the relevant contracts using the
   Pauser authority, then investigate. Pausing stops new operations; it does not
   reverse ledger state.

## 4. Runbooks

### 4.1 API outage or bad deploy

1. Confirm the failure is the API, not the provider or browser wallet.
2. Roll back the hosting deployment to the last known-good build first.
3. Database changes are additive; do not drop tables to roll back code.
4. Payments already signed remain valid on chain. Tell users to keep the tx hash;
   confirmation can be retried with `POST /v1/invoices/public/:number/confirm`.
5. Verify with `/v1/health/ready` and one public invoice lookup.

### 4.2 Stellar RPC outage or degraded Horizon

1. Switch `STELLAR_RPC_URL` to a trusted alternate and redeploy if the outage is
   provider-specific. Do not point at an unverified endpoint.
2. Health will report `soroban: down`; do not mark payments confirmed from
   database state alone.
3. Queue/retry confirmation; the indexer resumes from its durable cursor.
4. Verify a known transaction on Horizon before resuming settlement execution.

### 4.3 Indexer lag, drift or failed events

1. Read `/v1/admin/indexer/status`, `/failures` and `/consistency`.
2. Resolve or retry dead-letter events; do not hand-edit payment rows.
3. If projections are wrong, replay from a ledger before the divergence with
   `POST /v1/admin/indexer/replay`; repeat until `done:true`.
4. Compare settled totals with contract balances; record the reconciliation.

### 4.4 Webhook backlog/DLQ

1. Inspect delivery history and failures.
2. Fix the endpoint or rotate its secret, then replay the dead-letter records.
3. Deliveries are idempotent per event id; duplicates must be tolerated.
4. If a secret is compromised, rotate it and replay only after the endpoint is
   updated.

### 4.5 Suspected key compromise (SEV-1)

1. Pause contracts with the Pauser authority.
2. Rotate `JWT_SECRET`, database credentials, API keys and
   `SOROBAN_SOURCE_SECRET`.
3. Revoke the compromised address/role. With multisig, replace that signer;
   never print or transmit the replacement seed.
4. Move treasury funds only through the authorized treasury path and the
   timelock. Do not attempt an unreviewed emergency transfer.
5. Preserve logs, audit entries and transaction hashes.
6. Postmortem must state whether any transaction was authorized by the
   compromised key.

### 4.6 Database loss or corruption

Follow `docs/DISASTER_RECOVERY.md`: restore the last encrypted backup, run
migrations, replay contract events from a ledger before the incident, and
reconcile. Off-chain merchant/user records not on chain require the backup.

### 4.7 Duplicate or wrong settlement

1. Stop automation (`SETTLEMENT_AUTOMATION=off` or disable the worker).
2. Identify the batch/window and the on-chain transaction.
3. Do not delete records; mark the incident and reconcile amounts.
4. If funds moved to a wrong destination, legal/ops handling depends on the
   destination; there is no admin seizure path by design.

## 5. Communications

- SEV-1/2: acknowledge publicly within 30 minutes if payment confirmation is
  affected; update every 60 minutes until resolved.
- State only verified facts. Never claim funds are safe without checking contract
  balances.
- Never include secrets, private keys, customer personal data or full internal
  URLs with tokens in updates.

## 6. Evidence preservation

- Keep the incident issue, deployment ids, transaction hashes, ledger numbers,
  request ids and relevant logs.
- Do not rewrite deployment records; add a new dated record.
- Rotate credentials after capturing what is needed to investigate.

## 7. Postmortem

Within 5 business days: timeline, impact, root cause, detection gap, what went
well, corrective actions with owners/dates, and whether a release gate or gap
register entry changes. Blameless, but specific about control failures.

## 8. Known gaps in this plan

- No named on-call rotation or paging integration.
- No status page or merchant notification list is configured in the repository.
- No incident drill, game day or backup restore-under-pressure exercise has run.
- Monitoring/alert delivery is not deployed; detection depends on manual checks.
