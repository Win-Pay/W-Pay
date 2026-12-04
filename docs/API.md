# API reference

Base URL: `${API_PUBLIC_URL}/v1`. All requests and responses are JSON.
Amounts are decimal strings in base units (`"10000000"` = 1.0000000 XLM or the
asset's 7-decimal unit).

**Hosted deployment note (2026-11-22):** the hosted Vercel API was last migrated
at 7 and has not been redeployed with the checkout's settlement automation and
indexer replay/consistency routes (`0008_settlement_automation` is still
pending). They are implemented and tested in this repository; run
`pnpm db:migrate` against Neon and redeploy the API before relying on them in
production.

## Authentication

| Method | Header |
| --- | --- |
| Merchant/customer JWT | `Authorization: Bearer <token>` |
| API key | `X-API-Key: wpay_<prefix>_<secret>` |
| Wallet challenge | `POST /auth/wallet/challenge`, then `POST /auth/wallet/verify` |

API keys are stored as SHA-256 hashes with a searchable prefix and carry scopes
(`payments:read`, `payments:write`, `invoices:read`, …). Show the secret once at
creation; it cannot be retrieved later.

Wallet auth uses SEP-53: the server issues a single-use, expiring challenge
message containing the domain and nonce; the client signs it with
`signMessage` and posts the base64 signature. Login is only issued after the
signature verifies for the claimed `G...` address.

Every login, registration and wallet verification returns an `AuthSession`:

```json
{
  "accessToken": "<jwt>",
  "expiresIn": 3600,
  "refreshExpiresIn": 2592000,
  "csrfToken": "<opaque>",
  "user": { "id": "...", "role": "MERCHANT", "stellarAddress": "G..." }
}
```

The refresh token is **not** in the body or JavaScript-readable storage. It is
set as an `HttpOnly`, `Secure` cookie scoped to `/v1/auth` (`SameSite=None` by
default in production, configurable to `Lax` with a first-party
`COOKIE_DOMAIN`). A second `HttpOnly` CSRF cookie is set, and the returned
`csrfToken` must be sent as `x-csrf-token` on refresh and logout. Browsers must
send requests with credentials (the SDK does). `GET /auth/csrf` issues a fresh
CSRF token/cookie for session restore after a reload.

Refresh tokens are opaque, stored only as SHA-256 hashes and grouped into a
family. `POST /auth/refresh` reads the cookie, rotates it and returns a new
session body plus new cookies; presenting an already-rotated token is treated
as theft and revokes the whole family. `POST /auth/logout` revokes the cookie's
token and clears the cookies; `POST /auth/logout-all` (bearer auth) revokes
every token for the user. Access tokens are short-lived JWTs and remain valid
until expiry after logout, so clients must clear them locally.

State-changing requests carrying an `Origin` header are rejected unless the
origin is in `WEB_PUBLIC_URL` / `CORS_ORIGINS` / `API_PUBLIC_URL`; this blocks
login CSRF and form-style cross-site posts.

## Errors

```json
{ "error": { "code": "MERCHANT_INACTIVE", "message": "Merchant is not active", "requestId": "..." } }
```

`400` validation, `401` unauthenticated, `403` forbidden/scope, `404` not found,
`409` conflict/idempotency mismatch, `422` business rule, `429` rate limited,
`503` dependency or configuration unavailable. Responses never hide a missing
contract configuration behind a success.

## Endpoints

### Auth
| Method | Path | Description |
| --- | --- | --- |
| POST | `/auth/register` | Create a user + merchant; sets session cookies |
| POST | `/auth/login` | Email/password → access token; sets session cookies |
| GET | `/auth/csrf` | Issue a CSRF token/cookie for session restore |
| POST | `/auth/wallet/challenge` | Issue a signable challenge |
| POST | `/auth/wallet/verify` | Verify signature, issue token; sets session cookies |
| POST | `/auth/refresh` | Rotate the refresh cookie; requires `x-csrf-token` |
| POST | `/auth/logout` | Revoke the refresh cookie; requires `x-csrf-token` |
| POST | `/auth/logout-all` | Revoke all refresh tokens for the user |
| GET | `/auth/me` | Current principal and scopes |

### Merchants
| Method | Path | Description |
| --- | --- | --- |
| POST | `/merchants` | Register a merchant |
| GET | `/merchants` | List (operator/admin sees all, merchant sees own) |
| GET | `/merchants/:id` | Profile |
| PATCH | `/merchants/:id` | Update name, webhook URL; settlement only while unlinked |
| POST | `/merchants/:id/settlement-intent` | Build the on-chain settlement-address update for a registry-linked merchant |
| POST | `/merchants/:id/approve` | Operator approval (on-chain tx when configured) |
| POST | `/merchants/:id/suspend` | Suspend/reactivate (on-chain tx when configured) |

A merchant creating its own record (`POST /merchants`) must pass an
`ownerAddress` equal to the `G...` wallet authenticated on the account; this
prevents registering a merchant that pays out to an unrelated address. The fee
is platform-controlled: non-staff requests always get the platform rate
(250 bps), and `PATCH /merchants/:id` does not change `feeBps`. Only requests
made by an `ADMIN`/`OPERATOR` principal may set `feeBps` at creation. Approve
and suspend are operator-only and build an on-chain transaction when the
merchant has a `registryId`; without contract configuration they update the
database only and return `transaction: null`.

Once a merchant has a `registryId`, its settlement address is contract state:
`PATCH /merchants/:id` rejects a settlement change with `409`, and
`POST /merchants/:id/settlement-intent` returns the
`merchant_registry.update_settlement` transaction for the owner to sign. A
registry-linked merchant's status is not written optimistically; approval,
suspension and reactivation return the intent and the indexer applies the new
status when the contract event arrives. Reactivation uses
`merchant_registry.reactivate`, not `approve`.

### Payments
| Method | Path | Description |
| --- | --- | --- |
| POST | `/payments` | Create a payment/intent; `Idempotency-Key` required |
| GET | `/payments` | Cursor-paginated list |
| GET | `/payments/:id` | Detail with fee split |
| GET | `/payments/:id/intent` | Unsigned XDR for wallet signing |
| POST | `/payments/:id/confirm` | Confirm with `txHash`; verifies on-chain result |

### Invoices
| Method | Path | Description |
| --- | --- | --- |
| POST | `/invoices` | Create an invoice |
| GET | `/invoices` | List |
| GET | `/invoices/public/:number` | Public invoice view (no auth) |
| POST | `/invoices/public/:number/intent` | Public payment intent |
| POST | `/invoices/public/:number/confirm` | Confirm a submitted tx hash against the chain |
| GET | `/invoices/:id` | Merchant view |
| POST | `/invoices/:id/cancel` | Cancel an open invoice |

The public invoice view intentionally omits customer email, payment ids and
merchant-internal fields, but includes what checkout needs to disclose the
payment: `merchantName`, `merchantWebsite`, `merchantDescription`, `feeBps`,
`fee` and `net` (merchant proceeds). It also carries `asset` — the registry
entry for the invoice token — so a checkout can show the asset **code, issuer,
network and verification status** instead of a bare contract id. `paymentLinkId`
is set when the invoice came from a payment link. `fee` is deducted from the
invoice amount; the payer signs a transfer of the full `amount`. Confirmation
verifies the envelope, memo, contract arguments and emitted event before the
invoice becomes `PAID`; a client-supplied hash alone is never sufficient.

### Payment links
| Method | Path | Description |
| --- | --- | --- |
| POST | `/payment-links` | Create a reusable checkout link |
| GET | `/payment-links` | List (merchant-scoped) |
| GET | `/payment-links/:id` | Detail |
| PATCH | `/payment-links/:id` | Pause/resume, or change description, expiry, max uses |
| GET | `/payment-links/public/:slug` | Public link view (no auth) with resolved asset |
| POST | `/payment-links/public/:slug/redeem` | Issue a fresh invoice for this payer (no auth) |

A link stores `token`, `amount`, optional `expiresAt` and `maxUses`. Redeeming
atomically increments `uses` and creates a normal `OPEN` invoice, so the existing
intent, verification and webhook paths are unchanged. The redemption counter is
claimed with a conditional update, so concurrent requests cannot exceed
`maxUses`. Without a link expiry the issued invoice is valid for 24 hours.
`token` must be `native` or a Stellar Asset Contract id (`C...`); classic issuer
accounts cannot be paid through Soroban and are rejected with `400`.

### Assets
| Method | Path | Description |
| --- | --- | --- |
| GET | `/assets` | Curated assets for the configured network (no auth) |
| GET | `/assets?code=USDC` | Filter by asset code |
| GET | `/assets?token=native` | Resolve one token to `{code, issuer, network, verified, …}` |

Unknown tokens are returned with `code: null`, `verified: false` and
`riskLevel: "high"` rather than being guessed. The checkout must never present
an unregistered contract as a known asset.

### Escrows
| Method | Path | Description |
| --- | --- | --- |
| POST | `/escrows` | Create an escrow |
| GET | `/escrows` | List |
| GET | `/escrows/:id` | Detail |
| POST | `/escrows/:id/release` | Release to merchant |
| POST | `/escrows/:id/refund` | Refund payer |
| POST | `/escrows/:id/dispute` | Open dispute |
| POST | `/escrows/:id/resolve` | Resolve with operator decision |

### Refunds
| Method | Path | Description |
| --- | --- | --- |
| POST | `/refunds` | Request a refund |
| GET | `/refunds` | List |
| POST | `/refunds/:id/approve` | Merchant decision (settlement-address authority) |
| POST | `/refunds/:id/approve-transaction` | Build the contract approval tx once the on-chain refund id is linked; `409 REFUND_NOT_LINKED` before that |
| POST | `/refunds/:id/reject` | Merchant rejection |

### Subscriptions
| Method | Path | Description |
| --- | --- | --- |
| POST | `/subscriptions/plans` | Create a plan |
| GET | `/subscriptions/plans` | List plans |
| POST | `/subscriptions` | Subscribe (prepaid cycles) |
| GET | `/subscriptions` | List subscriptions |
| POST | `/subscriptions/:id/cancel` | Cancel |

### Platform
| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/health` | public | Liveness plus database, Soroban, Redis, indexer and contract flags |
| GET | `/health/ready` | public | Readiness: Postgres + Soroban RPC + Redis (`503` when a required dependency is down) |
| GET | `/health/metrics` | public | Prometheus exposition |
| GET | `/analytics/overview` | merchant | Volume, counts, fee totals |
| GET | `/settlements` | merchant/operator | Settlement history (merchant scope applied) |
| POST | `/settlements/batches` | operator | Create a 1–20 entry settlement window |
| GET | `/settlements/:id` | operator | Batch, entries and linked contract id |
| POST | `/settlements/:id/link` | operator | Record the on-chain window id |
| POST | `/settlements/:id/intents` | operator | Open/add-entry/close XDR intents |
| POST | `/settlements/:id/execute-intent` | operator | Execute intent when `CLOSED` |
| POST | `/settlements/:id/cancel-intent` | admin | Cancel a non-executed window |
| POST | `/admin/settlements/run` | operator (`execute:true` requires admin) | Run the automatic prepare/execute worker |
| GET | `/admin/settlements/automation` | operator | Recent automatic batches, attempts, errors and next retry |
| GET | `/admin/settlements/reconciliation` | operator/merchant scope | Payable/allocated totals and window invariant report |
| POST | `/admin/settlements/:id/retry` | admin | Clear a failed batch's backoff |
| GET | `/treasury/overview` | admin | Treasury balances and fees |
| POST | `/treasury/withdraw-intent` | admin | Unsigned withdraw XDR |
| GET/POST/DELETE | `/api-keys`, `/api-keys/:id` | merchant | Manage scoped keys |
| GET | `/notifications` | auth | Notifications |
| POST | `/notifications/:id/read` | auth | Mark read |
| POST | `/admin/pause` | admin | Build pause transaction |
| POST | `/admin/unpause` | admin | Build unpause transaction |
| GET | `/admin/audit-logs` | admin | Audit trail |
| GET | `/admin/indexer/status` | operator | Checkpoints and unresolved failures |
| GET | `/admin/indexer/failures` | operator | Dead-letter rows |
| POST | `/admin/indexer/failures/:id/resolve` | operator | Mark a reviewed failure resolved (audited) |
| POST | `/admin/indexer/replay` | admin | Reset a checkpoint and replay bounded pages (audited) |
| GET | `/admin/indexer/consistency` | operator | Staleness, failures and projection invariants |
| GET | `/admin/merchants` | admin | All merchants |
| POST | `/transactions/submit` | public | Submit a signed XDR (signed by the caller) |

`/health` reports `database`, `soroban` (`up`/`down`/`not_configured`), `redis`
(`up`/`down`/`not_configured`), `indexer` and a `contracts` map. The indexer
block contains `status` (`up`/`stale`/`not_started`), `lagSeconds`,
`checkpoints` and `unresolvedFailures`; `stale` means no checkpoint advanced for
30 minutes. Indexer lag is visibility only and never gates readiness, because
the API can serve reads while the projection catches up. Readiness fails on
Postgres, Soroban RPC or Redis being down.

Settlement batch lifecycle, intent ordering, funding and reconciliation are
documented in [SETTLEMENT.md](SETTLEMENT.md).

### Webhooks
| Method | Path | Description |
| --- | --- | --- |
| POST | `/webhooks` | Register endpoint + event filters |
| GET | `/webhooks` | List |
| DELETE | `/webhooks/:id` | Delete |
| GET | `/webhooks/:id/deliveries` | Delivery attempts |
| POST | `/webhooks/deliveries/:deliveryId/retry` | Manual retry |

Deliveries include `x-wpay-signature: sha256=<hex>` and
`x-wpay-timestamp: <unix>`. The HMAC-SHA256 is computed over
`"<timestamp>.<raw body>"`. Reject timestamps outside a five-minute window and
compare in constant time.

## Pagination

List endpoints accept `cursor` and `limit` (1–100) and return
`{ "items": [...], "nextCursor": "..." | null }`. Cursors are opaque,
signed/base64-encoded `(createdAt, id)` tuples.

## Idempotency

`POST /payments` requires `Idempotency-Key`. Replaying the same key with the same
body returns the original record; replaying it with a different body returns
`409 IDEMPOTENCY_CONFLICT`.
