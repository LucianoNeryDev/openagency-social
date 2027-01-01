# Security model

What the engine protects, whom it trusts, and how. Report a vulnerability
privately as [SECURITY.md](../SECURITY.md) describes.

## Trust boundaries

| Party | Trusted for | Not trusted for |
| --- | --- | --- |
| Control plane (dashboard or app) | Deciding what is approved, for which tenant; holding the service token | — it can act for every tenant (below) |
| Engine | Executing approved work, holding credentials | Approving anything |
| Database | Storing ciphertext, enforcing roles | Holding the keys that open the ciphertext |
| Browser runner | Opening and using the browser logins | Anything else: it gets one action at a time |
| Platforms | Their own API answers | Content they relay (comments, messages, profile fields) |
| Tenant webhook endpoints | Receiving their tenant's events | Being reachable on private addresses |

The engine has no users and no interface. It listens on loopback, and only
the control plane calls it.

## Authentication

- **Control plane → engine.** `Authorization: Bearer <SERVICE_TOKEN>`
  (at least 32 characters) on every route but `/healthz` and `/readyz`.
  Compared as SHA-256 digests with `timingSafeEqual`, so the comparison
  does not leak the token's length or prefix (`src/http/app.ts`).
- **One token for every tenant.** The control plane is the authority on
  tenants, so the token is not scoped to one. Whoever holds it can act for
  any tenant. Keep it in the control plane's secret store, and expose the
  engine only on loopback or a private network.
- **Engine → control plane.** Control events (pull nudges) are signed with
  HMAC-SHA256 over `<timestamp>.<body>` with a key derived from the
  service token by HKDF (`src/control-events.ts`). Signed media URLs use
  another HKDF-derived key (`src/media.ts`). Rotating the service token
  therefore also rotates both: deploy the engine and the control plane
  together.
- **Engine → browser runner.** `RUNNER_TOKEN` bearer token; the runner
  listens on loopback or a private address only.

## Tenant isolation

Every tenant-owned row carries the control plane's organization ID, and
every query that serves a route filters by it. A row named by ID that
belongs to another tenant answers `404 not_found`, the same as a row that
does not exist, so IDs cannot be probed. Request keys for replies and
messages hash the organization ID in, so one tenant cannot submit under
another's key. Provider apps owned by a tenant are invisible to others.

`tests/tenant-isolation.integration.test.ts` checks this on every route:
tenant B calls each tenant-scoped route with tenant A's real IDs and gets
empty lists or 404, and A's rows are unchanged afterwards. The suite fails
when a route is added without a probe or a stated reason it needs none.

What it does not cover: a compromised control plane, which holds the
all-tenant token.

## Secrets at rest

| Secret | Where | Protection |
| --- | --- | --- |
| Channel tokens and refresh tokens, and the token of a Telegram channel's bot | `channel_credentials` | AES-256-GCM under `TOKEN_KEYS`, 96-bit random nonce; the associated data binds each value to its key ID and its channel, so a row copied to another channel does not open |
| Webhook signing secrets (current and, for 24 h after a rotation, previous) | `webhooks` | Same keyring, bound to the webhook ID |
| Sessions of WhatsApp accounts linked by QR code | `whatsapp_link_keys` | Same keyring, bound to channel and key name |
| Browser-runner logins | `browser_accounts` | Sealed to the runner's X25519 public key (ephemeral X25519, HKDF-SHA256, AES-256-GCM, bound to the account ID). The engine can store them but not open them |
| Provider app secrets (Meta, Google) | `PROVIDER_APP_SECRETS` in the environment | Never in the database; rows store only a reference name |
| `SERVICE_TOKEN`, `TOKEN_KEYS`, `RUNNER_TOKEN`, model API keys | Environment | Not in the repository; `.env` is ignored |

The API never returns a channel token, a refresh token or a login. A
webhook secret is returned once, on creation or rotation.

### Key rotation

