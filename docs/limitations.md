# Known limitations

What the engine does not do, or does only in part. Each item says where the
limit comes from.

## Scope

- **No user interface and no approval workflow.** The engine executes what a
  control plane approved. Tenants, drafts, approval and audit live in the
  control plane, which is not in this repository.
- **No scheduling calendar or content library.** A job has one `publishAt`;
  recurring posts and queues of evergreen content are the control plane's
  job.

## Platforms

- **Official APIs need platform approval.** Meta's App Review and business
  verification, and Google's OAuth verification and quota, apply to the
  provider apps you register ([platform-access.md](platform-access.md)).
  Without them the engine can only serve accounts the app's own developers
  administer.
- **The browser runner is experimental.** TikTok, X, LinkedIn, Threads,
  Pinterest and Reddit are used through their websites (Threads and LinkedIn
  profiles also have their official APIs, LinkedIn's for posting only). It can
  break when a site changes, may conflict with a platform's terms, and reads no post
  numbers from the site: X is the one exception, and only when a user token
  is set (`X_METRICS_TOKEN_FILE`), which reads the daily post numbers and
  the account's numbers through X's API. TikTok's numbers come from its
  Display API when a `tiktok_display` channel is connected
  (`TIKTOK_REDIRECT_URI`); that channel reads only and publishes nothing.
  Reading is slow (hours, not seconds), X direct messages are out of reach
  (encrypted behind a passcode), and nothing is answered automatically.
  Reading and answering comments and messages, thread and photo-mode posting
  are not yet proven on the live sites
  ([architecture.md](architecture.md#official-apis-and-the-browser-runner)).
- **Bluesky** accounts must live on Bluesky's own servers, not on one run by
  someone else. A post of thousands of
  comments is not read whole: Bluesky lists a few hundred. Reading is checked
  against the live service; publishing, answering and messages are not yet
  proven on a real account.
- **Telegram** has not been tried on a real channel: it is written from the Bot API's
  documentation. A bot learns only what happens while it is there: earlier posts, comments and
  messages are not read, and more than a day without the engine leaves a gap. Telegram tells a bot no
  views, nor that somebody deleted a comment. An outgoing post whose answer is lost can be found only
  in a channel with a discussion group. Answers carry the bot's name, not the channel's.
- **Google Business Profile** has not been tried on a real account: it is
  written from Google's documentation, and Google must first let the project in.
  Posts are plain updates, without events or offers, and take no video. Google
  gives an app no notice of a new review here: they are read once an hour, the 50
  written or changed last.
- **WhatsApp accounts linked by QR code** use an unofficial library and can
  be logged out by WhatsApp at any time
  ([ADR 0007](adr/0007-whatsapp-linked-devices.md)). WhatsApp business
  numbers through the Cloud API are the supported path; there the engine does
  not send WhatsApp templates, so it can answer only inside the 24-hour
  window.
- **Events follow reads.** Apart from WhatsApp messages and the Meta
  notifications a control plane forwards, new comments, numbers and posts are
  learned by polling, so a webhook arrives after the next read, not the
  instant it happens. A post's comments are read every 2 minutes on its first
  day (10 on YouTube) and less often as it ages; account numbers every six
  hours unless a webhook subscription asks for them every 30 minutes.

## Delivery guarantees

- **At most once, not exactly once.** A request whose outcome is unknown is
  never retried. Reconcile settles most such jobs by reading the platform;
  the rest need a person. A post can therefore be late or missing, by
  design, but is not published twice by the engine.
- **A job more than an hour late is not started**, and comment replies and
  direct messages have the same one-hour deadline.
- **Webhooks are at least once and unordered.** Receivers drop repeats by
  `webhook-id`.

## Scale and operations

- **One engine per database.** An advisory lock keeps a second engine out,
  because the minute read budget lives in memory. Throughput is set by the
  worker's lanes (`WORKER_CONCURRENCY`, video and browser slots), not by
  adding processes.
- **Throughput has not been measured.** There is no load test; the test
  suites check correctness, not capacity.
- **Media is stored in PostgreSQL**, in chunks. It is the bulk of the
  database and its backups; each tenant is capped by `MEDIA_QUOTA_BYTES`
  (20 GiB by default).
- **One service token for every tenant**
  ([security.md](security.md#authentication)).

## Testing

- **No test calls a live platform.** Adapter tests use recorded responses
  and fake servers; the integration suites use a fake adapter on a real
  PostgreSQL 17. Behaviour against the live APIs is checked by running the
  engine, not by CI.
- **The browser runner's site scripts** are tested against local pages that
  imitate the sites (`pnpm test:browser`), not the sites themselves.
