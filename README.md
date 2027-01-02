<img src="docs/brand/social-icon.svg" alt="" width="96" height="96">

# OpenAgency Social

[![Listed on Open Source Alternative](https://opensourcealternative.dev/badges/listed.svg)](https://opensourcealternative.dev)

OpenAgency Social is the social engine of OpenAgency, a self-hosted suite for
running a digital agency. It publishes and manages social media for many
clients at once: it posts, reads statistics and comments, sends approved
replies and direct messages, and tells your applications what happened through
signed webhooks. It was formerly named Banditore.

The engine is the execution layer only. A control plane (your dashboard or
app) owns tenants, drafts, approval and audit, and sends the engine approved
work over an authenticated HTTP API. The engine executes it and reports
receipts.

**What it is:** self-hosted, multi-tenant social publishing engine: posts,
stats, comments, approved replies and DMs, signed webhooks.
**Try it:** `docker compose up -d --wait` (PostgreSQL 17, migrations, healthz on
127.0.0.1:3410) — see below.
**Status:** maintained; docs in docs/deploy.md and docs/demo.md.

## Try it in one command

Docker Compose starts the engine with a PostgreSQL 17 database, runs the
migrations and leaves the engine running on loopback port 3410:

```sh
docker compose up -d --wait
docker compose exec engine node -e "fetch('http://127.0.0.1:3410/healthz').then(r => r.text()).then(console.log)"
# {"ok":true}
```

The compose file's service token, encryption key and passwords are throwaway
demo values. The engine binds loopback only, so run your control plane in its
network namespace (`network_mode: "service:engine"`). For a real deployment see
[docs/deploy.md](docs/deploy.md); for a scripted walkthrough with fictional
tenants see [docs/demo.md](docs/demo.md).

```
control plane ── approved revision ──► engine ──► platform APIs (Meta, YouTube)
      ▲                                  │
      │                                  └──────► browser runner (TikTok, X, LinkedIn,
      └────────── receipts, status, webhooks ──── Threads, Pinterest, Reddit)
```

## A look at it

The engine is driven by a control plane. These are the OpenAgency portal (our
own control plane, not part of this repository) with the fictional "Pasticceria
Esempio" demo data used by the end-to-end tests:

| Composer | Approvals |
| --- | --- |
| ![Composer with a draft post, its channels and formats](docs/screenshots/composer.png) | ![Approvals inbox: comments and posts waiting for a person](docs/screenshots/approvals.png) |
| **Planner** | **Calendar** |
| ![Posts waiting for approval and scheduled](docs/screenshots/planner.png) | ![Month calendar with the planned posts](docs/screenshots/calendar.png) |

A 75-second screen recording of the same flow is in
[docs/screenshots/showcase-flow.mp4](docs/screenshots/showcase-flow.mp4).

## What it does

Official platform APIs (Meta's Graph API and WhatsApp Cloud API, the YouTube
Data API) are the default and supported path. The browser runner and
WhatsApp accounts linked by QR code are experimental, unofficial
integrations: they can break when a site changes and can conflict with a
platform's terms ([risks](docs/architecture.md#official-apis-and-the-browser-runner)).

| Platform | Publishing | Statistics | Comments and replies | Who names the account | Direct messages |
| --- | --- | --- | --- | --- | --- |
| Facebook Pages | Text, links, photos, videos, reels, stories | Account and posts | Read and reply | Read | Messenger |
| Instagram (through a Page) | Photos, carousels, reels, stories | Account and posts | Read and reply | Read; an @ is answered | Yes |
| Instagram (its own login) | Photos, carousels, reels, stories | Account and posts | Read and reply | — | Yes |
| YouTube | Videos and Shorts | Channel and videos | Read and reply | — | — |
| Threads (Threads' own login) | Text, images, videos, carousels, threads | Account and posts | Read and reply | Read and answered | — |
| LinkedIn profiles (LinkedIn's own login) | Text, images, videos | — | — | — | — |
| Google Business Profile (not yet tried on a real account) | Updates with a photo and a button | — | — | Reviews, read and answered | — |
| Bluesky (its own API, with an app password) | Text, images, videos, threads | Account and posts, no views | Read, reply and like | Read and answered | Yes |
| Telegram channels (Telegram's Bot API, with a bot of one's own; not yet tried on a real channel) | Text, photos, videos, albums, polls | Subscribers, reactions and votes, no views | Read and reply | — | Yes |
| WhatsApp business numbers (Cloud API) | — | — | — | — | Yes |
| WhatsApp accounts linked by QR code (experimental, unofficial) | — | — | — | — | Yes |
| TikTok, LinkedIn (profiles and Pages), Threads, Pinterest, Reddit, through the browser runner (experimental, unofficial) | Posts; threads on Threads, photo posts on TikTok | — (TikTok's through its Display API) | Read and reply | — | Yes |
| X, through the browser runner (experimental, unofficial) | Posts and threads | Daily post numbers and the account's, through X's API with a user token (`X_METRICS_TOKEN_FILE`) | Read and reply | — | — |

What browser accounts read and answer is not yet proven on the live sites
([known limitations](docs/limitations.md#platforms)).

Across all of them:

- **Per-tenant provider apps.** Each channel records the platform app it was
  authorized through. A client can bring its own Meta or Google app, and one
  restricted app does not take every client down.
- **Idempotent submission, at most one post.** Submitting the same post
  revision twice returns the existing jobs. A request that may have reached the platform with
  no confirmed result is marked `uncertain` and never retried automatically.
- **Pause, cancel, retries, reconciliation**, token renewal, a warning
  before a channel's access runs out, a per-channel daily limit and
  Instagram's publishing limit.
- **Browser runner (experimental)** for platforms without a usable API: one persistent,
  logged-in Chromium profile per account, logins sealed to the runner's key
  (the engine stores them but cannot open them), and a person can take over at
  login checkpoints through noVNC.
- **AI answers (optional).** Each new direct message and comment can be
  sorted (answer automatically, draft for a person, or no answer needed) and
  drafted with Claude for the control plane to approve. The engine still
  sends only what was approved, and re-checks its own records before an
  automatic send ([ADR 0004](docs/adr/0004-engine-drafts-replies.md)),
  including that every link in it is the brand's own
  ([links in a draft](docs/api.md#links-in-a-draft)).
  Answers a person approved are learned and reused for the same or similar
  messages on that channel, still only below the risk threshold.
- **Signed webhooks** ([Standard Webhooks](https://www.standardwebhooks.com/))
  for published and failed posts, moving numbers, new comments, new posts made
  elsewhere, profile edits, channel status, replies and messages; and signed
  events that tell the control plane when to pull.
- **PostgreSQL only.** The `jobs` table is the queue: no Redis, Temporal or
  separate broker. Channel tokens are encrypted at rest with a rotating keyring.

Posting through a website rather than an official API can conflict with a
platform's terms and get an account restricted. The browser runner is
optional; the engine runs without it, and you decide which accounts go
through it.

## Status

Version 0.1.0 ([releases](https://github.com/LucianoNeryDev/openagency-social/releases)):
the API can still change.
[Known limitations](docs/limitations.md) lists what it does not do,
[ROADMAP.md](ROADMAP.md) what is next and
[ADR 0001](docs/adr/0001-own-engine-replaces-postiz.md) for why it exists.

## Getting started

Node 24 and pnpm. The database tests start a disposable PostgreSQL 17
container, so they need Docker (or set `SOCIAL_TEST_POSTGRES_URL`, see
[CONTRIBUTING.md](CONTRIBUTING.md)).

```sh
pnpm install
cp .env.example .env     # then fill in the values
pnpm verify              # lint, typecheck, unit tests, build
pnpm test:db             # PostgreSQL integration tests
pnpm db:migrate          # with DATABASE_MIGRATION_URL set
pnpm dev
```

`pnpm demo` runs a walkthrough with fictional tenants and a simulated
platform on a throwaway database ([docs/demo.md](docs/demo.md)).

[docs/deploy.md](docs/deploy.md) covers the database roles, provider apps,
the container images and the browser runner. [docs/api.md](docs/api.md) is the
API your control plane calls.

## Documentation

- [Domain context](CONTEXT.md): the words this project uses.
- [Architecture](docs/architecture.md): components, the job lifecycle, retries, uncertain outcomes and rate limits.
- [Engine API](docs/api.md), and the generated [OpenAPI document](docs/openapi.json) (`pnpm openapi`).
- [Security model](docs/security.md) and [known limitations](docs/limitations.md).
- [Demo](docs/demo.md): a walkthrough with fictional tenants and a simulated platform.
- [Running it](docs/deploy.md).
- [Architecture decisions](docs/adr/).
- [Roadmap](ROADMAP.md) and [changelog](CHANGELOG.md).
- [Contributing](CONTRIBUTING.md): invariants, conventions and the checks to run before a pull request.

## Maintenance

Maintained for our own needs. Issues and pull requests are welcome (see
[CONTRIBUTING.md](CONTRIBUTING.md)); changes
that fit how we run it are the most likely to be merged, and there is no
support commitment. Report security problems privately, as
[SECURITY.md](SECURITY.md) describes.

## License and credit

[MIT](LICENSE). If you use this software, please credit
[Luciano Nery](https://lucianonery.dev): keep the copyright notice, and a link
back is appreciated.
