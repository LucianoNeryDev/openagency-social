import type { EngineContext } from '../context.js'
import { readEngineMetrics, type MetricFamily, type MetricSample } from '../engine-metrics.js'

/** The media type Prometheus scrapes: text exposition format 0.0.4. */
export const prometheusContentType = 'text/plain; version=0.0.4; charset=utf-8'

/** The engine's gauges in Prometheus text, one `# HELP` and `# TYPE` per family. */
export async function renderEngineMetrics(context: EngineContext) {
  return renderPrometheus(await readEngineMetrics(context))
}

export function renderPrometheus(families: MetricFamily[]) {
  const lines = families.flatMap(family => [
    `# HELP ${family.name} ${escapeHelp(family.help)}`,
    `# TYPE ${family.name} gauge`,
    ...family.samples.map(sample => `${family.name}${labelSet(sample)} ${sample.value}`),
  ])
  return `${lines.join('\n')}\n`
}

function labelSet(sample: MetricSample) {
  const pairs = Object.entries(sample.labels).map(([name, value]) => `${name}="${escapeLabel(value)}"`)
  return pairs.length ? `{${pairs.join(',')}}` : ''
}

function escapeHelp(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function escapeLabel(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}
