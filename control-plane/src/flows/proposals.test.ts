import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import type { FlowDocument } from './document.ts'
import { fluxoOverview } from './fluxo.ts'
import { fluxoProposal, fluxoProposals } from './fluxo-areas.ts'
import { decideProposal, recordProposal } from './proposals.ts'
import { getFlow, putFlow } from './service.ts'

// Why: an agent proposal changes a flow only through a person. An agent applying its own definition, a proposal
// applied twice, or an applied definition that never becomes the flow's version would change (or fail to change) what
// every later run does without anyone noticing.

const doc = (reason: string): FlowDocument => ({
  key: 'deliver',
  start: 'hold',
  nodes: { hold: { kind: 'park', reason } },
})

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (err: unknown) => (err instanceof DevRoundsError ? err.code : String(err)),
  )

test('an agent proposes a definition, only a person applies it, and it becomes the next version', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await putFlow(human, 'alpha', doc('v1'))

  const { id } = await recordProposal(agent, 'alpha', {
    kind: 'definition',
    title: 'Park with a clearer reason',
    body: { document: doc('v2') },
  })
  const note = await recordProposal(agent, 'alpha', { kind: 'note', title: 'Look at the gate', body: { text: 'x' } })
  assert.equal(await codeOf(recordProposal(agent, 'alpha', { kind: 'definition', title: 'bad', body: {} })), 'DR101')

  const listed = await fluxoProposals(human, 'alpha', 'open')
  assert.deepEqual(new Set(listed.proposals.map((p) => p.id)), new Set([id, note.id]))
  assert.equal((await fluxoOverview(human, 'alpha')).proposalsOpen, 2)

  assert.equal(await codeOf(decideProposal(agent, 'alpha', id, 'apply', undefined)), 'DR453')
  await decideProposal(human, 'alpha', id, 'apply', 'ok')
  assert.equal(await codeOf(decideProposal(human, 'alpha', id, 'dismiss', undefined)), 'DR365')
  const flow = await getFlow(human, 'alpha', 'deliver')
  assert.equal(flow.version, 2)
  const shown = await fluxoProposal(human, 'alpha', id)
  assert.deepEqual([shown.status, shown.agent, shown.decidedBy], ['applied', 'agent', 'human'])
})
