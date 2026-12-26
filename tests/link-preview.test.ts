import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createLinkPreviewReader, pageMeta } from '../src/link-preview.js'

const command = promisify(execFile)
/** A PNG's header, which is all the reader looks at. */
const png = (width: number, height: number, bytes = 40) => {
  const data = Buffer.alloc(bytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
  data.write('IHDR', 12, 'latin1')
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  return data
}

describe('a page\'s meta tags', () => {
  it('are read whatever their quotes, order and entities', () => {
    const { values, title } = pageMeta(`<head><title lang="it">Forno &amp; Bottega</title>
      <META content='Pane "nero" &#232; qui' property='og:title'><meta property="og:title" content="Secondo">
      <meta name=description content="3 &gt; 2 > 1&nbsp;&euro;&#x1F35E;"><meta name="empty" content=""><meta charset="utf-8">`)
    expect(title).toBe('Forno & Bottega')
    expect(Object.fromEntries(values)).toEqual({ 'og:title': 'Pane "nero" è qui', description: '3 > 2 > 1 €🍞' })
  })

  it('are found after letters that grow in lowercase', () => {
    const { values, title } = pageMeta(`<!-- ${'İ'.repeat(40)} --><meta property="og:title" content="İstanbul"><title>Kapalı Çarşı</title>`)
    expect([values.get('og:title'), title]).toEqual(['İstanbul', 'Kapalı Çarşı'])
  })

  it('that never end take no time', () => {
    const started = performance.now()
    for (const piece of ['<meta "', '<meta ', '<meta a=', '<title', '&#1']) pageMeta(piece.repeat(Math.floor(2_000_000 / piece.length)))
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('reading the page of a link', () => {
  let directory: string
  let server: Server
  let port: number
  let ca: string
  let pages: Record<string, { status?: number, headers?: Record<string, string>, body?: string | Buffer, delayMs?: number }>
  const asked: Array<{ path: string, headers: Record<string, string | string[] | undefined> }> = []

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'link-preview-'))
    const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')]
    await command('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=bottega.example.com',
      '-addext', 'subjectAltName=DNS:bottega.example.com,DNS:inside.example.com', '-keyout', key, '-out', cert])
    ca = await readFile(cert, 'utf8')
    server = createServer({ key: await readFile(key), cert: ca }, (request, response) => {
      asked.push({ path: request.url!, headers: request.headers })
      const page = pages[request.url!] ?? { status: 404 }
      setTimeout(() => response.writeHead(page.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...page.headers }).end(page.body), page.delayMs ?? 0)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  beforeEach(() => {
    asked.length = 0
    pages = {}
  })
  afterAll(async () => {
    server?.closeAllConnections()
    await new Promise(resolve => server?.close(resolve))
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  // The local server stands in for public hosts; `inside.example.com` is one that leads to a private address.
  const reader = (over: Parameters<typeof createLinkPreviewReader>[0] = {}) => createLinkPreviewReader({ ca, anyPort: true,
    resolver: async host => [{ address: '127.0.0.1', family: 4 }, ...(host.startsWith('inside') ? [{ address: '10.0.0.5', family: 4 }] : [])], allowAddress: address => address === '127.0.0.1', ...over })
  const url = (path: string, host = 'bottega.example.com') => `https://${host}:${port}${path}`
  const head = (tags: string) => `<!doctype html><html><head>${tags}</head><body>`

  it('takes its title, description and picture, from where it was moved to', async () => {
    pages = { '/menu': { status: 301, headers: { location: '/menu/nuovo' } }, '/img/a.png': { headers: { 'content-type': 'image/png' }, body: png(1200, 630) },
      '/menu/nuovo': { body: head('<title>No</title><meta property="og:title" content="Il menù"><meta property="og:description" content="Da venerdì"><meta property="og:image" content="/img/a.png">') } }
    expect(await reader()(`http://bottega.example.com:${port}/menu#prezzi`)).toEqual({ title: 'Il menù', description: 'Da venerdì', image: { mimeType: 'image/png', width: 1200, height: 630, bytes: png(1200, 630) } })
    expect(asked.map(request => request.path)).toEqual(['/menu', '/menu/nuovo', '/img/a.png'])
    expect(asked[0]!.headers).toMatchObject({ 'user-agent': 'OpenAgency-Social-LinkPreview/1' })
    expect(asked[0]!.headers).not.toHaveProperty('authorization')
  })

  it('makes do with the title alone, in the page\'s own encoding, shortened when long', async () => {
    pages = { '/': { headers: { 'content-type': 'text/html; charset=iso-8859-1' }, body: Buffer.from(`<title>Caffè ${'a'.repeat(300)}</title>`, 'latin1') } }
    const preview = await reader()(url('/'))
    expect(preview).toEqual({ title: `Caffè ${'a'.repeat(183)}…`, description: '' })
  })

  it.each([
    ['is not an image', { body: '<html>' }], ['is too big', { body: png(1200, 630, 5 * 1024 * 1024 + 1) }], ['is missing', { status: 404 }],
  ])('leaves out a picture that %s', async (_, image) => {
    pages = { '/': { body: head('<title>Menù</title><meta property="og:image" content="/a.png">') }, '/a.png': image }
    expect(await reader()(url('/'))).toEqual({ title: 'Menù', description: '' })
  })

  it.each([
    ['gives an error', { status: 403, body: '<title>Just a moment...</title>' }], ['has no title', { body: head('') }], ['is a file', { headers: { 'content-type': 'application/pdf' }, body: '<title>x</title>' }],
    ['is slow', { delayMs: 1_000, body: '<title>x</title>' }], ['moves forever', { status: 302, headers: { location: '/' } }], ['moves to a file', { status: 302, headers: { location: 'file:///etc/passwd' } }],
  ])('gives nothing when the page %s', async (_, page) => {
    pages = { '/': page }
    expect(await reader({ timeoutMs: 400 })(url('/'))).toBeNull()
    expect(asked.length).toBeLessThanOrEqual(4)
  })

  it('never reaches a private address: typed, resolved, moved to or as the picture', async () => {
    const inside = url('/', 'inside.example.com')
    pages = { '/': { body: '<title>Segreto</title>' }, '/moves': { status: 302, headers: { location: inside } }, '/shows': { body: head(`<title>Menù</title><meta property="og:image" content="${inside}">`) } }
    expect(await reader()(inside)).toBeNull()
    expect(await reader()(url('/moves'))).toBeNull()
    expect(await reader()(url('/shows'))).toEqual({ title: 'Menù', description: '' })
    for (const typed of [`https://127.0.0.1:${port}/`, 'https://localhost/', 'https://user:pass@bottega.example.com/', 'ftp://bottega.example.com/']) expect(await reader()(typed)).toBeNull()
    // The usual port only.
    expect(await reader({ anyPort: false })(url('/'))).toBeNull()
    expect(asked.map(request => request.path)).toEqual(['/moves', '/shows'])
  })
})
