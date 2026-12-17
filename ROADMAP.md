# Roadmap

Where OpenAgency Social is going. OpenAgency Portal is the control plane it is
normally used with; items that need a change there say so. Released changes are in
[CHANGELOG.md](CHANGELOG.md).

Updated 2026-12-17.

## Done

- Post formats (2026-12-14): Instagram stories, carousels mixing images and
  video, a first comment, Facebook video, Reels and stories, YouTube Shorts,
  threads on X and Threads and TikTok photo posts, picked by
  `settings.format`, with each kind's formats in the channel list
  ([docs/api.md](docs/api.md#post-formats)). Needs Portal to offer them.
  The runner's thread and photo steps wait for a live test on each site,
  and Facebook's 30 Reels a day are not counted ahead.
- YouTube's daily read share kept in the database (2026-12-13): every
  request to Google reserves its units per Pacific day in
  `youtube_quota_days` (migration `0037`) before it is sent, on every path
  (collectors, account activity, reconcile, connect), and a restart no
  longer refills the day ([docs/api.md](docs/api.md#youtubes-daily-read-share)).
- Engine metrics for AI calls (2026-12-13): each decision, drafting and
  revision call's duration, outcome and error, the decision's reported cost
  (kept for a reply it could not use) and the drafting API's tokens (also
  for a call that yielded no draft) are kept on the rows the answer already
  writes: the item's decision-and-draft row (migration `0036`, nullable
  columns) and the revision's `draft.revised` event. No write of their own,
  and erasure removes them with those rows. `GET /v1/engine/metrics` adds
  the last 24 hours' calls, failures, tokens, cost and median and 95th
  percentile duration ([docs/api.md](docs/api.md#engine-metrics)). A failed
  revision writes no event, so revision failures are not in these figures.
  What is left of the YouTube daily read units is issue #81.
- A daily limit counted in each organization's own time zone (2026-12-13):
  the publishing settings take an optional IANA `timeZone`, `Europe/Rome`
  until one is set, and submission and restore count that day (migration
  `0035`). Portal does not send it yet.
- Database and role names chosen by the operator: the migrations read them
  from database settings instead of fixed pairs
  (#11, [docs/deploy.md](docs/deploy.md#database)).
- Node 24 LTS (2026-12-10): the image, the browser runner's build and CI
  run Node 24.24.0 instead of 22, ahead of Node 22's end of support in
  April 2027; Renovate keeps them on 24.x.
- Retention heartbeat (2026-12-10): `/readyz` reports whether the hourly
  retention pass keeps running (`retention`), and settled jobs are deleted
  oldest first on an index of their own
  ([docs/deploy.md](docs/deploy.md#retention)).
- Database timeouts by role (2026-12-10): a statement 30 s, a lock wait
  5 s and a transaction idle 60 s for the runtime role, no statement limit
  and a 5 s lock wait for the migrator, set by migration `0032`; bulk
  deletes and waits behind a token renewal raise them for their own
  transaction, and a request that hits one answers `503` to be tried again
  ([docs/deploy.md](docs/deploy.md#database-timeouts)).
- When an answered item arrived, on each draft (2026-12-10): the draft
  outbox carries `receivedAt` (the platform's time for the DM or comment,
  else when the engine read it), so Portal measures draft visibility from
  the message.
- Links in a draft checked against the brand's own (2026-12-08): a draft
  that links anywhere but the brand's domains (`allowedLinkDomains`), the
  hosts its answering context names or the channel's own platform, or
  through a link shortener, is kept for a person (`guard_foreign_link`)
  when it is drafted and again when an automatic send is submitted and
  due; learned answers included. The refused hosts are kept on the draft.
  Needs Portal to send the brand's domains and show what was refused.
- Warnings before access runs out (2026-12-08): each channel shows when its
  token and Meta's 90-day data access end, `expiring` two weeks ahead, and
  Portal hears `channels.changed` when that changes; an expired channel
  fails its posts at once with `channel_access_expired` and its reads are
  skipped. Needs Portal to show and alert on it.
- Instagram's publishing limit checked before a post is queued
  (2026-12-08), from the engine's own jobs, and once more against
  Instagram's own count right before publishing.
- Erasure of one organization on Portal's request
  (`DELETE /v1/tenants/:org`): every row Social holds for it, sealed
  logins, media bytes and events included, and its browser profiles on the
  runner, refused while a post, reply or message is about to go out. Portal
  can now call it instead of listing what Social keeps.
- Hardening from the review of 2026-11-30, released 2026-12-01: zod past
  its published advisory and a dependency audit in CI; automatic answers
  checked again when they are sent, so turning them off stops what is
  already queued; uncertain posts reconciled by the worker on its own;
  database connections that survive a PostgreSQL restart (pool errors,
  statement and idle-transaction timeouts, a configurable pool, one engine
  per database); retention for media, jobs, attempts and events, unused
  uploads removed and a storage limit per organization.
- AI answers for direct messages and comments: a decision model sorts each
  new message or comment into answer automatically, draft for a person, or
  no answer needed, under a risk threshold; a model drafts the reply with
  the conversation as context, and revises it from a person's instruction.
  Social checks its own records again before any automatic send.
- Events to Portal: a signed nudge (`drafts.available`, `messages.changed`,
  `replies.changed`, `jobs.changed`) so Portal reads at once instead of on
  its schedule ([ADR 0005](docs/adr/0005-events-to-the-control-plane.md)).
- WhatsApp numbers as message-only channels, on staging.
- Learned answers: an answer a person approved, once the platform confirms
  it, answers the same or a similar DM or comment on that channel again,
  automatically when its risk is low (`learned_answer`, behind the same risk
  gate and send guards), with an API to list, edit and forget them
  ([ADR 0004](docs/adr/0004-engine-drafts-replies.md#amendment-learned-answers)).
- Reconcile that finds a post whose caption Meta changed, and hidden
  Facebook posts; Facebook photos kept for retries instead of uploaded
  again; longer timeouts for uploads and the publishing request.
- Posts a pause cancelled brought back when it is lifted
  (`POST /v1/jobs/restore`), while they can still start in time.
- Videos checked on submit: length, codecs and size read from the MP4 at
  upload, and refused for Instagram reels and YouTube before any processing.
- Rate limits: Meta's usage headers read, so reads pause before Meta
  refuses them; rate-limited publishes retried when the limit lifts; and
  publishing holds a job back while its channel or app is paused.
- The platform access each feature needs, documented
  ([docs/platform-access.md](docs/platform-access.md)).
- A missing permission for one action fails that job, without asking the
  channel for a new login.
- Instagram's failed media downloads retried, `PUBLIC_MEDIA_URL` checked at
  start and on submit, and browser jobs without a runner failing cleanly.
- Worker lanes: video posts and browser jobs have their own slots.
- Revoked logins found before a post is due: a daily token check per
  channel, and background reads that mark a refused token `needs_reauth`.
- Publishing to Facebook Pages, Instagram (images, carousels and reels,
  through a Page or Instagram's own login) and YouTube through their APIs,
  with pause, cancel, receipts, retries and token renewal.
- Provider apps per tenant: each channel records the app it was authorized
  through, so a client can bring its own Meta or Google app
  ([ADR 0002](docs/adr/0002-per-tenant-provider-apps.md)).
- A browser runner for platforms without a usable API: TikTok, X, LinkedIn
  (profiles and Pages), Threads, Pinterest and Reddit, posting through the
  website. One persistent profile per account, logins sealed to the runner,
  and a person can take over at login checkpoints.
- Statistics: follower, view and reach history per channel, and each post's
  likes, comments, shares, reach, views and saves, refreshed on a schedule and
  more often while someone is looking.
- Comments on published posts, and replies approved in Portal, sent once on
  Facebook Pages, Instagram and YouTube within per-channel limits.
- Direct messages on Facebook Pages and Instagram: conversations read, and
  messages sent once within the 24-hour window and per-channel limits.
- Deploy-safe publishing: attempts record when the request that makes the
  post visible was sent, a stopping or dead engine's unsent attempts are
  queued again instead of turning uncertain, and shutdown waits a bounded
  grace ([docs/deploy.md](docs/deploy.md)). A person settles an uncertain job
  (`POST /v1/jobs/:id/resolve`). Failures are logged, `jobs.changed` tells
  Portal, and readiness reports whether publishing keeps up.
- Signed webhooks for an organization's own applications: published, failed,
  uncertain and cancelled posts, moving numbers, new comments, posts made elsewhere, profile edits,
  channel status, replies and messages.
- Postiz replaced (2026-11-02), with an operator import for the channels that
  came from it ([ADR 0001](docs/adr/0001-own-engine-replaces-postiz.md)).
- First public release, 0.1.0 (2026-11-13), and the rename to OpenAgency Social
  (2026-11-23).
- Dependency updates proposed by a bot (2026-12-09): Renovate opens pull
  requests into `dev` as [renovate.json](renovate.json) sets out, with npm
  minor and patch updates, container images and CI actions each grouped,
  majors on their own and nothing merged automatically; its Dependency
  Dashboard issue lists what is pending.
- On the suite's status page (2026-12-09): "Pubblicazioni social" is up
  while `/readyz` says `publishing: "ok"`, read through Portal at most once
  a minute, as one public boolean.
- Alerts on a second route beside the phone (2026-12-10): when
  "Pubblicazioni social" turns down on the status page, the status Worker
  alerts on ntfy and by email from Cloudflare
  (`status@alerts.futurevector.org` to the operator), so a dead o1 still
  reaches the inbox; it repeats every 6 hours and says when publishing is
  back (cluster-nomad `docs/openagency-status.md`).

## Now

- Ready for the first agency clients, who start with automated posts:
  - One post published to a Facebook Page and to its Instagram account
    through the operator's partner access, proven in production. The
    Instagram half waits for an Instagram account linked to the Page.
  - The o1 watchdog's Social alerts (why publishing stopped) on the
    second route too, through the status Worker's `POST /alert`: an
    infrastructure apply. That publishing stopped already goes by email.
- Engine metrics for the queue, channels and webhooks:
  - Goal: an operator sees stuck work and expiring access before a post fails.
  - Done when: `GET /v1/engine/metrics`, behind the service token, answers
    Prometheus text with jobs by kind and state, the age of the oldest due
    queued job, uncertain jobs, replies and messages, channels by platform and
    status, access that has expired or expires within 7 days, and webhook
    deliveries by state. No name, ID or content is in a label. `docs/api.md`
    describes it and tests cover an empty and a filled database.
  - Touches: a new `src/http/` route and its query module, `src/jobs/health.ts`
    for the oldest due job, `docs/api.md`, tests.
  - Depends on: nothing. `/v1/tenants/:org/metrics` stays the posts' numbers.
- Read budgets per provider app:
  - Goal: one busy app cannot use up the reads of the others.
  - Done when: the per-minute, burst and YouTube daily budgets are counted per
    provider app (a channel without one keeps a shared budget), every reader
    passes the channel's app, and a test shows one app exhausted while another
    still reads.
  - Touches: `src/budget.ts`, `src/jobs/worker.ts`, `src/metrics.ts`,
    `src/channel-metrics.ts`, `src/responses.ts`, `src/conversations.ts`,
    `src/channel-activity.ts`, `src/messages.ts`, tests.
  - Depends on: nothing; with the AI-call metrics, the second of the two
    reports the units left per app.
- More post numbers from Meta:
  - Goal: profile visits and follows an Instagram post brought, and watch time
    on reels, are kept with the post's other numbers.
  - Done when: the Instagram reader asks for the insights Meta's current
    documentation names for these (reel-only ones for reels only), keeps the
    ones returned, marks refused ones unavailable as it does today, and the
    other numbers are unaffected. Portal ignores the new names until it shows
    them.
  - Touches: `src/platforms/meta/metrics.ts`, `src/db/schema.ts` (the metric
    names; no migration), `docs/api.md`, tests.
  - Depends on: nothing.

## Next

- Nothing is dropped on intake: every comment and direct message read or
  received by webhook is stored before drafting; a failed read, model call,
  guard or send is retried and the item stays visible; reconciliation re-reads
  the channels to find what was missed; events to Portal are retried from a
  durable outbox until acknowledged. Portal owns the closing state (answered
  or explicitly archived).
- Response deadlines and holding replies for comments and direct messages:
  Social records when every comment and message arrived and when it was
  answered (not only the ones it drafted), so Portal can run its
  working-hours clock, and sends a short holding reply on Portal's
  instruction when the deadline passes, under the same decision, risk gate,
  send guards and per-channel limits as other automatic replies, once per
  conversation and stopped by a person's answer or postponement. Covers
  Instagram, Facebook Pages and YouTube comments and Messenger and Instagram
  direct messages. Portal keeps the archive state and returns archived items
  to the queue when a new message arrives. Needs Portal.
- WhatsApp numbers in production, once a WhatsApp Business account in good
  standing and a real number are available for a live test. Before that:
  clearer errors from Meta on failed sends, documentation of the token
  types, quieter logs for a tenant without an organization, and templates
  and media so a conversation can be reopened after 24 hours.
- Comments through Meta's webhooks instead of reading every watched post on
  a schedule.
- Media kept outside PostgreSQL, in object storage, so backups and restores
  stay small.
- Official APIs for Threads and LinkedIn, then Google Business Profile and
  Bluesky.
- Release 0.2.0, with tagged releases from then on.
- Hiding comments.
- Google Business Profile reviews: new reviews read, answered through the
  same decision, drafts, risk gate and approval as comments, and their
  ratings in the statistics. Needs Portal.
- Clients who connect their own Facebook Pages and Instagram accounts,
  once Meta's App Review grants Advanced Access, instead of the operator's
  partner access only.
- What Portal's social analysis needs from the engine:
  - Statistics for posts made outside OpenAgency on Facebook Pages,
    Instagram and YouTube, so an account is analysed whole. Today only the
    posts the engine published are read; the others only send
    `channel.post.created`.
  - Reads at fixed ages after publishing (one and two days, one and four
    weeks), so posts are compared at the same age.
  - More numbers where a platform's API gives them: watch time on videos
    outside Instagram, and where views came from.
  - Audience statistics: when followers are online, and their countries and
    ages.
  - Competitors' public numbers, through the organization's own connected
    channels and official APIs only: Instagram business and creator
    accounts (followers and recent posts with their likes, comments and
    links), YouTube channels (subscribers and each video's numbers), and the
    ads they run from Meta's Ad Library.
  - A public reader for competitors where no API reads other accounts:
    TikTok first, then Instagram accounts Business Discovery cannot read and
    the numbers it leaves out, such as reel views. The reader uses its own
    accounts, signed in, never a client's, each with its own browser profile
    and address. It browses at a person's pace (active hours, sessions and
    breaks, daily budgets that grow while an account stays healthy) and
    reads as much as those budgets allow. It reads only the accounts a
    person added as competitors, keeps their public numbers and no comments
    or followers, and stops an account and alerts the agency admin at the
    first challenge. Off unless the operator turns it on.

## Later

- Competitors' Facebook Pages, once Meta grants the Page Public Content
  Access feature.
- Statistics for TikTok, X, LinkedIn, Threads, Pinterest and Reddit, through
  the official APIs where a platform offers them.
- The public reader for competitors on Facebook Pages (until Meta grants
  Page Public Content Access), X, LinkedIn and Threads.
