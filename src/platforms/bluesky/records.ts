import { createHash, randomInt } from 'node:crypto'

// Posts of a thread are written in one request, each naming the one before it
// by its content's hash (CID) and by its key: both are worked out here before
// anything is sent, as Bluesky's own app does.

const base32 = 'abcdefghijklmnopqrstuvwxyz234567'
/** The alphabet of record keys, in the order the keys sort. */
const sortable = '234567abcdefghijklmnopqrstuvwxyz'

function toBase32(bytes: Uint8Array) {
  let bits = 0
  let value = 0
  let text = ''
  for (const byte of bytes) {
    value = value << 8 | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += base32[value >> bits & 31]
    }
    value &= (1 << bits) - 1
  }
  return bits ? text + base32[value << 5 - bits & 31] : text
}

function fromBase32(text: string) {
  const bytes: number[] = []
  let bits = 0
  let value = 0
  for (const letter of text) {
    const index = base32.indexOf(letter)
    if (index < 0) throw new Error('Not a base32 content ID')
    value = value << 5 | index
    bits += 5
    if (bits < 8) continue
    bits -= 8
    bytes.push(value >> bits)
    value &= (1 << bits) - 1
  }
  return Buffer.from(bytes)
}

function head(type: number, size: number) {
  if (size < 24) return Buffer.from([type << 5 | size])
  if (size < 0x100) return Buffer.from([type << 5 | 24, size])
  if (size < 0x10000) return Buffer.from([type << 5 | 25, size >> 8, size & 255])
  const long = Buffer.alloc(size <= 0xffffffff ? 5 : 9)
  long[0] = type << 5 | (long.length === 5 ? 26 : 27)
  if (long.length === 5) long.writeUInt32BE(size, 1)
  else long.writeBigUInt64BE(BigInt(size), 1)
  return long
}

/** DAG-CBOR, the one way AT Protocol writes a record as bytes: no floats, keys by length and then by byte, links as tag 42. */
function encode(value: unknown): Buffer {
  if (value === null) return Buffer.from([0xf6])
  if (typeof value === 'boolean') return Buffer.from([value ? 0xf5 : 0xf4])
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value < 0 ? head(1, -1 - value) : head(0, value)
  if (typeof value === 'string') {
    const bytes = Buffer.from(value)
    return Buffer.concat([head(3, bytes.length), bytes])
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encode)])
  if (typeof value !== 'object') throw new Error(`A record cannot hold a ${typeof value} here`)
  const entries = Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [Buffer.from(key), item] as const)
  const [link] = entries
  if (entries.length === 1 && link![0].toString() === '$link') {
    if (typeof link![1] !== 'string' || !link![1].startsWith('b')) throw new Error('Not a content ID')
    const bytes = fromBase32(link![1].slice(1))
    return Buffer.concat([Buffer.from([0xd8, 42]), head(2, bytes.length + 1), Buffer.from([0]), bytes])
  }
  entries.sort(([a], [b]) => a.length - b.length || Buffer.compare(a, b))
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [head(3, key.length), key, encode(item)])])
}

/** The content ID Bluesky gives this record: CIDv1, DAG-CBOR, SHA-256. */
export function contentId(record: Record<string, unknown>) {
  const digest = createHash('sha256').update(encode(record)).digest()
  return `b${toBase32(Buffer.concat([Buffer.from([1, 0x71, 0x12, digest.length]), digest]))}`
}

function keyOf(value: bigint) {
  let text = ''
  for (let place = 60n; place >= 0n; place -= 5n) text += sortable[Number(value >> place & 31n)]
  return text
}

/** Keys for posts made together, in order: the microsecond, one apart, and a random writer's number. */
export function recordKeys(count: number, now = Date.now()) {
  const writer = BigInt(randomInt(1_024))
  return Array.from({ length: count }, (_, index) => keyOf(BigInt(now) * 1_000n + BigInt(index) << 10n | writer))
}

/** The key `recordKeys` gives the post `steps` after this one; null for a key of another shape. */
export function keyAfter(key: string, steps: number) {
  if (!/^[234567a-j][234567a-z]{12}$/.test(key)) return null
  let value = 0n
  for (const letter of key) value = value << 5n | BigInt(sortable.indexOf(letter))
  return keyOf(value + (BigInt(steps) << 10n))
}
