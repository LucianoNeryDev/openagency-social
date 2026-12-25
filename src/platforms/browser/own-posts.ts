import type { BrowserPlatform } from '../../db/schema.js'

// What the address of a post on a website says by itself: whose it is, and
// when it was made. Post IDs on these sites begin with their time.

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
/** The number behind a Threads post's code: its address says the code, a sent reply names the number. */
export const mediaNumber = (code: string) => /^[A-Za-z0-9_-]{1,12}$/.test(code)
  ? Array.from(code).reduce((number, letter) => number * 64n + BigInt(alphabet.indexOf(letter)), 0n).toString() : null

/** The code of a post's number: the reverse of `mediaNumber`. */
export function codeOf(number: string) {
  let rest = /^\d{1,20}$/.test(number) ? BigInt(number) : 0n
  let code = ''
  for (; rest > 0n; rest /= 64n) code = alphabet[Number(rest % 64n)]! + code
  return code || '-'
}

interface PostAddress {
  /** The owner's handle, as the address names it; null where it names nobody. */
  owner: RegExp | null
  /** Milliseconds; null for an ID that is not one of the site's. */
  writtenAt(id: string): number | null
}

const digits = (id: string) => /^\d{6,25}$/.test(id) ? BigInt(id) : null

/** The sites whose post IDs hold their time. Pinterest's and Reddit's do not. */
export const postAddresses = {
  tiktok: { owner: /\/@([^/?#]+)\/(?:video|photo)\/\d/, writtenAt: (id) => {
    const number = digits(id)
    return number === null ? null : Number(number >> 32n) * 1_000
  } },
  x: { owner: /\/([^/?#]+)\/status\/\d/, writtenAt: (id) => {
    const number = digits(id)
    return number === null ? null : Number(number >> 22n) + 1_288_834_974_657
  } },
  // Instagram's IDs: milliseconds since August 2011.
  threads: { owner: /\/@([^/?#]+)\/post\//, writtenAt: (code) => {
    const number = mediaNumber(code)
    return number === null ? null : Number(BigInt(number) >> 23n) + 1_314_220_021_721
  } },
  // The number of a URN (`urn:li:activity:N`), 19 digits.
  linkedin: { owner: null, writtenAt: (urn) => {
    const number = urn.match(/:(\d{19})$/)?.[1]
    return number ? Number(BigInt(number) >> 22n) : null
  } },
} satisfies Partial<Record<BrowserPlatform, PostAddress>>

export const postAddress = (platform: string): PostAddress | null => platform in postAddresses ? postAddresses[platform as keyof typeof postAddresses] : null

/**
 * Whether a post listed on the account's page is the account's: the page also
 * shows what it reposted. True where the address does not name the owner.
 */
export function ownPost(platform: string, handle: string, url: string | null) {
  const owner = postAddress(platform)?.owner
  return !owner || url?.match(owner)?.[1]?.toLowerCase() === handle.replace(/^@/, '').toLowerCase()
}
