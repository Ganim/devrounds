import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { before, test } from 'node:test'
import type { PushMessage } from '../notifications/web-push.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import type { AlertInput, Rule } from './rules.ts'
import { alertTick } from './service.ts'

// Why: the alert loop decides what reaches a phone. A baseline that pushes on deploy, a condition that pushes every
// 30 s, a device's mute ignored, a burst that is not folded into one summary, or a rule that fails to read and
// "resolves" what is still wrong all fail silently: nothing errors, people just stop trusting (or never get) the push.
// The rules here are fakes, so the policy is what is under test; the push service is the injected `send`.

let t: TestDb
before(async () => {
  t = await testDb()
})

const b64 = (n: number) => randomBytes(n).toString('base64url')

async function setup() {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: 'devrounds', name: 'DevRounds' })
  const device = async (label: string, prefs: unknown = null) =>
    (
      await t.admin
        .insertInto('push_subscriptions')
        .values({
          tenant_id: tenant.tenantId,
          member_id: tenant.human.id,
          endpoint: `https://push.example/${b64(8)}`,
          p256dh: b64(65),
          auth: b64(16),
          label,
          prefs: prefs === null ? null : JSON.stringify(prefs),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  const found: AlertInput[] = []
  let broken = false
  const rule: Rule = {
    rule: 'queue.stall',
    detect: async () => {
      if (broken) throw new Error('read failed')
      return [...found]
    },
  }
  const sent: { devices: string[]; message: PushMessage }[] = []
  let at = Date.UTC(2026, 11, 4, 15, 0)
  const tick = async () => {
    at += 60_000
    return alertTick(
      t.db,
      tenant.tenantId,
      async (_members, devices, message) => {
        sent.push({ devices: [...devices].sort(), message })
        return devices.size
      },
      at,
      [rule],
    )
  }
  const rows = () =>
    t.admin
      .selectFrom('alerts')
      .select(['key', 'notify', 'resolved_at'])
      .where('tenant_id', '=', tenant.tenantId)
      .orderBy('key')
      .execute()
  const stall = (key: string): AlertInput => ({
    rule: 'queue.stall',
    key,
    severity: 'high',
    title: `Fila ${key} sem andar`,
    body: null,
    url: '#fluxo/filas',
  })
  return {
    device,
    found,
    sent,
    tick,
    rows,
    stall,
    breakRule: (on: boolean) => {
      broken = on
    },
  }
}

test('the first tick is a baseline, a new alert pushes once, and it resolves when the condition goes', async () => {
  const s = await setup()
  const phone = await s.device('Android · Chrome')
  s.found.push(s.stall('old'))
  await s.tick()
  assert.equal(s.sent.length, 0, 'what already held on the first tick is not pushed')
  s.found.push(s.stall('new'))
  await s.tick()
  await s.tick()
  assert.deepEqual(
    s.sent.map((x) => [x.devices, x.message.title, x.message.tag]),
    [[[phone], 'Fila new sem andar', 'queue.stall:new']],
    'pushed once, not again while it holds',
  )
  s.found.splice(0, s.found.length, s.stall('new'))
  await s.tick()
  const rows = await s.rows()
  assert.deepEqual(
    rows.map((r) => [r.key, r.notify, r.resolved_at !== null]),
    [
      ['new', 'pushed', false],
      ['old', 'baseline', true],
    ],
  )
})

test('a rule that fails to read keeps its alerts open', async () => {
  const s = await setup()
  s.found.push(s.stall('a'))
  await s.tick()
  s.breakRule(true)
  const { errors } = await s.tick()
  assert.equal(errors.length, 1)
  assert.deepEqual(
    (await s.rows()).map((r) => r.resolved_at),
    [null],
  )
})

test("a device's preferences take it out of the audience; nobody taking it is muted", async () => {
  const s = await setup()
  const all = await s.device('Windows · Edge')
  await s.device('iPhone · Safari', { muted: ['queue.stall'] })
  await s.tick()
  s.found.push(s.stall('a'))
  await s.tick()
  assert.deepEqual(
    s.sent.map((x) => x.devices),
    [[all]],
  )
  const only = await setup()
  await only.device('iPhone · Safari', { muted: [], digestOnly: true })
  await only.tick()
  only.found.push(only.stall('a'))
  await only.tick()
  assert.deepEqual(only.sent, [])
  assert.deepEqual(
    (await only.rows()).map((r) => r.notify),
    ['muted'],
  )
})

test('three new alerts in one tick go as one summary push', async () => {
  const s = await setup()
  await s.device('Android · Chrome')
  await s.tick()
  s.found.push(s.stall('a'), s.stall('b'), s.stall('c'), s.stall('d'))
  await s.tick()
  assert.equal(s.sent.length, 1)
  assert.equal(s.sent[0]?.message.title, '4 alertas novos no motor')
  assert.equal(s.sent[0]?.message.body.split('\n').at(-1), 'e mais 1')
  assert.deepEqual(new Set((await s.rows()).map((r) => r.notify)), new Set(['summary']))
})

test('every real rule reads a project without failing', async () => {
  // Why: a rule that throws only logs a warning from the push loop, and its alerts never open.
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: 'devrounds', name: 'DevRounds' })
  const { errors } = await alertTick(t.db, tenant.tenantId, async () => 0)
  assert.deepEqual(errors, [])
})
