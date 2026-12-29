# Architecture

How the engine is built, how work moves through it, and what it does when a
platform call fails or goes unanswered. [api.md](api.md) is the contract the
control plane calls; [deploy.md](deploy.md) covers running it;
[security.md](security.md) the security model; the [ADRs](adr/) the reasons
behind the larger decisions.

## Components

```mermaid
flowchart LR
  subgraph cp[Control plane]
    dash[Dashboard or app<br/>tenants, drafts, approval, audit]
  end
  subgraph engine[Engine process]
    api[HTTP API<br/>src/http/app.ts]
    worker[Worker loop<br/>src/jobs/worker.ts]
    sender[Webhook and control-event senders]
  end
  db[(PostgreSQL 17<br/>jobs table is the queue)]
  meta[Meta Graph API<br/>Facebook, Instagram, WhatsApp]
  yt[YouTube Data API]
  runner[Browser runner, experimental<br/>src/runner]
  sites[TikTok, X, LinkedIn,<br/>Threads, Pinterest, Reddit websites]
  hooks[Tenant webhook endpoints]

  dash -- bearer token, approved work --> api
  api --> db
  worker --> db
  worker -- official APIs --> meta
  worker -- official API --> yt
  worker -- action requests --> runner
  runner -- logged-in Chromium --> sites
  sender -- signed events --> hooks
  sender -- signed pull nudges --> dash
  dash -- Meta webhooks, verified there --> api
```

- **HTTP API.** h3 on Node 24, bound to loopback. Every route but `/healthz`
  and `/readyz` needs the service token. Bodies and queries are parsed with
  zod before anything touches the database. The routes are listed in
  [api.md](api.md) and, as OpenAPI 3.1, in [openapi.json](openapi.json).
- **Worker.** One loop per engine, every `WORKER_POLL_MS` (5 s). Each tick
  sweeps abandoned attempts, claims due jobs into three lanes (standard
  posts, video, browser) with their own slot counts, and starts background
  passes, each at most one at a time: post and account metrics, comments,
  replies, conversations, outgoing messages, webhook deliveries, AI
  answering, the daily token check, automatic reconciliation, first
  comments and retention.
- **PostgreSQL.** The only stateful dependency
  ([ADR 0003](adr/0003-jobs-table-is-the-queue.md)): no Redis, broker or
  workflow engine. Migrations run under a separate migrator role; the engine
  runs as a runtime role that cannot alter the schema or rewrite the event
  log.
- **Platform adapters** (`src/platforms/*`). Meta (Pages, Instagram through
  a Page, WhatsApp Cloud API), Instagram's own login, Threads, LinkedIn,
  YouTube, Google Business Profile, Bluesky, Telegram, and the browser adapter. Each implements one interface (`PlatformAdapter` in
  `src/platforms/types.ts`): publish, reconcile, limits, metrics, comments,
  token refresh.
- **Telegram's news** (`src/telegram-updates.ts`). Telegram tells a bot each post, comment and
  message once. The engine keeps one waiting request open per connected bot, so no public address is
  needed, and confirms an update only after storing it; storing one twice changes nothing.
