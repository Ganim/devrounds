import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { TEST_DATABASE_URL, type TestDb, testDb } from '../test-support/db.ts'
import { LiveHub, type LiveMessage } from './hub.ts'

// Why: NOTIFY is database-wide, so every tenant's events reach the one LISTEN of the process, and the hub's tenant
// filter is all that keeps them apart (P5 design §3 call 12). Real triggers, real LISTEN, a real HTTP stream.

let t: TestDb
let hub: LiveHub
let base: string
let close: () => Promise<void>

before(async () => {
  t = await testDb()
  hub = new LiveHub({ warn: () => {} })
  await hub.start(TEST_DATABASE_URL)
  const app = buildServer({ db: t.db, logger: false, live: hub })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  close = async () => {
    await app.close()
    await hub.stop()
  }
})

after(() => close())

async function tenantWithProject(projectKey: string) {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: projectKey })
  const token = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const pair = async (name: string) => {
    const { code } = await createPairingCode(ctx, name)
    const machine = await redeemPairingCode(
      t.db,
      new PairingLimiter(),
      code,
      { os: 'windows', version: '0.1.0' },
      '::1',
    )
    return machine.machineId
  }
  return { ctx, token, pair }
}

// The stream's messages as they arrive; `next(match)` resolves with every message up to the first that matches.
async function openStream(token: string, projectKey: string) {
  const abort = new AbortController()
  const response = await fetch(`${base}/api/projects/${projectKey}/live`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal,
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const seen: LiveMessage[] = []
  const next = async (match: (m: LiveMessage) => boolean): Promise<LiveMessage[]> => {
    for (;;) {
      const at = seen.findIndex(match)
      if (at >= 0) return seen.slice(0, at + 1)
      const { value, done } = await reader.read()
      if (done) throw new Error('stream ended')
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame.split('\n').find((line) => line.startsWith('data: '))
        if (data) seen.push(JSON.parse(data.slice('data: '.length)))
      }
    }
  }
  return { next, close: () => abort.abort() }
}

test("another tenant's writes never reach a tenant's live stream", async () => {
  const a = await tenantWithProject('live-a')
  const b = await tenantWithProject('live-b')
  const stream = await openStream(a.token, 'live-a')
  try {
    // B commits first: NOTIFYs arrive in commit order on the one LISTEN, so had B's reached A's stream it would be
    // there before A's own.
    const bMachine = await b.pair('b-01')
    await createProject(b.ctx, { key: 'live-b2', name: 'b2' })
    const aMachine = await a.pair('a-01')
    const messages = await stream.next((m) => m.key === aMachine)
    assert.deepEqual(messages, [{ topic: 'machine', key: aMachine }])
    assert.notEqual(bMachine, aMachine)
  } finally {
    stream.close()
  }
})

test("another tenant's project is not found, not refused", async () => {
  const a = await tenantWithProject('live-c')
  await tenantWithProject('live-d')
  const response = await fetch(`${base}/api/projects/live-d/live`, { headers: { authorization: `Bearer ${a.token}` } })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).code, 'DR201')
})
