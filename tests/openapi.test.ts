import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildOpenApi, operations } from '../src/http/openapi.js'

const served = [...readFileSync(new URL('../src/http/app.ts', import.meta.url), 'utf8').matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)]
  .map(match => `${match[1]} ${match[2]}`)

describe('OpenAPI document', () => {
  it('lists exactly the routes the server serves', () => {
    expect(operations.map(operation => `${operation.method} ${operation.path}`).sort()).toEqual([...served].sort())
  })

  it('is the committed docs/openapi.json (run pnpm openapi after changing a route)', () => {
    const committed = readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8')
    expect(committed).toBe(`${JSON.stringify(buildOpenApi(), null, 2)}\n`)
  })

  it('declares every path parameter and builds every request body', () => {
    const document = buildOpenApi()
    for (const [path, item] of Object.entries(document.paths)) {
      const names = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map(match => match[1])
      for (const operation of Object.values(item) as Array<{ parameters?: Array<{ name: string, in: string }>, requestBody?: { content: Record<string, { schema: object }> } }>) {
        expect((operation.parameters ?? []).filter(parameter => parameter.in === 'path').map(parameter => parameter.name)).toEqual(names)
        for (const content of Object.values(operation.requestBody?.content ?? {})) expect(Object.keys(content.schema).length).toBeGreaterThan(0)
      }
    }
    // The submit body is the strict schema the route parses: unknown fields are refused.
    const submit = document.paths['/v1/jobs']!.post as { requestBody: { content: { 'application/json': { schema: { additionalProperties: unknown, required: string[] } } } } }
    expect(submit.requestBody.content['application/json'].schema.additionalProperties).toBe(false)
    expect(submit.requestBody.content['application/json'].schema.required).toContain('approvedByUserId')
  })
})
