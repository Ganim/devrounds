import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { setProvider } from '../engines/hub/settings.ts'
import { MAX_WAV_BYTES } from '../engines/speech/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why: the transcribe route reads a raw body from the browser and spends a provider call on it, with a vault value.
// A wrong limit either lets anyone post megabytes to a paid API or refuses a real dictation; an agent token reaching
// it would spend the member's provider on a machine's behalf; a missing provider must say so before anything leaves.

const CANARY = 'dr-canary-speech-7b2e0c4f9a1d'
const tenantWide = { project: null, environment: 'default' }

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let fakeUrl: string
// What the fake provider APIs received.
const seen: { path: string; auth: string | undefined; body: Record<string, unknown> }[] = []

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, vault })
  await app.ready()
  fake = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>
      seen.push({ path: req.url ?? '', auth: req.headers.authorization ?? req.headers['x-api-key']?.toString(), body })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url?.endsWith('/v1/messages'))
        res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fix the login bug.' }] }))
      else res.end(JSON.stringify({ success: true, result: { text: ' uh fix the the login bug ' } }))
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

after(async () => {
  await app.close()
  fake.close()
})

/** A 16 kHz mono 16-bit WAV of `seconds` of silence, as the web encodes it. */
function wav(seconds: number): Buffer {
  const data = Math.round(seconds * 16_000) * 2
  const b = Buffer.alloc(44 + data)
  b.write('RIFF', 0, 'ascii')
  b.writeUInt32LE(36 + data, 4)
  b.write('WAVEfmt ', 8, 'ascii')
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(16_000, 24)
  b.writeUInt32LE(32_000, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36, 'ascii')
  b.writeUInt32LE(data, 40)
  return b
}

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const bearer = async (kind: 'human' | 'agent') => `Bearer ${await createToken(t.admin, tenant.tenantId, kind, kind)}`
  return { human, member: await bearer('human'), agent: await bearer('agent') }
}

// Both providers pointed at the fake APIs, with their keys in the vault and granted.
async function configure(human: Ctx) {
  await setSecret(human, vault, { name: 'cloudflare-ai-token', scope: tenantWide, value: CANARY })
  await grantSecret(human, 'cloudflare-ai-token', tenantWide, { provider: 'cloudflare-ai' })
  await setProvider(human, 'speech', 'cloudflare-ai', {
    config: { url: `${fakeUrl}/client/v4`, account_id: 'acct-1234' },
  })
  await setSecret(human, vault, { name: 'anthropic-api-key', scope: tenantWide, value: CANARY })
  await grantSecret(human, 'anthropic-api-key', tenantWide, { provider: 'anthropic-api' })
  await setProvider(human, 'speech', 'anthropic-api', { config: { url: fakeUrl } })
}

const post = (authorization: string | undefined, audio: Buffer, type = 'audio/wav') =>
  app.inject({
    method: 'POST',
    url: '/api/speech/transcribe',
    headers: { ...(authorization ? { authorization } : {}), 'content-type': type },
    payload: audio,
  })

test('an unconfigured tenant reads why the mic is off, and a recording is DR315 before anything leaves', async () => {
  const { member } = await setup()
  const status = await app.inject({ method: 'GET', url: '/api/speech', headers: { authorization: member } })
  assert.equal(status.statusCode, 200, status.body)
  const { transcribe, polish } = status.json()
  assert.equal(transcribe.provider, 'cloudflare-ai')
  assert.equal(transcribe.ready, false)
  assert.match(transcribe.reason, /account_id/)
  assert.equal(polish.ready, false)
  assert.match(polish.reason, /anthropic-api-key/)

  const before = seen.length
  const refused = await post(member, wav(2))
  assert.equal(refused.json().code, 'DR315', refused.body)
  assert.equal(seen.length, before)
})

test('only a human member may dictate, and the audio is checked before any provider call', async () => {
  const { human, member, agent } = await setup()
  await configure(human)
  const before = seen.length

  assert.equal((await post(undefined, wav(2))).json().code, 'DR401')
  assert.equal((await post(agent, wav(2))).json().code, 'DR453')
  const polishByAgent = await app.inject({
    method: 'POST',
    url: '/api/speech/polish',
    headers: { authorization: agent },
    payload: { text: 'hello' },
  })
  assert.equal(polishByAgent.json().code, 'DR453')

  // The browser's own container is refused: only the WAV the web encodes is read.
  assert.equal((await post(member, Buffer.from('not a wav'), 'audio/webm')).json().code, 'DR101')
  assert.equal((await post(member, Buffer.from('RIFF....WAVE'))).json().code, 'DR101')
  // 8 kHz is a WAV, but not the one the engine takes.
  const eightKhz = wav(2)
  eightKhz.writeUInt32LE(8000, 24)
  assert.equal((await post(member, eightKhz)).json().code, 'DR101')
  assert.equal((await post(member, wav(0.2))).json().code, 'DR101')
  // One byte over five minutes is refused unread.
  assert.equal((await post(member, Buffer.alloc(MAX_WAV_BYTES + 1))).json().code, 'DR101')
  const longText = await app.inject({
    method: 'POST',
    url: '/api/speech/polish',
    headers: { authorization: member },
    payload: { text: 'x'.repeat(20_001) },
  })
  assert.equal(longText.json().code, 'DR101')
  assert.equal(seen.length, before)
})

test('a configured tenant gets the text back; the key goes to the provider and nowhere else', async () => {
  const { human, member } = await setup()
  await configure(human)
  const before = seen.length

  const heard = await post(member, wav(1.5))
  assert.equal(heard.statusCode, 200, heard.body)
  assert.deepEqual(heard.json(), { text: 'uh fix the the login bug', provider: 'cloudflare-ai' })
  const call = seen[before]
  assert.equal(call.path, '/client/v4/accounts/acct-1234/ai/run/@cf/openai/whisper-large-v3-turbo')
  assert.equal(call.auth, `Bearer ${CANARY}`)
  assert.equal(Buffer.from(String(call.body.audio), 'base64').length, 44 + 1.5 * 32_000)
  // The voice picker's "N de M hoje": 1.5 s at 46.63 neurons a minute, rounded.
  const status = await app.inject({ method: 'GET', url: '/api/speech', headers: { authorization: member } })
  const cloud = status.json().transcribers.find((x: { provider: string }) => x.provider === 'cloudflare-ai')
  assert.deepEqual(cloud.usage, { used: 1, limit: 10_000 })

  const polished = await app.inject({
    method: 'POST',
    url: '/api/speech/polish',
    headers: { authorization: member },
    payload: { text: 'uh fix the the login bug' },
  })
  assert.equal(polished.statusCode, 200, polished.body)
  assert.deepEqual(polished.json(), { text: 'Fix the login bug.', provider: 'anthropic-api' })
  assert.equal(seen[before + 1].auth, CANARY)
  assert.ok(!heard.body.includes(CANARY) && !polished.body.includes(CANARY))
})
