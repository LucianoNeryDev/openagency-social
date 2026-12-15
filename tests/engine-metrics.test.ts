import { describe, expect, it } from 'vitest'
import { renderPrometheus } from '../src/http/engine-metrics.js'

describe('engine metrics text', () => {
  it('writes one HELP and TYPE line per family, then its samples', () => {
    expect(renderPrometheus([
      { name: 'openagency_social_a', help: 'Plain.', samples: [{ labels: {}, value: 3 }] },
      { name: 'openagency_social_b', help: 'Two labels.', samples: [{ labels: { kind: 'facebook_page', state: 'queued' }, value: 0 }] },
    ])).toBe([
      '# HELP openagency_social_a Plain.',
      '# TYPE openagency_social_a gauge',
      'openagency_social_a 3',
      '# HELP openagency_social_b Two labels.',
      '# TYPE openagency_social_b gauge',
      'openagency_social_b{kind="facebook_page",state="queued"} 0',
      '',
    ].join('\n'))
  })

  it('escapes backslashes, quotes and line breaks in help text and label values', () => {
    expect(renderPrometheus([{ name: 'openagency_social_x', help: 'a\\b\nc', samples: [{ labels: { state: 'q"\\\n' }, value: 1 }] }])).toBe([
      '# HELP openagency_social_x a\\\\b\\nc',
      '# TYPE openagency_social_x gauge',
      'openagency_social_x{state="q\\"\\\\\\n"} 1',
      '',
    ].join('\n'))
  })
})
