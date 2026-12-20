import { writeFileSync } from 'node:fs'
import { buildOpenApi } from '../http/openapi.js'

// Writes docs/openapi.json from the route schemas (src/http/openapi.ts).
writeFileSync(new URL('../../docs/openapi.json', import.meta.url), `${JSON.stringify(buildOpenApi(), null, 2)}\n`)
console.log('docs/openapi.json written')
