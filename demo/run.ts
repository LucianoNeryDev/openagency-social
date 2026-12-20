/**
 * \`pnpm demo\`: the walkthrough in demo/walkthrough.ts, printed to stdout.
 *
 *   pnpm demo     # starts a throwaway PostgreSQL 17 container (needs Docker)
 *   SOCIAL_TEST_POSTGRES_URL=postgres://postgres:<password>@127.0.0.1:5432/postgres pnpm demo
 *
 * The second form uses a PostgreSQL server you run; as for the test suites,
 * the openagency_social database and its roles are created there and dropped
 * at the end, so do not point it at a server holding that database.
 */
import { runDemo } from './walkthrough.js'

await runDemo(line => process.stdout.write(`${line}\n`))
