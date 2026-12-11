import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { Sessions } from '../executor/gateway.ts'
import type { CommandDone, ControlPlaneMessage } from '../executor/protocol.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

let t: TestDb
let app: ReturnType<typeof buildServer>
const sessions = new Sessions()

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, sessions })
  await app.ready()
})

after(() => app.close())

// A paired machine `build-01` whose session is a fake socket: `answer` decides the executor's CommandDone for each
// command it receives (undefined: no answer).
async function setup(
  features: string[],
  answer: (message: ControlPlaneMessage) => Omit<CommandDone, 'type' | 'id'> | undefined,
) {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const { code } = await createPairingCode(ctx, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '0.1.0' },
    '127.0.0.1',
  )
  const sent: ControlPlaneMessage[] = []
  const socket = {
    send: (text: string) => {
      const message = JSON.parse(text) as ControlPlaneMessage
      sent.push(message)
      const done = answer(message)
      if (done && 'id' in message) {
        queueMicrotask(() => sessions.commandDone(machineId, { type: 'CommandDone', id: message.id, ...done }))
      }
    },
    close() {},
  } as unknown as Parameters<Sessions['open']>[1]['socket']
  sessions.open(machineId, { tenantId: tenant.tenantId, socket, features, secure: true })
  const human = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const post = async (path: string, body?: Record<string, unknown>) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machines/build-01/${path}`,
      headers: { authorization: `Bearer ${human}` },
      ...(body === undefined ? {} : { payload: body }),
    })
    return { status: res.statusCode, body: res.json() }
  }
  return { machineId, sent, post }
}

test('Reiniciar sends Restart over the session and answers once the executor confirms; a refusal is DR361', async () => {
  // Why: the restart is never fired on a live machine, so this is the only proof the button reaches the executor and
  // that a refused hand-over (an upgrade already under way) reaches the person instead of a silent success.
  let refuse = false
  const s = await setup(['machine-commands'], () =>
    refuse ? { error: 'an upgrade is already under way (successor pid 4242)' } : {},
  )
  const ok = await s.post('restart')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { name: 'build-01', restarting: true })
  assert.equal(s.sent.at(-1)?.type, 'Restart')
  refuse = true
  const refused = await s.post('restart')
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, 'DR361')
  assert.match(refused.body.text, /upgrade is already under way/)
})

test('Otimizar returns what the executor ended, and an executor without the feature is DR360 before anything is sent', async () => {
  const s = await setup(['machine-commands', 'reclaim'], (message) =>
    message.type === 'Reclaim' ? { reclaim: { killed: [41020], skipped: [51880], freed_bytes: 412_000_000 } } : {},
  )
  const done = await s.post('reclaim', { pids: [41020, 51880] })
  assert.equal(done.status, 200)
  assert.deepEqual(done.body, { killed: [41020], skipped: [51880], freedBytes: 412_000_000 })
  assert.deepEqual((s.sent.at(-1) as { pids?: number[] }).pids, [41020, 51880])

  const old = await setup(['memory-categories'], () => ({}))
  const refused = await old.post('reclaim', { pids: [1] })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, 'DR360')
  assert.equal(old.sent.length, 0)
})
