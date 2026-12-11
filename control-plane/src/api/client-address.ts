import type { IncomingHttpHeaders } from 'node:http'
import { isIP } from 'node:net'

// Who the client is when a TLS proxy sits in front (P6-T11). The chain is client -> Cloudflare -> Traefik -> serve, and
// only Cloudflare reaches Traefik, so Traefik is the one socket that may say who the client is, in the header
// Cloudflare sets (cf-connecting-ip). A request from any other socket is its own client: the header is data it chose.

export type ProxyTrust = {
  // Exact socket addresses of the proxy, canonical (canonicalAddress). Never a range.
  proxies: readonly string[]
  // The header that proxy fills with the client's address; null means Fastify's X-Forwarded-For handling decides.
  header: string | null
}

export const NO_PROXY: ProxyTrust = { proxies: [], header: null }

/** An IPv4-mapped IPv6 socket address (`::ffff:172.18.0.2`) is the IPv4 address; IPv6 compares in lower case. */
export function canonicalAddress(address: string): string {
  const lower = address.toLowerCase()
  return lower.startsWith('::ffff:') && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower
}

/**
 * The client address of a request that arrived on a socket with address `socket`: the proxy's header value when the
 * socket is a trusted proxy and the header holds exactly one IP address, otherwise the socket's own address.
 */
export function clientAddress(socket: string, headers: IncomingHttpHeaders, trust: ProxyTrust): string {
  const from = canonicalAddress(socket)
  if (trust.header === null || !trust.proxies.includes(from)) return from
  const value = headers[trust.header]
  // A list ("a, b") or a repeated header is not what the proxy writes: the proxy's own address keys the request.
  return typeof value === 'string' && isIP(value.trim()) !== 0 ? canonicalAddress(value.trim()) : from
}

const LOOPBACK = ['127.0.0.1', '::1']

/**
 * Whether the request's link to its client is encrypted, which decides if a run may carry secrets to the machine on
 * it (runs/dispatch.ts, DR373). A loopback socket counts: on one host the bytes never cross a network, and a machine
 * reaching serve through an SSH tunnel or cloudflared arrives that way. Otherwise only the trusted proxy may say so,
 * with `x-forwarded-proto: https`; the header from any other socket is data the client chose.
 */
export function secureLink(socket: string, headers: IncomingHttpHeaders, trust: ProxyTrust): boolean {
  const from = canonicalAddress(socket)
  if (LOOPBACK.includes(from)) return true
  return trust.proxies.includes(from) && headers['x-forwarded-proto'] === 'https'
}
