import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/** The start script with stand-ins for the programs it starts; each writes a line to `calls`. */
describe('runner entrypoint', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'runner-entrypoint-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const program = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name}" >> "${dir}/calls"\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }

  /** `x11vnc` works from the `ready`th attempt on. */
  const start = (ready: number, display = 'exec /bin/sleep 2', runner = 'echo "node $*"') => {
    program('Xvfb', display)
    program('x11vnc', `[ "$1" = -storepasswd ] && exit 0\necho x >> "${dir}/attempts"\n[ "$(wc -l < "${dir}/attempts")" -ge ${ready} ]`)
    program('websockify', 'exit 0')
    program('node', runner)
    // Real, but not for a minute.
    program('flock', 'shift 3; exec /usr/bin/flock --exclusive --wait 0.2 "$@"')
    program('sleep', 'exec /bin/sleep 0.02')
    const run = spawnSync('sh', [resolve('deploy/runner/entrypoint.sh')], {
      encoding: 'utf8',
      env: { PATH: [dir, process.env.PATH].join(delimiter), TMPDIR: dir, RUNNER_DATA_DIR: dir, RUNNER_VNC_PASSWORD: 'secret-password' },
      timeout: 20_000,
    })
    const calls = existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []
    return { ...run, count: (name: string) => calls.filter(call => call === name).length }
  }

  it('starts the runner once the screen is there', () => {
    const run = start(1)
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('node dist/runner/main.js')
    expect(run.count('Xvfb')).toBe(1)
  })

  it('waits for a slow display instead of ending without a word', () => {
    const run = start(12)
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('node dist/runner/main.js')
    expect(run.count('Xvfb')).toBe(1)
  })

  it('starts the display again when it ended, as when its number was still taken', () => {
    const run = start(5, 'exit 1')
    expect(run.status).toBe(0)
    expect(run.count('Xvfb')).toBeGreaterThan(1)
  })

  it('lets no second runner on the profiles while the first one, or its browser, is alive', async () => {
    const holder = spawn('/usr/bin/flock', ['--exclusive', join(dir, '.runner.lock'), 'sh', '-c', 'echo held; exec /bin/sleep 20'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    await new Promise(resolve => holder.stdout.once('data', resolve))
    const refused = start(1)
    process.kill(-holder.pid!)
    await new Promise(resolve => holder.once('exit', resolve))
    expect(refused.status).toBe(1)
    expect(refused.stdout).not.toContain('node')
    expect(refused.stderr).toContain('another runner still uses')
    expect(start(1).stdout).toContain('node dist/runner/main.js')
    // The runner holds it itself: its own start would be refused too.
    expect(start(1, 'exec /bin/sleep 2', `/usr/bin/flock --nonblock "${dir}/.runner.lock" true && echo free || echo taken`).stdout).toContain('taken')
  })

  it('gives up with the reason, never the password', () => {
    const run = start(1000)
    expect(run.status).toBe(1)
    expect(run.stdout).not.toContain('node')
    expect(run.stderr).toContain('the screen did not start')
    expect(run.stderr + run.stdout).not.toContain('secret-password')
  })
})
