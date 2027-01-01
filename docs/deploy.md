# Running it

For a local one-command try-out, the README's Compose quickstart
(`docker-compose.yml` at the repository root) starts the engine and a
PostgreSQL 17 database with throwaway demo values. This page is the long form.

The engine is one Node process (HTTP API and worker) with its own PostgreSQL
17 database. The browser runner is a second, optional container for
platforms driven through a website.

## Database

Create the database and its roles yourself, then name the roles to the
migrations with three database settings. The migrations grant every table to
the roles these settings name, and name no database or role themselves, so any
names work. The suite's own installs use these:

| Database | Migrator role | Runtime role | Backup role |
| --- | --- | --- | --- |
| `openagency_social` (local) | `social_migrator` | `social_runtime` | — |
| `openagency_social_<env>` | `social_migrator_<env>` | `social_runtime_<env>` | `social_backup_<env>` |

As a superuser, once per database and before the first migration:

```sql
CREATE ROLE social_migrator LOGIN PASSWORD '…';
CREATE ROLE social_runtime LOGIN PASSWORD '…' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE DATABASE openagency_social OWNER social_migrator;
REVOKE ALL ON DATABASE openagency_social FROM PUBLIC;
GRANT CONNECT ON DATABASE openagency_social TO social_migrator, social_runtime;
ALTER DATABASE openagency_social SET openagency.migrator_role = 'social_migrator';
ALTER DATABASE openagency_social SET openagency.runtime_role = 'social_runtime';
-- Optional: a read-only role for backups, created like the runtime role.
ALTER DATABASE openagency_social SET openagency.backup_role = 'social_backup';
```

| Setting | Meaning |
| --- | --- |
| `openagency.migrator_role` | The role `pnpm db:migrate` connects as; the migrations refuse to run as any other |
| `openagency.runtime_role` | The role `DATABASE_URL` connects as: read and write on every table, append-only on `events` |
| `openagency.backup_role` | Optional: read-only on every table and sequence |

A migration fails with the setting's name when a required setting is unset,
when a role it names does not exist, or when the runtime role is the migrator,
a superuser or otherwise elevated. Settings reach new sessions only, so set
them before migrating. The migrator role owns the database and is used only by
`pnpm db:migrate` (`node dist/cli/migrate.js` in the container) with
`DATABASE_MIGRATION_URL`.

## Engine

```sh
docker build --build-arg VCS_REF=$(git rev-parse HEAD) -t openagency-social .
```

