import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import type { FlowDocument } from './document.ts'
import { type FlowBoardRun, flowBoard, putFlow, startFlowRun } from './service.ts'

// Why: the work board places every task by the one run this read returns. A wrong scope shows another project's or
// tenant's runs on the board; a wrong order or a page that skips or repeats puts a task in the column of an older run
// or drops it, and nothing on the screen says so.

// Each run parks at its start, so it never needs a machine; the pull_request node after it names the round flow.
const DELIVER: FlowDocument = {
  key: 'deliver',
  start: 'hold',
  nodes: {
    hold: { kind: 'park', reason: 'held for {{input.repo}}', next: { resumed: 'pr' } },
    pr: { kind: 'pull_request', provider: 'github', repo: '{{input.repo}}', number: '1', flow: 'round' },
  },
}
const ROUND: FlowDocument = { key: 'round', start: 'hold', nodes: { hold: { kind: 'park', reason: 'round' } } }
const OTHER: FlowDocument = { key: 'other', start: 'hold', nodes: { hold: { kind: 'park', reason: 'other' } } }

async function project(ctx: Ctx, key: string, tasks: string[]) {
  await createProject(ctx, { key, name: key })
  for (const task of tasks) await addTask(ctx, { projectKey: key, key: task, title: task })
  for (const doc of [DELIVER, ROUND, OTHER]) await putFlow(ctx, key, doc)
}

const start = (ctx: Ctx, key: string, flow: string, task: string, repo = 'acme/app') =>
  startFlowRun(ctx, key, flow, { task, input: { repo } })

const brief = (runs: FlowBoardRun[]) => runs.map((r) => `${r.task}:${r.flow}:${r.input.repo}`)

test('the board answers each task once, by its newest run of the flow or its round flow, newest first, in pages', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await project(ctx, 'alpha', ['T-0001', 'T-0002', 'T-0003', 'T-0004'])
  await project(ctx, 'beta', ['T-0001'])
  const other = await t.newTenant()
  const otherCtx: Ctx = { db: t.db, tenantId: other.tenantId, actor: { id: other.human.id, kind: 'human' } }
  await project(otherCtx, 'alpha', ['T-0001'])

  const first = await start(ctx, 'alpha', 'deliver', 'T-0001', 'acme/old')
  await start(ctx, 'alpha', 'deliver', 'T-0002')
  await start(ctx, 'alpha', 'round', 'T-0001', 'acme/round')
  await start(ctx, 'alpha', 'other', 'T-0003')
  await start(ctx, 'alpha', 'deliver', 'T-0002', 'acme/web')
  // Newer than everything in alpha, but another project's and another tenant's.
  await start(ctx, 'beta', 'deliver', 'T-0001')
  await start(otherCtx, 'alpha', 'deliver', 'T-0001')

  const board = await flowBoard(ctx, 'alpha', 'deliver')
  assert.deepEqual(board.flows, ['deliver', 'round'])
  // T-0003 ran only another flow and T-0004 never ran: neither is on it.
  assert.deepEqual(brief(board.runs), ['T-0002:deliver:acme/web', 'T-0001:round:acme/round'])
  assert.equal(board.nextCursor, null)
  assert.ok(!board.runs.some((r) => r.id === first.id))
  assert.equal(board.runs[0].state, 'parked')

  const pages: string[] = []
  let cursor: string | undefined
  do {
    const page = await flowBoard(ctx, 'alpha', 'deliver', { limit: 1, cursor })
    assert.ok(page.runs.length <= 1)
    pages.push(...brief(page.runs))
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined)
  assert.deepEqual(pages, brief(board.runs))

  await assert.rejects(flowBoard(ctx, 'alpha', 'missing'), { code: 'DR201' })
})
