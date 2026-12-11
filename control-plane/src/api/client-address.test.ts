import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadServerConfig } from '../config.ts'
import { DevRoundsError } from '../errors/error.ts'
import { PING_MS } from '../executor/gateway.ts'
import { clientAddress, NO_PROXY, secureLink } from './client-address.ts'
import { HEARTBEAT_MS } from './live-routes.ts'

const trust = { proxies: ['172.18.0.2'], header: 'cf-connecting-ip' }
const BASE = { DEVROUNDS_DATABASE_URL: 'postgres://x', DEVROUNDS_KEK_FILE: 'kek' }
const config = (env: Record<string, string>) => loadServerConfig({ ...BASE, ...env }, 'no-such-file.json')
const refused = (err: unknown) => err instanceof DevRoundsError && err.code === 'DR502'

test('only the configured proxy socket may name the client; IPv4-mapped sockets match', () => {
  const headers = { 'cf-connecting-ip': '203.0.113.7' }
  assert.equal(clientAddress('172.18.0.2', headers, trust), '203.0.113.7')
  assert.equal(clientAddress('::ffff:172.18.0.2', headers, trust), '203.0.113.7')
  // Any other socket is its own client, whatever the header says.
  assert.equal(clientAddress('198.51.100.9', headers, trust), '198.51.100.9')
  assert.equal(clientAddress('172.18.0.2', headers, NO_PROXY), '172.18.0.2')
  // A header that is not exactly one address leaves the proxy as the key.
  assert.equal(clientAddress('172.18.0.2', { 'cf-connecting-ip': '1.1.1.1, 2.2.2.2' }, trust), '172.18.0.2')
  assert.equal(clientAddress('172.18.0.2', {}, trust), '172.18.0.2')
})

test('a link is secure on loopback or from the trusted proxy over https, never on a header from anyone else', () => {
  const https = { 'x-forwarded-proto': 'https' }
  assert.equal(secureLink('127.0.0.1', {}, NO_PROXY), true)
  assert.equal(secureLink('::1', {}, NO_PROXY), true)
  assert.equal(secureLink('::ffff:127.0.0.1', {}, NO_PROXY), true)
  assert.equal(secureLink('172.18.0.2', https, trust), true)
  assert.equal(secureLink('172.18.0.2', { 'x-forwarded-proto': 'http' }, trust), false)
  // Traefik's scheme for a WebSocket upgrade, which is how the executor socket arrives (seen at the P6-T01 cutover).
  assert.equal(secureLink('172.18.0.2', { 'x-forwarded-proto': 'wss' }, trust), true)
  assert.equal(secureLink('172.18.0.2', { 'x-forwarded-proto': 'ws' }, trust), false)
  assert.equal(secureLink('198.51.100.9', https, trust), false)
  assert.equal(secureLink('192.168.0.10', https, NO_PROXY), false)
  // A proxy on loopback is judged by its scheme, not by being loopback.
  const local = { proxies: ['127.0.0.1'], header: 'cf-connecting-ip' }
  assert.equal(secureLink('127.0.0.1', { 'x-forwarded-proto': 'http' }, local), false)
  assert.equal(secureLink('127.0.0.1', {}, local), false)
  assert.equal(secureLink('127.0.0.1', https, local), true)
  assert.equal(secureLink('::1', {}, local), true)
})

test('trustProxy is an exact address list: a range, a hostname or an unspecified address is refused', async () => {
  const ok = await config({ DEVROUNDS_TRUST_PROXY: '172.18.0.2', DEVROUNDS_CLIENT_IP_HEADER: 'cf-connecting-ip' })
  assert.deepEqual(ok.trustProxy, ['172.18.0.2'])
  assert.equal(ok.clientIpHeader, 'cf-connecting-ip')
  for (const bad of ['172.18.0.0/16', 'traefik', '0.0.0.0', '::', '']) {
    await assert.rejects(config({ DEVROUNDS_TRUST_PROXY: bad }), refused, bad)
  }
  // The header means nothing without a proxy to trust.
  await assert.rejects(config({ DEVROUNDS_CLIENT_IP_HEADER: 'cf-connecting-ip' }), refused)
  await assert.rejects(config({ DEVROUNDS_PUBLIC_URL: 'https://host/path' }), refused)
  assert.equal((await config({ DEVROUNDS_PUBLIC_URL: 'https://host.example' })).publicUrl, 'https://host.example')
})

// Cloudflare drops a proxied connection after 100 s without a byte; the event stream and the executor socket must
// write sooner, so a 10-minute idle session stays open (P6-T11 criterion 3).
test('the idle keep-alives sit well under Cloudflare 100 s idle timeout', () => {
  assert.ok(HEARTBEAT_MS < 100_000 / 2, String(HEARTBEAT_MS))
  assert.ok(PING_MS < 100_000 / 2, String(PING_MS))
})