Configuration comes from the environment; [.env.example](../.env.example)
lists every variable. The engine binds to loopback only, so run your control
plane's API on the same host (or in the same network namespace) and call it at
`http://127.0.0.1:<port>`. `/healthz` and `/readyz` report liveness and
database readiness; `/readyz` also reports whether publishing keeps up
(`publishing`, [api.md](api.md#jobs)).

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Runtime role |
| `SERVICE_TOKEN` | At least 32 characters, shared with the control plane |
| `TOKEN_KEYS`, `TOKEN_KEY_ACTIVE` | Encryption keyring for channel tokens, webhook secrets and linked-device sessions ([Rotating the token key](#rotating-the-token-key)) |
| `PROVIDER_APP_SECRETS` | `{"<secret reference>": "<app secret>"}` |
| `META_REDIRECT_URI` | The control plane's Meta OAuth callback |
| `GOOGLE_REDIRECT_URI`, `GOOGLE_BUSINESS_REDIRECT_URI`, `INSTAGRAM_REDIRECT_URI`, `THREADS_REDIRECT_URI`, `LINKEDIN_REDIRECT_URI`, `TIKTOK_REDIRECT_URI` | Optional OAuth callbacks; without them those channels can only be imported |
| `PUBLIC_MEDIA_URL` | The control plane's signed media route ([docs/api.md](api.md)); Instagram, Threads and the runner fetch media from it |
| `LINKEDIN_API_VERSION` | Optional: the `Linkedin-Version` (YYYYMM) to ask for instead of the engine's own (`202611`), which LinkedIn turns off a year or more after it came out |
| `RUNNER_URL`, `RUNNER_TOKEN` | Optional browser runner |
| `ANTHROPIC_API_KEY`, `LIQUID_API_KEY` | Optional AI answers: drafting (Anthropic) and the decision (Liquid AI); redacted from logs |
| `CONTROL_PLANE_EVENTS_URL` | Optional: the control plane's events route, `https:` or `http:` on loopback ([docs/api.md](api.md)) |
| `WORKER_CONCURRENCY`, `WORKER_VIDEO_SLOTS`, `WORKER_BROWSER_SLOTS` | Optional, defaults 2, 1, 1: jobs at once for standard posts, video posts and browser jobs. Each lane has its own slots, so a few reels or a browser session cannot hold other posts past the one-hour lateness limit |
| `BROWSER_DAILY_READS` | Optional, default 30, 0 to 200: reads of comments, messages and account pages per browser account per day. 0 turns reading off; approved answers still go out |
| `OUTSIDE_POSTS` | Optional, `true` or `false` (default): also read the comments of posts made outside the engine ([posts made elsewhere](api.md#posts-made-elsewhere)), and import the [older posts](api.md#older-posts) of YouTube channels and Instagram accounts with their totals. Turn it on once the control plane shows them. |
| `X_METRICS_TOKEN_FILE` | Optional, default unset: path to a mode-600 JSON file holding X OAuth 2.0 PKCE user tokens per own account (`{"clientId": "…", "accounts": {"handle": {"userId": "…", "accessToken": "…", "refreshToken": "…", "expiresAt": "…"}}}`). Set, the daily X owned read writes one day row per own post (impressions, likes, replies, reposts, quotes, bookmarks, URL clicks) and the account's numbers; unset, the pass skips with one log line |
| `SHUTDOWN_GRACE_MS` | Optional, default 25000: how long a stopping engine lets publishes finish (below) |
| `DATABASE_POOL_MAX` | Optional, default 10: runtime connections in the pool (below) |
| `DATABASE_STATEMENT_TIMEOUT_MS`, `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | Optional: limits the pool sends over the database's for the runtime role (30 s and 60 s, [below](#database-timeouts)); 0 turns one off |
| `MEDIA_RETENTION_DAYS`, `MEDIA_UNUSED_RETENTION_HOURS`, `JOBS_RETENTION_DAYS`, `EVENTS_RETENTION_DAYS` | Optional, defaults 30, 168, 400, 400: how long media, settled jobs and events are kept ([Retention](#retention)) |
| `MEDIA_QUOTA_BYTES` | Optional, default 21474836480 (20 GiB): media one tenant may store; 0 for no quota |
| `ENGINE_LOCK_WAIT_MS` | Optional, default 120000: how long a starting engine waits for another one on the same database to stop (below) |

### Rotating the token key

Channel tokens, webhook secrets and the sessions of WhatsApp accounts linked
by QR code are sealed with AES-256-GCM under a key of `TOKEN_KEYS` (a JSON
object of key ID to base64 of 32 random bytes); each value records the ID of
the key that sealed it and is bound to its own row. New values are sealed
with `TOKEN_KEY_ACTIVE`.

1. Add a new key to `TOKEN_KEYS`, make it `TOKEN_KEY_ACTIVE`, and deploy.
   Old values still open with their old key; new ones use the new key.
2. Run `pnpm keys reseal` (in the image: `node dist/cli/keys.js reseal`)
   with the engine's environment. It seals every value under another key
   again with the active key, one row a transaction, so it can run beside a
   running engine. It prints the counts per key afterwards and exits 1 when
   a value could not be opened (its key is missing from `TOKEN_KEYS`, or the
   value is damaged); those rows are left as they were.
3. When `pnpm keys status` shows no value under the old key, remove it from
   `TOKEN_KEYS` and deploy.

A value whose key is gone cannot be recovered: a channel connects again, a
webhook gets a new secret, a linked account scans a new QR code.

### Database connections

The engine keeps a pool of `DATABASE_POOL_MAX` connections, plus one
connection that holds the engine lock. Count the pool against the server's
`max_connections` with every other service on it.

A connection that fails while idle (the server restarted, a network drop),
or while a transaction holds it, is logged and replaced; the engine keeps
running. An exception nothing caught is logged and the engine shuts down as
on `SIGTERM`, letting publishes in flight finish, then exits with status 1
for the orchestrator to restart it.

### Database timeouts

Each role has session limits, so a stuck request or worker gives way
instead of holding row locks and the queue. Migration `0032` sets them, as
the migrator: only a superuser may set another role's defaults, so the
runtime and backup roles get the database's defaults (the migrator owns the
database) and the migrator overrides them for itself in this database.

| Role | `statement_timeout` | `lock_timeout` | `idle_in_transaction_session_timeout` |
| --- | --- | --- | --- |
| Runtime (and any role without its own, a superuser's session included) | 30 s | 5 s | 60 s |
| Backup | the same; `pg_dump` turns all of them off for its own session | | |
| Migrator | none: data migrations run as long as they need | 5 s | 5 minutes |

`idle_session_timeout` stays off: the engine lock is an idle session for as
long as the engine runs, and the pool closes idle connections after 30 s.

The runtime defaults sit well above what the engine needs: its transactions
make no provider, AI or webhook call while open (a token renewal reads the
grant, asks the provider with no connection held, then writes the new one
in a short transaction of its own), and the largest production
table had under 10,000 rows on 2026-12-10. The engine raises them with
`SET LOCAL`, for the rest of one transaction, where its work needs more:

| Work | Raised to | Why |
| --- | --- | --- |
| Erasing a tenant, disabling a channel | statement 5 minutes, lock wait 30 s | Every row of the tenant or channel goes in one transaction, unbatched, possibly behind a renewal |
| The hourly retention pass | statement 5 minutes | Its unbatched deletes run in one transaction; a backlog or a shortened period makes them large. Media, jobs and events go in their own batches after it |
| Storing an upload | idle in transaction 16 minutes | The transaction waits for the client between 16 MB chunks, up to the upload's 15-minute request timeout |

A request that hits a limit (SQLSTATE `57014`, `55P03` or `25P03`) rolls
back and answers `503 database_busy` with `Retry-After: 5`; the log line
says which limit (`code`) and the `sqlState`. A worker pass that hits one
logs it and runs again on its next turn. The migrator's short lock wait
makes a migration queued behind traffic fail instead of holding the traffic
behind it: drizzle applies a run's migrations in one transaction, so nothing
of the run stays, and the deploy is tried again.

### Retention

The worker deletes expired data once an hour: media, jobs and events in
small batches, the rest in one transaction allowed 5 minutes a statement
([Database timeouts](#database-timeouts)). What it keeps, and for how long:

| Data | Kept | Setting |
| --- | --- | --- |
| Media no job or photo message names (`media`, `media_chunks`) | 7 days after the upload | `MEDIA_UNUSED_RETENTION_HOURS` (168) |
| Media whose jobs and photo messages are all settled | 30 days after the latest `publishAt` or `sendAt` | `MEDIA_RETENTION_DAYS` (30) |
| Media of a queued, running or uncertain job | while the job is open | — |
| Media the control plane still needs (`media.kept_until`, [api.md](api.md#media)) | until the time it said, at most 31 days after it last asked | — |
| Published, failed and cancelled jobs, with their attempts and post metrics | 400 days after `publishAt` | `JOBS_RETENTION_DAYS` (400, at least 30) |
| Of a post on a connected YouTube channel or Instagram account: its text (500 characters), link, date and last totals ([older posts](api.md#older-posts)) | while the channel is connected and the post is there; on YouTube, 30 days after they were last confirmed | — |
| Engine events (`events`) | 400 days | `EVENTS_RETENTION_DAYS` (400, at least 90) |
| Post metric samples | 120 days | — |
| Post metric days (YouTube Analytics) | 400 days | — |
| Channel metric samples | 400 days | — |
| Comments and the brand's replies | 180 days after the post's `publishAt` | — |
| What Telegram told of a channel's posts and their comments (`telegram_posts`, `telegram_comments`) | 90 days after it came out, and until the channel is disconnected | — |
| Direct messages and conversations | 180 days after the message (the conversation's last one) | — |
| Posts of others that mention an account | 180 days after they came out | — |
| Reviews on Google | 180 days after they came out, and 29 days after they were last read | — |
| AI decisions and drafts, learned answers | 180 days after the item they answer | — |
| Cancelled request keys | 30 days | — |

Media go one file a transaction, at most 50 a pass; settled jobs (on the
partial index `jobs_settled_publish`, migration `0033`) and events (in
`id` order, which is creation order) in statements of at most 1,000 rows,
20 a pass, oldest first; the next pass goes on. The other deletes are one
statement each, in one transaction; every table they touch held under
10,000 rows in production on 2026-12-10.

`/readyz` carries the pass's heartbeat: `retention` is `ok`, `failing`
(the last pass failed; it logs `retention pass failed`), `stale` (no pass
completed for three hours while the worker runs) or `off` (no worker in
this process), with `retentionLastSucceededAt`. It changes neither
`publishing` nor readiness: a monitor that wants it checks for
`"retention":"ok"`.

Everything of a disabled channel (its credential, comments, replies,
conversations, drafts, learned answers, and a linked WhatsApp's sealed
session) goes when it is disabled; the hourly pass also deletes any session
a disabled channel still holds. Everything of a tenant goes when the control plane
erases it (`DELETE /v1/tenants/:org`, [docs/api.md](api.md#erasing-a-tenant)),
its events through the `erase_tenant_events` database function (migration
`0028`). The event log is append-only for
the runtime role: it deletes old events only through the `purge_events`
database function (migration `0027`), which refuses to delete events younger
than 90 days whatever it is asked.

Media are the bulk of the database and of its backups. A tenant may store
`MEDIA_QUOTA_BYTES` (default 20 GiB, 0 for no quota) at a time; an upload
over it is refused with `413 storage_quota_exceeded`.

### One engine per database

The per-minute read budget and other quotas are counted in memory, so only
one engine may run per database. YouTube's daily read units are counted in
the database (`youtube_app_quota_days`, [api.md](api.md#youtubes-daily-read-share))
and survive a restart. At start the engine takes a
PostgreSQL session advisory lock (`pg_try_advisory_lock`) on a connection of
its own and holds it while it runs. When another engine holds it, the new one
logs `another engine holds this database`, tries again every 2 s for
`ENGINE_LOCK_WAIT_MS` (a deploy's old allocation may still be finishing its
grace), and exits with status 1 if it never gets it. If the lock's connection
fails while running, the engine stops as above, since a second engine could
then start; the orchestrator restarts it and it takes the lock again. CLI
commands (`pnpm channel`, `pnpm provider-app`, `pnpm vault`, migrations) do not
take the lock.

### Stopping and deploying

On `SIGTERM` the engine stops claiming jobs and gives publishes in flight
`SHUTDOWN_GRACE_MS` (default 25 s) to finish. Half way, every attempt that has
not yet sent its visible request (see `sentAt` in [api.md](api.md#jobs)) is
closed and its job queued again; the next engine starts it at once. Attempts
that did send get the rest of the grace. One still open when the grace ends is
left to the next engine's sweeper, which makes it `uncertain` after ten
minutes, and reconcile or a person settles it.

Give the orchestrator a stop timeout longer than the grace, or it kills the
process mid-request. Nomad's default `kill_timeout` is 5 s and a client caps
it at `max_kill_timeout` (30 s by default): with the defaults, set
`kill_timeout = "30s"` and keep `SHUTDOWN_GRACE_MS` at 25 s. With a client
whose `max_kill_timeout` allows it, `SHUTDOWN_GRACE_MS=300000` and
`kill_timeout = "330s"` let a slow upload's last chunk finish. Meta's
photo uploads and Instagram's containers may take up to 3 minutes, and the
feed post and `media_publish` up to 2: with the default grace an engine
stopped during one of the last two leaves the job `uncertain`, so
`SHUTDOWN_GRACE_MS=150000` with `kill_timeout = "180s"` is worth it where the
client allows. Only one
engine may run per database ([above](#one-engine-per-database)), so stop the
old one before starting the new (one allocation, no canaries); a new engine
started early waits for the old one's lock.

## Provider apps

Each channel is authorized through a provider app registered once per
database. The secret itself stays in `PROVIDER_APP_SECRETS`; the database
holds only its reference:

```sh
pnpm provider-app --id meta-agency --platform meta --external-app-id <app id> --secret-ref meta-agency
```

`--mode live` records an app that is live on the platform (the default is
`development`). An app is shared by the agency or owned by one tenant
(`--owner tenant --owner-organization <id>`), as [ADR 0002](adr/0002-per-tenant-provider-apps.md)
describes. In the container the same commands are
`node dist/cli/provider-app.js` and `node dist/cli/channel.js`.

## WhatsApp

WhatsApp numbers connect through a provider app of platform `whatsapp`. It
may be the same Meta app as the `meta` one, registered again with its own
Login for Business configuration, and the same secret reference:

```sh
pnpm provider-app --id meta-agency-whatsapp --platform whatsapp --external-app-id <app id> \
  --secret-ref meta-agency --config-id <WhatsApp configuration id>
```

On Meta's side: add the WhatsApp product to the app; create a Login for
Business configuration with the `whatsapp_business_management` and
`whatsapp_business_messaging` permissions whose token type is **user access
token** (a configuration issuing a system-user token offers no WhatsApp
account to pick, and the connect fails with `no_whatsapp_account`; the user
token lasts about 60 days, then the number is connected again); subscribe the app's webhook (the dashboard's
Meta receiver, the same callback URL and verify token as Messenger) to the
`whatsapp_business_account` object's `messages` field; and get Advanced
Access to both permissions (Business Verification and App Review) before
numbers of other businesses connect. The engine needs nothing new: the
callback is `META_REDIRECT_URI`, and the receiver checks the signature with
the app secret the dashboard holds, which must be this app's.

An operator can also connect one number with a system user's token, which
does not expire (`POST /v1/tenants/:org/whatsapp/numbers`, see
[api.md](api.md#whatsapp)). A connect fails with `no_whatsapp_account`,
`no_whatsapp_number` or `whatsapp_subscription_failed` (with Meta's code in
`detail`) rather than leave a number that would receive nothing.

## Comment replies

Replies need a permission on each provider's side, and channels must connect
again to grant it. Every connect asks for the reply permissions:
`youtube.force-ssl` on Google, and `pages_manage_engagement` on Meta without a
Login for Business configuration. A provider that has not granted them yet
refuses the connect, or shows a warning. Update each provider first, or pin
the provider app's scopes and unpin them once the provider allows the
permission:

```sh
node dist/cli/provider-app.js scopes --id youtube-agency                    # what it asks for now
node dist/cli/provider-app.js scopes --id youtube-agency --without-replies  # pin the defaults without the reply-only scopes
node dist/cli/provider-app.js scopes --id youtube-agency --default          # unpin, once the consent screen has it
```

`--set a,b` pins an explicit list (Google scopes by their last part, such as
`youtube.upload`). What each provider needs:

- Meta app, Login for Business configuration: `pages_manage_engagement`
  (Facebook replies) and `instagram_manage_comments` (Instagram replies and
  comment reads), and `ads_read` when an Instagram account's Page role comes
  from Business Manager.
- Google project (YouTube): `youtube.force-ssl`, `yt-analytics.readonly`
  beside `youtube.upload` and `youtube.readonly` on the OAuth consent screen.
  They are sensitive scopes, so an app in production shows the
  unverified-app warning until Google verifies it; also enable the YouTube
  Analytics API in the project. A provider app that pinned its scopes before
  `yt-analytics.readonly` was a default (`--set ...` or `--without-replies`)
  must be unpinned or pinned again with it, and the channel connected again.
- Instagram login: `instagram_business_manage_comments` (comments) and
  `instagram_business_manage_messages` (direct messages), which must be added to
  the app. The account's own "Allow access to messages" setting must be on too.
- Threads: a Meta app with the *Access the Threads API* use case. Register it
  with `--platform threads`, the **Threads app ID** and the **Threads app
  secret** (App settings > Basic, not the Meta app's own pair), and
  `THREADS_REDIRECT_URI` among its redirect URIs. All seven permissions
  (`threads_basic`, `threads_content_publish`, `threads_read_replies`,
  `threads_manage_replies`, `threads_manage_insights`, `threads_delete`,
  `threads_manage_mentions`) must be added to the use case: they are asked for
  at once, because adding one later takes a new login. Without App
  Review it works for the profiles added under App roles as *Threads Testers*,
  who accept in Threads' settings under Website permissions.
- LinkedIn: an app from LinkedIn's Developer Portal with the products *Share on
  LinkedIn* and *Sign In with LinkedIn using OpenID Connect*, both given to any
  app. Register it with `--platform linkedin`, its client ID and secret, and
  `LINKEDIN_REDIRECT_URI` among its redirect URLs. It asks for `openid`,
  `profile` and `w_member_social`. The login lasts 60 days and cannot be
  renewed by the engine: the channel shows when it ends
  ([access](api.md)), and the member signs in again.
- Google Business Profile: an OAuth client of a Google Cloud project that Google
  has let into the API
  ([platform-access.md](platform-access.md#google-business-profile)). Register it
  with `--platform google_business`, its client ID and secret, and
  `GOOGLE_BUSINESS_REDIRECT_URI` among its redirect URIs.
- TikTok: a developer app from TikTok for Developers with the **Login Kit**
  product and the scopes `user.info.basic`, `user.info.stats` and `video.list`.
  Register it with `--platform tiktok`, its client key and secret, and
  `TIKTOK_REDIRECT_URI` among its redirect URIs. TikTok says apps must not be
  for private or personal use, so an analytics app for a few brands may stay
  in **Sandbox** (up to 10 target users, the brand accounts connecting); going
  live needs TikTok's App Review. The connected channel (`tiktok_display`)
  reads numbers only: posting stays with the browser channel (`tiktok_account`).
  Its videos and per-video numbers are read only with `OUTSIDE_POSTS=true`
  (off by default), since the Display channel publishes nothing itself.

## Importing channels

`channel import` stores a grant obtained outside the engine, such as another
publisher's OAuth tokens for the same provider app, as a connected channel:

```sh
node dist/cli/channel.js import --org <organization> --provider-app <id> \
  --kind youtube_channel --external-id <channel id> --name <name> < credential.json
node dist/cli/channel.js list --org <organization>
```

`credential.json` is `{"accessToken", "refreshToken"?, "expiresAt"?}` on
stdin; it is encrypted with the active token key and never printed. The
provider app must be able to hold that kind of channel and serve that tenant.

## Browser runner

```sh
docker build -f deploy/runner/Dockerfile --build-arg VCS_REF=$(git rev-parse HEAD) -t openagency-social-runner .
pnpm vault keygen --out runner-key.json   # new key pair, written mode 600
```

The runner runs headed Chromium on a virtual display, with VNC and noVNC on
loopback for a person to take over at login checkpoints (CAPTCHA, device
checks).

| Variable | Value |
| --- | --- |
| `RUNNER_HOST`, `RUNNER_PORT` | Listen address, default `127.0.0.1:3430`; expose it only to the engine's host |
| `RUNNER_TOKEN` | At least 32 characters; the engine's `RUNNER_TOKEN` |
| `RUNNER_PRIVATE_KEY` | From `vault keygen`; opens the sealed logins |
| `RUNNER_VNC_PASSWORD` | Required; VNC on loopback `RUNNER_VNC_PORT` (5930), noVNC on `RUNNER_NOVNC_PORT` (the image's default is 6080; a deployment may set another, the reference job sets 6081) |
| `RUNNER_DATA_DIR` | Persistent volume for browser profiles and `actions.json`; default `/var/lib/openagency-social-runner` |
| `RUNNER_NTFY_URL` | Optional ntfy topic told when an account needs a person |
| `RUNNER_TAKEOVER_URL` | Optional address of the noVNC screen as a person reaches it, shown by the control plane; the runner serves nothing there |
| `RUNNER_DISPLAY` | X display, default `:47`; with host networking it must not collide with a host display |

One runner at a time works on `RUNNER_DATA_DIR`: the start waits up to a
minute for the lock on `.runner.lock`, then ends with a line in the log. The
runner removes the `Singleton*` locks a killed Chromium left in the profiles:
at start, and again before each launch while no browser is open. Chromium
clears a dead process's lock itself unless the host was renamed meanwhile; in
the image it cannot ask about a lock it is unsure of (no dialog tool), so it
exits 21 and the launch fails with `script_error`. Profile work (launch,
close, remove) runs one operation at a time, closing the open browser before
the next launch, so a watchdog closing a browser under a running script never
meets the next one.

Reach noVNC through an SSH forward to the port the runner was given in
`RUNNER_NOVNC_PORT` (with 6081: `ssh -L 6081:127.0.0.1:6081 <host>`, then
`http://127.0.0.1:6081/vnc.html`). Release the runner before the engine when
the action request changes: the runner rejects fields it does not know.

Post formats changed the action request: the engine sends an X or Threads
`thread` and a TikTok `photo` post as the action's own `format` field, never
inside `settings`. Release the runner first. A runner older than formats
refuses such an action (the job fails as `runner_rejected`, nothing is
posted) instead of typing a whole thread, `---` lines included, as one post;
plain posts keep working on it.

Reading and answering comments and direct messages are action kinds of their
own (`read_comments`, `read_conversations`, `read_messages`,
`read_activity`, `reply_comment`, `send_message`), with what they are about in
a `request` field. An older runner refuses both, so nothing is read or sent
until the runner is released.

Release order for comments and direct messages: the runner, then a control
plane that knows the new platforms and `window: false` on conversations, then
the engine. A control plane that does not would fail to read the conversation
list of an organization that has a browser conversation.

| Site | Comments | Direct messages |
| --- | --- | --- |
| TikTok | read, answer | read, answer; opening a conversation to read it marks it as read, and the ten newest are opened on every reading of the inbox |
| X | read, answer | none: X's chat is encrypted behind a passcode |
| LinkedIn | read, answer | read, answer; where the list has no links, the ten newest are opened on every reading of the inbox, which marks them as read |
| Threads | read, answer | read, answer, on accounts that have messages on the web |
| Pinterest | read, answer | read, answer |
| Reddit | read, answer | read, answer (chat) |

A comment is answered only when the page singles it out by its ID, or by its
author and whole text; two that look alike are left to a person. On TikTok,
X, Threads and Pinterest the runner also reads the request the page is about
to send, and stops it when it names another comment or none
(`target_unconfirmed`, and the job is `uncertain` like any failure after the
visible step). When a site changes, actions fail as `layout_changed` or
`target_unconfirmed` with nothing sent: the rules are one file a site, in
`src/runner/social/sites/`. The runner then logs `runner page outline` lines:
the kinds of element on the page (tag, role, test ID, class names, names of
data attributes), each with its number, its parent's number, how many there
are and how many show, and the address with everything but known words
replaced by `*`. No text, label, link or ID is logged, and handles found on
the page are hidden where a test ID contains one.

Logins are sealed to the runner's public key and stored by the engine, which
cannot open them:

```sh
RUNNER_PUBLIC_KEY=… pnpm vault put --org <organization> --platform tiktok --handle <handle> < login.json
pnpm vault link --org <organization> --account <account id> [--page <company id>] [--name <name>]
```

When a tenant is erased, the engine asks the runner to remove each of its
accounts (`DELETE /v1/accounts/:id`): the runner drops the account's actions,
sealed login included, and deletes its profile directory under
`RUNNER_DATA_DIR/profiles`. The engine keeps asking until the runner confirms;
an older runner without the route answers `404`, and the removals wait in the
queue until it is released.

`login.json` is `{"username"?, "password"?, "totp"?}`. Without a username and
password (given together or not at all), the login waits for a person to sign
in on noVNC, and only the browser profile keeps the session. The control plane can
do the same through the API, sealing the login where it is typed. The login itself starts
from the API ([docs/api.md](api.md), browser accounts).

## X engagement client

The optional runner on the owner's host accepts a single authenticated
`POST /v1/x-comment` from the engine per accepted X comment. It does not
use the vault, browser login automation, the runner queue or its disk store.
The owner binds one X account on that runner with `X_COMMENT_CHANNEL_ID`
(the existing channel UUID), `X_COMMENT_HANDLE` (without @), and
`X_COMMENT_CLIENT` (absolute executable path to the owner's unofficial
client or its wrapper). A missing or mismatched binding refuses the send.
Keep one channel per account. Deploy the runner before the engine.

The executable receives one line of JSON on stdin containing `channelId`,
`handle`, `targetUrl`, and `text`. Only PATH and the owner's `X_CLIENT_*`
environment variables are inherited. Keep all X credentials there on the
owner's machine. The executable must check the signed-in identity, send
once without login or retries, and return a single JSON object on stdout.
Success returns `{ "url": "https://x.com/example/status/2012345678901234568" }`
for the bound handle. A refusal returns a `code` of `login_challenge`,
`captcha`, `two_factor`, `rate_limited`, `needs_owner`, `client_unavailable`,
`target_too_old` or `rejected`. Return `send_uncertain` when unsure.
A timeout (15 seconds), invalid response or unconfirmed write is uncertain.
No diagnostic output is forwarded. No X credentials belong on the engine
or dashboard.
