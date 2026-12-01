import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FlowDocument } from '../flows/document.ts'
import { cancelFlowRun, putFlow, startFlowRun } from '../flows/service.ts'
import { testDb } from '../test-support/db.ts'
import { openWorkTask } from './findings.ts'
import type { Ctx } from './resolve.ts'
import { createProject } from './service.ts'
import {
  addAttachment,
  answerPlan,
  promoteTask,
  readAttachment,
  removeAttachment,
  triageBoard,
  triageItem,
  writePlan,
} from './triage.ts'

// Why: triage is where an idea becomes work. A promote that starts nothing, or starts task-to-pr past requires_link,
// sends work nowhere or without its issue; an answer that starts no triage turn (or one without the repository it
// ran in) leaves the person waiting on a triager that never reads it; an agent that can answer or promote decides
// in a person's place; another tenant's plan or file on the board leaks it. None of it fails loudly: the board just
// shows a card that never moves, or one it should not.

const projectKey = 'app'

// The triager is faked: the test writes its plan through an agent member's ctx, as `devrounds triage plan` would.
// A turn waits an hour before its park, so it is running (one live turn per task, DR314) until cancelled; the park's
// reason reads the input, so the turn's input is a document input the next turn must get again.
const TRIAGE: FlowDocument = {
  key: 'triage',
  start: 'think',
  nodes: {
    think: { kind: 'wait', duration_s: 3600, next: { done: 'note' } },
    note: { kind: 'park', reason: 'triaged in {{input.repo}}' },
  },
}
// Parks at its start, so promote needs no machine; it needs a linear issue, as Clickmax's task-to-pr does.
const DELIVERY: FlowDocument = {
  key: 'task-to-pr',
  requires_link: 'linear',
  start: 'hold',
  nodes: { hold: { kind: 'park', reason: 'delivering {{task.link.linear}} in {{input.repo}}' } },
}

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: projectKey, name: 'App' })
  for (const doc of [TRIAGE, DELIVERY]) await putFlow(human, projectKey, doc)
  const { key } = await openWorkTask(human, projectKey, { title: 'dark mode on the login page', itemKind: 'idea' })
  return { t, human, agent, key }
}

test('an answer starts the next triage turn with the input of the one before, once per version', async () => {
  const { human, agent, key } = await setup()
  const first = await startFlowRun(human, projectKey, 'triage', { task: key, input: { repo: 'C:\\src\\app' } })
  await writePlan(agent, projectKey, key, { body: 'Add a theme toggle.', questions: ['Persist per user?', 'Scope?'] })

  // The turn that wrote the plan is still running: the answers wait with it, nothing is kept (DR314).
  await assert.rejects(
    answerPlan(human, projectKey, key, 1, { answers: ['yes', 'login only'] }),
    (err: { code?: string }) => err.code === 'DR314',
  )
  assert.equal((await triageItem(human, projectKey, key)).plans[0].answers, null)
  await cancelFlowRun(human, projectKey, first.id)

  await assert.rejects(answerPlan(agent, projectKey, key, 1, { answers: ['yes', 'login only'] }), { code: 'DR453' })
  const answered = await answerPlan(human, projectKey, key, 1, { answers: ['yes', 'login only'] })
  assert.deepEqual(answered.plan.answers, ['yes', 'login only'])
  assert.ok(answered.run)
  assert.equal(answered.run.flow, 'triage')
  assert.equal(answered.run.state, 'running')
  assert.equal(answered.run.input.repo, 'C:\\src\\app')

  await assert.rejects(answerPlan(human, projectKey, key, 1, { answers: ['no', 'all'] }), { code: 'DR326' })
  await cancelFlowRun(human, projectKey, answered.run.id)
  await writePlan(agent, projectKey, key, { body: 'Toggle in the header, stored per user.', questions: ['Icon?'] })
  // Only the newest version takes answers.
  await assert.rejects(answerPlan(human, projectKey, key, 1, { answers: ['no', 'all'] }), { code: 'DR326' })
  const item = await triageItem(human, projectKey, key)
  assert.deepEqual(
    item.plans.map((p) => [p.version, p.writtenByKind]),
    [
      [2, 'agent'],
      [1, 'agent'],
    ],
  )
})

test('promote accepts the plan and starts task-to-pr, never past requires_link, and only for a person', async () => {
  const { human, agent, key } = await setup()
  await writePlan(agent, projectKey, key, { body: 'Add a theme toggle.' })
  const input = { repo: 'acme/app' }

  await assert.rejects(promoteTask(agent, projectKey, key, { input }), { code: 'DR453' })
  // No linear link: refused, and the plan stays unaccepted (one transaction).
  await assert.rejects(promoteTask(human, projectKey, key, { input }), { code: 'DR322' })
  let item = await triageItem(human, projectKey, key)
  assert.equal(item.plans[0].acceptedBy, null)

  const promoted = await promoteTask(human, projectKey, key, { input, link: { kind: 'linear', ref: 'FLOWS-9' } })
  assert.equal(promoted.run.flow, 'task-to-pr')
  assert.equal(promoted.run.task, key)
  assert.equal(promoted.run.reason, 'delivering FLOWS-9 in acme/app')
  // Views name members by name.
  assert.equal(promoted.plan?.acceptedBy, 'human')
  item = await triageItem(human, projectKey, key)
  assert.equal(item.plans[0].acceptedBy, 'human')
})

test('another tenant sees none of a task triage, and only a person removes a file', async () => {
  const { t, human, agent, key } = await setup()
  await writePlan(agent, projectKey, key, { body: 'Add a theme toggle.', questions: ['Scope?'] })
  const file = await addAttachment(agent, projectKey, key, {
    name: 'login.png',
    mediaType: 'image/png',
    content: Buffer.from('not really a png').toString('base64'),
  })

  const other = await t.newTenant()
  const stranger: Ctx = { db: t.db, tenantId: other.tenantId, actor: { id: other.human.id, kind: 'human' } }
  await createProject(stranger, { key: projectKey, name: 'App' })
  await assert.rejects(triageItem(stranger, projectKey, key), { code: 'DR201' })
  await assert.rejects(readAttachment(stranger, projectKey, key, file.id), { code: 'DR201' })
  await assert.rejects(answerPlan(stranger, projectKey, key, 1, { answers: ['all'] }), { code: 'DR201' })
  await assert.rejects(promoteTask(stranger, projectKey, key, {}), { code: 'DR201' })
  assert.deepEqual((await triageBoard(stranger, projectKey)).items, [])
  assert.deepEqual(
    (await triageBoard(human, projectKey)).items.map((s) => [s.task, s.itemKind, s.attachments]),
    [[key, 'idea', 1]],
  )

  await assert.rejects(removeAttachment(agent, projectKey, key, file.id), { code: 'DR453' })
  assert.equal((await readAttachment(human, projectKey, key, file.id)).content.toString(), 'not really a png')
  await removeAttachment(human, projectKey, key, file.id)
  assert.deepEqual((await triageItem(human, projectKey, key)).attachments, [])
})
