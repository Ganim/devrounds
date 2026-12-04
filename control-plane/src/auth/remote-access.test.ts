import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { buildServer } from '../api/server.ts'
import { testDb } from '../test-support/db.ts'
import { AUDIT_FILE, parseAccessConfig, RemoteAccess, setKillSwitch } from './remote-access.ts'

// The only lock between the internet and the control plane once a tunnel points at it: a regression here is silent
// (requests just get through), so each refusal path is pinned against real RS256 tokens.

const home = await mkdtemp(join(tmpdir(), 'dr-remote-'))
after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' }
const NOW = Date.UTC(2026, 11, 4, 12)
const config = parseAccessConfig({
  teamDomain: 'team.cloudflareaccess.com',
  audience: 'aud-1',
  publicHosts: ['dr.example.com'],
  allowedEmails: ['me@example.com'],
})
assert.ok(config?.complete)

function token(claims: Record<string, unknown>, kid = 'k1'): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const head = `${part({ alg: 'RS256', kid })}.${part({
    iss: 'https://team.cloudflareaccess.com',
    aud: ['aud-1'],
    email: 'Me@example.com',
    exp: NOW / 1000 + 60,
    ...claims,
  })}`
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`
}

const access = new RemoteAccess({ config, home, clock: () => NOW, fetchJson: async () => ({ keys: [jwk] }) })

test('only the configured public host is gated', () => {
  assert.equal(access.isPublicHost('DR.example.com'), true)
  assert.equal(access.isPublicHost('devrounds.clickmax.localhost'), false)
  assert.equal(access.isPublicHost(undefined), false)
})

test('a valid Access token is admitted with its e-mail; anything else is DR405', async () => {
  assert.deepEqual(await access.admit(token({})), { ok: true, email: 'me@example.com' })
  const refused = { ok: false, code: 'DR405' }
  assert.deepEqual(await access.admit(undefined), refused)
  assert.deepEqual(await access.admit(token({ aud: ['other'] })), refused)
  assert.deepEqual(await access.admit(token({ exp: NOW / 1000 - 1 })), refused)
  assert.deepEqual(await access.admit(token({ email: 'intruder@example.com' })), refused)
  assert.deepEqual(await access.admit(token({ iss: 'https://evil.cloudflareaccess.com' })), refused)
  assert.deepEqual(await access.admit(token({}, 'unknown')), refused)
  const forged = token({}).replace(/\.[^.]+$/, `.${Buffer.from('x').toString('base64url')}`)
  assert.deepEqual(await access.admit(forged), refused)
})

test('an incomplete access block refuses even a valid token', async () => {
  const broken = parseAccessConfig({ publicHosts: ['dr.example.com'] })
  assert.ok(broken && !broken.complete)
  const locked = new RemoteAccess({ config: broken, home, clock: () => NOW, fetchJson: async () => ({ keys: [jwk] }) })
  assert.equal(locked.isPublicHost('dr.example.com'), true)
  assert.deepEqual(await locked.admit(token({})), { ok: false, code: 'DR405' })
})

test('the kill switch answers DR507 until it is switched back, without a restart', async () => {
  await setKillSwitch(home, true)
  assert.deepEqual(await access.admit(token({})), { ok: false, code: 'DR507' })
  await setKillSwitch(home, false)
  assert.equal((await access.admit(token({}))).ok, true)
})

test('the server gates the public host before any route, health included', async () => {
  const t = await testDb()
  const app = buildServer({ db: t.db, logger: false, remoteAccess: access })
  await app.ready()
  try {
    const local = await app.inject({ method: 'GET', url: '/api/health' })
    assert.equal(local.statusCode, 200)
    const bare = await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'dr.example.com' } })
    assert.equal(bare.statusCode, 403)
    assert.equal(bare.json().code, 'DR405')
    const signed = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'dr.example.com', 'cf-access-jwt-assertion': token({}) },
    })
    assert.equal(signed.statusCode, 200)
  } finally {
    await app.close()
  }
})

test('audit appends one JSON line per call', async () => {
  await access.audit('me@example.com', 'POST', '/api/x')
  await access.audit('me@example.com', 'STREAM', '/api/live')
  const lines = (await readFile(join(home, 'logs', AUDIT_FILE), 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.deepEqual(
    lines.map((l) => [l.email, l.method, l.path]),
    [
      ['me@example.com', 'POST', '/api/x'],
      ['me@example.com', 'STREAM', '/api/live'],
    ],
  )
})
