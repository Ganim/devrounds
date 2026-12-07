import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { HubIo, ProviderRequest } from '../../engines/hub/contract.ts'
import { httpFor } from '../../engines/hub/http.ts'
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  appManifest,
  grantedPermissions,
  installationToken,
  PRIVATE_KEY_SECRET,
} from './app.ts'

// The App's whole grant, as P4 design §2.G 34 lists it. Changing APP_PERMISSIONS or APP_EVENTS must change this test
// in the same reviewed diff (T17 adds `actions: write` that way).
const DESIGN_PERMISSIONS = {
  metadata: 'read',
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
}
const DESIGN_EVENTS = [
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_suite',
  'check_run',
  'push',
]

test('the App manifest asks for exactly the design permissions and events', () => {
  const manifest = appManifest({ name: 'DevRounds', url: 'https://example.test', webhookUrl: 'https://relay.test/h' })
  assert.deepEqual(manifest.default_permissions, DESIGN_PERMISSIONS)
  assert.deepEqual([...manifest.default_events].sort(), [...DESIGN_EVENTS].sort())
  assert.deepEqual({ ...APP_PERMISSIONS }, DESIGN_PERMISSIONS)
  assert.deepEqual([...APP_EVENTS].sort(), [...DESIGN_EVENTS].sort())
  assert.equal(manifest.hook_attributes.url, 'https://relay.test/h')
  assert.equal(manifest.public, false)
})

test('a token asks only for what the installation holds, so a permission added to the App later cannot fail it (F-0106)', () => {
  // Installed before contents:write joined the manifest, with two extras the manifest never asked for.
  const held = { ...DESIGN_PERMISSIONS, contents: 'read', actions: 'write', deployments: 'write' }
  assert.deepEqual(grantedPermissions(held), { ...DESIGN_PERMISSIONS, contents: 'read' })
  const { metadata: _dropped, ...withoutMetadata } = held
  assert.equal('metadata' in grantedPermissions(withoutMetadata), false)
  assert.deepEqual(grantedPermissions(undefined), DESIGN_PERMISSIONS)
})

test('an installation token is minted for one repository with only the manifest permissions, signed by the App', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const seen: { method: string; url: string; authorization: string; body: string }[] = []
  const api = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization ?? '', body })
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          req.method === 'POST' ? { token: 'ghs_fake', expires_at: '2099-01-01T00:00:00Z' } : { id: 4242 },
        ),
      )
    })
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  try {
    const log: ProviderRequest[] = []
    const failure = (reason: string): never => assert.fail(reason)
    const io: HubIo = {
      config: { url: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, app_id: '77' },
      secret: async (name) => (name === PRIVATE_KEY_SECRET ? pem : assert.fail(name)),
      http: httpFor(log, failure),
      failure,
    }
    assert.equal(await installationToken(io, 'acme/app'), 'ghs_fake')
    // Cached: a second ask for the same repository sends nothing.
    assert.equal(await installationToken(io, 'acme/app'), 'ghs_fake')
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      ['GET /repos/acme/app/installation', 'POST /app/installations/4242/access_tokens'],
    )
    assert.deepEqual(JSON.parse(seen[1].body), { repositories: ['app'], permissions: DESIGN_PERMISSIONS })
    const jwt = seen[0].authorization.replace(/^Bearer /, '')
    const [header, payload, signature] = jwt.split('.')
    assert.ok(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        createPublicKey(publicKey.export({ type: 'spki', format: 'pem' })),
        Buffer.from(signature, 'base64url'),
      ),
    )
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iss: string; exp: number; iat: number }
    assert.equal(claims.iss, '77')
    assert.ok(claims.exp - claims.iat <= 600)
  } finally {
    api.close()
  }
})