- **Browser runner** (`src/runner`, `deploy/runner`). A separate process
  with headed Chromium, one persistent profile per account. It holds the
  only key that opens the logins the engine stores. Experimental: see
  [Official APIs and the browser runner](#official-apis-and-the-browser-runner).

### One engine per database

The engine takes a PostgreSQL advisory lock at start
(`src/db/engine-lock.ts`) and exits if another engine holds it after
`ENGINE_LOCK_WAIT_MS`. The minute call budget and some quotas live in
memory, so two engines on one database would each spend a full budget.
The queue itself does not depend on the lock: claims use `FOR UPDATE SKIP
LOCKED`, and `tests/concurrency.integration.test.ts` shows two connection
pools racing over the same jobs, submissions and webhook deliveries without
a double claim.

## Publishing a post

```mermaid
sequenceDiagram
  participant CP as Control plane
  participant API as Engine API
  participant DB as PostgreSQL
  participant W as Worker
  participant P as Platform
  CP->>API: POST /v1/jobs (approved revision, channels, publishAt)
  API->>DB: lock tenant controls, check channels, limits, media
  API->>DB: insert one job per channel (queued)
  API-->>CP: 201 jobs (200 with the same jobs on a repeat)
  W->>DB: claim due job FOR UPDATE SKIP LOCKED, insert attempt, state running
  W->>DB: commit before any platform call
  W->>P: preparation calls (uploads, containers)
  W->>DB: mark attempt sent (beforeVisible)
  W->>P: the request that makes the post visible
  P-->>W: post ID, or an error, or nothing
  W->>DB: settle attempt and job, queue webhook deliveries in the same transaction
```

Key points, all in `src/jobs/`:

- **Idempotent submission.** The pair (post ID, revision, channel) is
  unique. Submitting a revision again with the same content returns the
  existing jobs; different content is `409 revision_conflict`. The tenant's
  controls row is locked during submit, so the daily limit holds under
  concurrent submissions.
- **Claim commits first.** The attempt row is committed before any platform
  call, so a crash leaves a visible open attempt.
- **The visible request is marked.** Adapters call `beforeVisible()` just
  before the request that creates the post. Everything before it can be
  retried safely; anything after it may have reached the platform.
- **Outcomes and events in one transaction.** Settling a job, recording its
  event and queueing its webhook deliveries commit together.

## Job state machine

```mermaid
stateDiagram-v2
  [*] --> queued: submit
  queued --> running: claimed (attempt opened)
  queued --> cancelled: cancel, or due while paused
  queued --> failed: due with channel inactive, access expired, or over an hour late
  cancelled --> queued: restore (pause lifted, still in time)
  running --> published: platform confirmed
  running --> queued: retryable failure (backoff), or stopped before the visible request
  running --> failed: definite failure, or retries exhausted
  running --> uncertain: no answer after the visible request, or abandoned after it
  uncertain --> published: reconcile finds it, or a person resolves
  uncertain --> failed: reconcile finds nothing after 15 min, or a person resolves
  published --> [*]
  failed --> [*]
  cancelled --> [*]
```

States are `jobStates` in `src/db/schema.ts`; attempts record
`succeeded`, `failed_retryable`, `failed_final` or `uncertain`.

## Retries

| Situation | What happens | Where |
| --- | --- | --- |
| Definite, retryable failure (network before the visible request, 5xx before it, a transient token refresh failure) | Queued again after `min(1 min × 2^(n−1), 15 min)`, at most 5 attempts | `retryDelayMs`, `maxAttempts` |
| Platform rate limit with a known end | Queued again for that end (Meta's regain time) | `retryAt` |
| Any retry | Never later than `publishAt` + 59 min: the last try comes inside the one-hour lateness limit | `lastStartMs` |
| Engine stopping before the visible request | Attempt closed, job queued again at once, the try is not counted | `requeueUnsent` |
| Attempt with no heartbeat for 10 min, nothing sent | Queued again, not counted | `sweep` |
| Held back by the engine's own YouTube share | Waits for the share's reset, not counted as a try, at most 10 waits | `shareRetryAt`, `maxShareDeferrals` |
| Permission missing, content refused, auth refused | Fails at once; an auth refusal also marks the channel `needs_reauth` | adapter `classify` |

Comment replies and direct messages follow the same contract with 3
attempts and their own one-hour deadline (`src/replies.ts`,
`src/messages.ts`). Webhook deliveries retry after 30 s, 2 min, 10 min,
30 min, 1 h, 3 h, 6 h and 12 h, then fail (`src/webhooks.ts`).

## Uncertain outcomes

A request that may have reached the platform and has no confirmed result is
**uncertain** and is never retried automatically: posting twice is worse
than posting late. Uncertain cases include a timeout or dropped connection
after the visible request, a 5xx answer to it, an unreadable 2xx body, an
exception inside the adapter, a runner that stops answering, and an attempt
whose engine died after sending (found by the sweeper after 10 minutes
without a heartbeat).

Settling them:

1. **Automatic reconcile** (`src/jobs/auto-reconcile.ts`). Once 15 minutes
   have passed since the attempt (the propagation window), the worker reads
   the account's recent posts and matches the attempt by its time and text,
   excluding posts other jobs already own. A clear match publishes the job
   (`settledBy: reconcile`); a clear absence fails it
   (`not_found_on_platform`). An ambiguous read is tried again after 15 min,
   1 h, 6 h and 24 h, then left to a person.
2. **Manual reconcile** (`POST /v1/jobs/:id/reconcile`): the same read on
   request. Before the window it answers `too_early`.
3. **Resolve** (`POST /v1/jobs/:id/resolve`): a person who checked the
   platform says `published` (with the platform ID) or `not_published`,
   recorded with who decided.

A worker result that arrives after the sweeper made the job uncertain still
settles it when it is a confirmed publish; anything else is recorded as a
late outcome and left for reconcile. Replies and messages have the same
three paths; a WhatsApp status report can also settle an uncertain message.

## Rate limits and quotas

Limits are applied in layers, from the tenant's own policy to the
platform's:

| Layer | Rule | Where |
| --- | --- | --- |
| Tenant policy | At most `maxPostsPerChannelPerDay` (default 10) per channel per day in the tenant's time zone, checked at submit under the tenant lock | `submitJobs`, `src/channels.ts` |
| Instagram publishing limit | Counted at submit from the engine's own jobs, and read from Instagram before publishing: a full account fails before anything is sent | `src/jobs/publishing-limit.ts` |
| Engine read budget | Collectors make about 60 platform calls a minute for each provider app (token bucket, burst 10); an app out of calls is left out of a pass, so the others' work is reached. Channels without an app share one | `CallBudget` in `src/budget.ts` |
| YouTube daily share | Every request to Google reserves its quota units in the database first (2,500 units a Pacific day for each provider app); no reservation, no request | `YoutubeReadShare` in `src/budget.ts` |
| Meta usage headers | At 90% of any reported usage figure the channel, or every channel on the app when the figure is the app's, pauses its reads before Meta refuses | `usagePressure` in `src/platforms/meta/classify.ts`, `src/pause.ts` |
| Platform refusal | A rate-limit error pauses the channel (or the app's channels) for the time the platform gives, else an hour. A due job waits for the end if that keeps it inside the lateness limit, else it is tried | `pauseForRateLimit`, `claimNext` |
| Routes | A route that needs a refused read answers `429 rate_limited` with `Retry-After` | `src/http/app.ts` |

Rate limits are tested in `tests/rate-limits.test.ts`,
`tests/youtube-budget.integration.test.ts` and the worker cases of
`tests/engine.integration.test.ts`.

## Inbound data

Comments and direct messages are third-party content. The readers that
store them (`src/responses.ts`, `src/conversations.ts`, the WhatsApp
notification receiver) have no sending code. The optional AI step
(`src/answering/`, [ADR 0004](adr/0004-engine-drafts-replies.md)) only
writes drafts; the control plane approves every send, and an automatic
approval must pass the engine's own guards, including that every link in
the text belongs to the brand.

## Official APIs and the browser runner

Official APIs are the default. Facebook Pages, Instagram, WhatsApp
Business numbers and YouTube use the platforms' documented APIs through
provider apps you register, with their review processes and limits
([platform-access.md](platform-access.md)).

The browser runner is **experimental and unofficial**. It posts to TikTok,
X, LinkedIn, Threads, Pinterest and Reddit by driving their websites in a
logged-in browser. Know what that means before enabling it:

- **Terms of service.** Automating a website rather than using an API can
  break a platform's terms. An account can be challenged, restricted or
  banned. You decide which accounts go through it.
- **Fragility.** A change to a site's pages, a new check or a CAPTCHA stops
  it without notice. Login checkpoints need a person, through noVNC.
- **Less information.** Browser channels have no metrics. Comments,
  conversations and the account's page are read slowly and only as far as the
  page shows them ([api.md](api.md#comments-and-direct-messages-of-browser-accounts)).
  Publishing reconciles from the runner's own record of the action, not the
  platform, so a post the runner lost track of is settled by a person.
- **Unproven parts.** Thread and photo-mode posting have not been proven on
  the live sites ([CHANGELOG.md](../CHANGELOG.md)).

WhatsApp accounts linked by QR code ([ADR 0007](adr/0007-whatsapp-linked-devices.md))
are unofficial in the same way: they use the multi-device protocol of
WhatsApp Web through the Baileys library, not the Cloud API.

The runner does one thing at a time, in this order: publishing, a person
signing in, approved answers, reads. An answer or a read never waits for a
person and never types a password: a sign-in page, a check or a CAPTCHA stops
it (`signed_out`, `challenge`, `rate_limited`), and nothing tries to get past
any of them. An answer is typed only into the conversation or under the
comment it names, compared with the approved text before the send button is
pressed, and `uncertain` once it has been pressed without the site showing
it. A LinkedIn Page is answered for only when the reply box shows the Page.
X direct messages are not opened: they are encrypted behind a passcode.

The runner sends only where the page proves the target, and refuses
otherwise (`target_unconfirmed`, nothing typed or pressed):

- A reply goes into a box that opened on the comment (inside it, or right
  after it), never the post's own box, and is pressed with that box's button.
  X and Threads reply in a dialog, which must name the comment's author. The
  comment is checked again just before each click.
- A message goes only to a conversation the site identifies: by its address
  (LinkedIn thread links, Threads, Reddit), or by a profile link in the list
  that the open header repeats (TikTok, Pinterest). A conversation known by a
  display name alone is read and never answered. A second conversation open
  on the page stops the send.
- A send is confirmed only by something new under the target or at the end of
  the thread, with the box emptied; history loading late does not count.
- X and Threads pages also show strangers' posts: a comment is one that
  follows the post, before any recommendations, is not paid, and says it
  replies to the account or the post's author.
- Nothing read counts as "none" only when the page says so (a count of zero or
  an empty-state line); otherwise the read is `layout_changed`.

In the engine, `browser-reads.ts` stores what the runner read and holds no
sending code; approved answers go through `replies.ts` and `messages.ts`, the
same leases, deadlines and `uncertain` rules as the API platforms, in a pass of
their own. `browser-pacing.ts` keeps each account's daily budget, spacing and
the wait after a site pushed back.

The engine runs without the runner: leave `RUNNER_URL` unset and browser
platforms are simply not offered.