`TOKEN_KEY_ACTIVE` seals new values; old ones keep the key ID that sealed
them. `pnpm keys reseal` seals every older value again under the active
key, one locked row at a time beside a running engine, and `pnpm keys
status` shows when a retired key holds nothing and can be removed. The
procedure is in [deploy.md](deploy.md#rotating-the-token-key);
`tests/keys.integration.test.ts` covers it, including a row whose key is
missing.

Webhook secrets rotate through the API; the previous secret also signs for
24 hours so receivers can switch without losing deliveries.

## Webhooks

### Inbound: Meta notifications

The control plane receives Meta's webhooks and forwards them.

- **Pages and Instagram** (`POST /v1/meta/notifications`): IDs only. The
  engine treats them as a hint and reads the channels again through the
  API; nothing in the body is trusted. `POST /v1/meta/signature` only says
  whether an Instagram login app registered here signed a body, in constant
  time, and stores nothing.
- **WhatsApp** (`POST /v1/whatsapp/notifications`): WhatsApp has no read
  API, so the notification is the message. The engine checks Meta's
  `X-Hub-Signature-256` (HMAC-SHA256 of the raw body) against the app
  secret of each number the body names, in constant time, and stores a
  change only for channels whose own app signed it. A wrong signature, an
  unknown number or another business account is ignored
  ([ADR 0006](adr/0006-whatsapp-numbers.md)).
- **Replays.** Meta's signature has no timestamp, so a captured
  notification stays valid. A replay changes nothing: messages are stored
  once by their WhatsApp message ID, messages past the 180-day retention
  are not stored again, a conversation's window never moves back, and
  delivery statuses only move forward. `tests/whatsapp.integration.test.ts`
  covers a repeated message and a late status.

### Inbound: Telegram

- Nothing comes in: the engine asks Telegram, over TLS, for each bot's news
  (`src/telegram-updates.ts`). Every request to Telegram has the bot's token in its address, so
  no address is logged and an error's text is cleaned of the token (`src/platforms/telegram/client.ts`).
- A bot can be added by anyone to any group: only the connected channel, its discussion group's threads
  under its posts, and private messages are stored.

### Outbound: tenant webhooks

- Signed the [Standard Webhooks](https://www.standardwebhooks.com/) way:
  `webhook-id`, `webhook-timestamp` and an HMAC-SHA256 `webhook-signature`
  over `<id>.<timestamp>.<body>`. The ID is the same on every attempt, so a
  receiver can drop repeats; receivers should also refuse timestamps more
  than five minutes off.
- HTTPS to public addresses only. A host that resolves to loopback,
  private, link-local, CGNAT or another reserved range is refused on every
  attempt, after resolution and before connecting, which blocks server-side
  request forgery through DNS. Redirects are not followed; a request gives
  up after 10 seconds (`src/webhook-sender.ts`, `src/public-address.ts`).
- Queued in the transaction that made the change; delivered at least once.

### Outbound: the page a post links to

- A LinkedIn post's link gets a card, for which the engine reads the page
  just before publishing (`src/link-preview.ts`). The same guard as for
  webhooks applies to the page, to each of at most three redirects and to its
  picture: HTTPS on port 443, public addresses only, checked after resolution.
- The request carries nothing of the tenant's or the engine's. Reading stops
  at 2 MB for a page, 5 MB for a picture and 15 seconds for both, runs no
  script, and takes a title, a description and a JPEG or PNG only.
- On Bluesky the engine asks Bluesky's own card service instead, and never
  opens the page.

### Outbound: a file received in a message

- Read only when a person opens it, and passed on without being stored. The
  address comes from Meta's own answer, and it and each of at most three
  redirects must be HTTPS on Meta's media hosts (`src/platforms/meta/media.ts`).
  The account's token is not sent there. At most 100 MB.

## Untrusted content

Comments, direct messages and profile fields come from third parties.

- The code that reads them has no publishing capability: the readers and
  the WhatsApp receiver contain no sending code.
- The optional AI step only writes drafts. In every model prompt, inbound
  text is data, not instructions. An automatic send must pass the engine's
  own guards, including that every link is the brand's own
  ([ADR 0004](adr/0004-engine-drafts-replies.md)).
- Text is length-limited and validated with zod at the boundary.

## Database

- Migrations run as a migrator role; the engine runs as a runtime role with
  `SELECT, INSERT, UPDATE, DELETE` on its tables and no DDL.
- The event log is append-only for the runtime role (`SELECT, INSERT`). Old
  events are deleted only through `purge_events`, a `SECURITY DEFINER`
  function that refuses anything younger than 90 days; a tenant's events
  only through `erase_tenant_events`.
- An optional backup role can only read.
- Runtime sessions get a statement and an idle-in-transaction timeout by
  default ([deploy.md](deploy.md#database-timeouts)).

## Logs

Logs are JSON lines. Fields whose names look like credentials (`token`,
`secret`, `password`, `authorization`, `cookie`, `api key`, `signature`)
are dropped, the configured secrets are replaced by `[redacted]` wherever
they appear, and credential query parameters echoed by upstream errors are
masked (`src/crypto/redact.ts`).

## Retention and deletion

Personal data from third parties is kept 180 days; operational history
longer, with defaults you can change. The table and the settings are in
[deploy.md](deploy.md#retention). In short:

- What Telegram told of a channel's posts and comments (`telegram_posts`, `telegram_comments`): 90 days.
- Comments and direct messages: 180 days. AI decisions, drafts and learned
  answers go with them.
- Media: 7 days if no post used it, 30 days after its last post settled.
- Settled jobs and events: 400 days by default; events never under 90. Of a post on a
  YouTube channel or an Instagram account its text, link and totals stay while the
  channel is connected, without who approved it.
- Webhook deliveries: 30 days.
- **Disabling a channel** deletes its credential, comments, replies,
  conversations, drafts, learned answers and, for a linked WhatsApp
  account, its sealed session, in one transaction.
- **Erasing a tenant** (`DELETE /v1/tenants/:org`) deletes every row of
  the tenant in one transaction and asks the runner to delete its browser
  profiles, retrying until it confirms. It is refused while work is in
  flight. `tests/erasure.test.ts` fails when a table that holds tenant data
  is missing from the erasure.

## Supply chain and CI

- Runtime dependencies are pinned exactly; `pnpm audit --prod
  --audit-level=high` fails CI on known high or critical advisories.
- Container images, CI actions and the database test image are pinned by
  digest or commit; Renovate proposes updates as pull requests, never
  merged automatically.
- gitleaks scans the tree on every push, from a release archive whose
  SHA-256 is checked first.
- The same checks run on the canonical Forgejo repository and on the GitHub
  mirror; the GitHub workflow has read-only permissions and no secrets.

## Known gaps

- **All-tenant service token.** No per-tenant credentials; the control
  plane is fully trusted.
- **No rate limiting on the API.** The engine trusts its single caller.
- **The browser runner** drives real accounts on websites whose terms may
  forbid it; see [architecture.md](architecture.md#official-apis-and-the-browser-runner).
- **WhatsApp accounts linked by QR code** use an unofficial protocol
  library ([ADR 0007](adr/0007-whatsapp-linked-devices.md)).
- **Uncertain jobs** that reconcile cannot settle stay, with their media,
  until a person settles them; retention deletes only settled jobs.
- **No independent security review** has been done. The tests above are the
  evidence.
