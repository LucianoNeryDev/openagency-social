import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { BlockList, isIP, type LookupFunction } from 'node:net'

/**
 * Addresses that a request to a URL someone typed may never reach: loopback,
 * private and link-local networks, the shared CGNAT range, documentation and
 * benchmark ranges, multicast, and IPv6 forms that embed an IPv4 address
 * (mapped, NAT64, 6to4), so none of them can lead back inside. Two lists,
 * because a BlockList also matches IPv4 addresses against IPv6 rules, and
 * ::ffff:0:0/96 holds them all.
 */
const blockedV4 = new BlockList()
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blockedV4.addSubnet(network, prefix, 'ipv4')
const blockedV6 = new BlockList()
for (const [network, prefix] of [['::', 127], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) blockedV6.addSubnet(network, prefix, 'ipv6')

export function isPublicAddress(address: string) {
  const family = isIP(address)
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  if (family === 6) return !blockedV6.check(address, 'ipv6')
  return false
}

/**
 * Why a URL someone typed (a webhook's, a link's) may not be requested, or
 * null: HTTPS, a host name or public address, no credentials or fragment.
 * Where a host name resolves is checked by every request (`publicOnlyLookup`).
 */
export function publicUrlProblem(value: string): string | null {
  let url: URL
  try { url = new URL(value) } catch { return 'not a URL' }
  if (url.protocol !== 'https:') return 'must be HTTPS'
  if (url.username || url.password) return 'must not carry credentials'
  if (url.hash) return 'must not have a fragment'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isPublicAddress(host)) return 'must not point at a private address'
  if (!isIP(host) && (!host.includes('.') || /\.(localhost|local|internal|lan|home|arpa|ts\.net)$/i.test(host) || host.toLowerCase() === 'localhost')) {
    return 'must be a public host name'
  }
  return null
}

export class BlockedAddress extends Error {}

export type Resolver = (hostname: string) => Promise<LookupAddress[]>

export const systemResolver: Resolver = hostname => new Promise((resolve, reject) => {
  dnsLookup(hostname, { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses))
})

/** Resolves the host, then refuses the connection when any of its addresses is not public. */
export function publicOnlyLookup(resolver: Resolver, allowed: (address: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname).then(found => {
      const addresses = options.family ? found.filter(entry => entry.family === options.family) : found
      if (!addresses.length || addresses.some(entry => !allowed(entry.address))) {
        return callback(new BlockedAddress(`${hostname} resolves to a private address`), '', 0)
      }
      if (options.all) return (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, addresses)
      callback(null, addresses[0]!.address, addresses[0]!.family)
    }, (error: NodeJS.ErrnoException) => callback(error, '', 0))
  }
}
