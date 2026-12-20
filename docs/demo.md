# Demo

`pnpm demo` walks through the engine with synthetic data only and prints
what each step returned. The output of one run is committed as
[demo/transcript.txt](demo/transcript.txt), and
`tests/demo.integration.test.ts` fails when the code no longer prints it.

```sh
pnpm install
pnpm demo     # starts a throwaway PostgreSQL 17 container: needs Docker
```

Or, with a PostgreSQL server you run (a superuser URL; the
`openagency_social` database and its roles are created there and dropped at
the end, as for the test suites):

```sh
SOCIAL_TEST_POSTGRES_URL=postgres://postgres:<password>@127.0.0.1:5432/postgres pnpm demo
```

## What is real and what is simulated

Real: the HTTP API (`createEngineApp` on a local port, with a random service
token), the PostgreSQL schema and migrations under separate roles, the queue
and worker (`claimNext`, `executeClaimed`), reconcile and resolve, webhook
signing and the delivery queue, token encryption and `resealAll`.

Simulated, and labelled so in the code:

- The platform. [demo/simulated-adapter.ts](../demo/simulated-adapter.ts)
  stands in for Meta: it answers connect with one fictional page, and each
  publish with a scripted outcome (published, rate-limited, or a timeout
  after the request was sent). Reconcile answers what the walkthrough sets.
  No platform is called.
- Webhook receivers. The walkthrough keeps each signed request instead of
  sending it, then checks the signature with the webhook's secret the way a
  receiver would.
- The clock. The engine reads a clock the walkthrough moves forward, so
  retries and the reconcile window take no real time.

The tenants (`demo-tenant-bakery`, `demo-tenant-cycling-club`), page names,
tokens, provider app and URLs are invented; URLs use the reserved `.invalid`
and `example.com` names.

## What it shows

1. Two tenants connect a page each through the OAuth flow.
2. A webhook subscription; its secret is returned once.
3. Submitting the same post revision twice returns the same job; the same
   revision with different text is refused (`409 revision_conflict`).
4. A rate-limited first try (nothing sent) is retried at the time the
   platform named.
5. A request sent without an answer becomes `uncertain`, is not retried,
   and reconcile settles it once the 15-minute propagation window has passed.
6. When reconcile is ambiguous, a person resolves the job.
7. The other tenant gets `404` or an empty list for the first tenant's jobs,
   channel and webhook.
8. Every webhook delivery's signature checks out, and a changed body fails.
9. Token-key rotation: after `resealAll` every sealed value is under the new
   key, and the engine publishes with only the new key loaded.

It does not exercise the browser runner, media upload, metrics, comments or
direct messages.
