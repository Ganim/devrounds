import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { putQueue, setQueuePaused } from '../queues/service.ts'
import { testDb } from '../test-support/db.ts'
import type { FlowDocument } from './document.ts'
import { esteiraFlow, esteiraFlows } from './esteira.ts'
import { fluxoDigest, fluxoFlowStats, fluxoOverview, fluxoRun, fluxoRunStats, fluxoRuns } from './fluxo.ts'
import {
  fluxoActivity,
  fluxoAgents,
  fluxoAlerts,
  fluxoFlowDefinition,
  fluxoProposal,
  fluxoProposals,
  fluxoQueue,
  fluxoQueues,
  setAgentHeld,
  setAlertsPaused,
} from './fluxo-areas.ts'
import { putFlow, startFlowRun } from './service.ts'

// Why: "Precisam de você" is the Fluxo home's first list. A parked run a newer run of its task and flow took over must
// leave it (else the person acts on history), its detail must name the run that took over, and another project's parked
// run must never show; none of it fails loudly. The other reads ride along so a broken query shows here, not live.

// Parks at its start: no machine needed.
const DELIVER: FlowDocument = {
  key: 'deliver',
  start: 'hold',
  nodes: { hold: { kind: 'park', reason: 'needs a person' } },
}

test('Fluxo lists the parked runs still waiting on a person, newest of their task and flow only, and their detail', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  for (const key of ['alpha', 'beta']) {
    await createProject(ctx, { key, name: key })
    for (const task of ['T-0001', 'T-0002']) await addTask(ctx, { projectKey: key, key: task, title: task })
    await putFlow(ctx, key, DELIVER)
  }
  const old = await startFlowRun(ctx, 'alpha', 'deliver', { task: 'T-0001', input: {} })
  const newer = await startFlowRun(ctx, 'alpha', 'deliver', { task: 'T-0001', input: {} })
  const other = await startFlowRun(ctx, 'alpha', 'deliver', { task: 'T-0002', input: {} })
  await startFlowRun(ctx, 'beta', 'deliver', { task: 'T-0001', input: {} })

  const overview = await fluxoOverview(ctx, 'alpha')
  assert.deepEqual(new Set(overview.attention.map((r) => r.id)), new Set([newer.id, other.id]))
  assert.deepEqual(overview.attention[0]?.input, { tag: overview.attention[0]?.input.tag })
  assert.equal(overview.attention[0]?.error, 'needs a person')
  assert.equal(overview.dispatchPaused, null)
  assert.deepEqual(
    (await fluxoRuns(ctx, 'alpha', 'parked,needs_attention')).runs.map((r) => r.id).sort(),
    [newer.id, other.id].sort(),
  )
  assert.equal((await fluxoRuns(ctx, 'alpha')).runs.length, 3)

  const detail = await fluxoRun(ctx, 'alpha', old.id)
  assert.deepEqual(detail.supersededBy, { id: newer.id, status: 'parked' })
  assert.deepEqual(
    detail.steps.map((s) => [s.node, s.type, s.status]),
    [['hold', 'park', 'failed']],
  )
  assert.equal(detail.run.actor, 'human')
  assert.equal((await fluxoRun(ctx, 'alpha', newer.id)).supersededBy, null)
  await assert.rejects(fluxoRun(ctx, 'beta', old.id), { code: 'DR201' })

  assert.deepEqual((await fluxoRunStats(ctx, 'alpha', old.id)).jobs, [])
  const stats = await fluxoFlowStats(ctx, 'alpha', 'deliver', 14)
  assert.equal(stats.total, 3)
  assert.equal(stats.perDay.length, 14)
  assert.equal(stats.perDay.at(-1)?.counts.parked, 3)
  assert.equal((await fluxoDigest(ctx, 'alpha')).digest.totals.parked, 3)

  // The areas (P5-T110, P5-T84): a paused queue reads paused with no items, an unknown queue or agent is DR201.
  await putQueue(ctx, 'alpha', { key: 'executor' })
  await setQueuePaused(ctx, 'alpha', 'executor', true)
  const queues = await fluxoQueues(ctx, 'alpha')
  assert.deepEqual(
    queues.queues.find((q) => q.queue === 'executor'),
    { queue: 'executor', state: 'paused', counts: { queued: 0, parked: 0 }, active: 0, alerts: [] },
  )
  assert.deepEqual((await fluxoQueue(ctx, 'alpha', 'executor')).items, [])
  await assert.rejects(fluxoQueue(ctx, 'beta', 'executor'), { code: 'DR201' })
  assert.deepEqual((await fluxoAgents(ctx, 'alpha')).agents, [])
  await assert.rejects(setAgentHeld(ctx, 'alpha', 'nobody', true), { code: 'DR201' })
  assert.deepEqual(await fluxoProposals(ctx, 'alpha', 'all'), { proposals: [] })
  await assert.rejects(fluxoProposal(ctx, 'alpha', '1'), { code: 'DR201' })
  await assert.rejects(setAlertsPaused(ctx, 'alpha', true, ' '), { code: 'DR104' })
  await setAlertsPaused(ctx, 'alpha', true, 'deploy')
  assert.equal((await fluxoAlerts(ctx, 'alpha')).paused?.reason, 'deploy')
  assert.equal((await fluxoAlerts(ctx, 'beta')).paused, null)
  await setAlertsPaused(ctx, 'alpha', false, undefined)
  assert.equal((await fluxoAlerts(ctx, 'alpha')).paused, null)
  assert.deepEqual((await fluxoActivity(ctx, 'alpha')).audit, [])
  // The definition (P5-T82): the flow's runs of this project only, who started them; an unknown flow is DR201.
  const def = await fluxoFlowDefinition(ctx, 'alpha', 'deliver')
  assert.equal(def.recent.length, 3)
  assert.deepEqual(def.byActor, { human: 3 })
  // F-0062: a park node's runs read "parked"; no job failed, so no failure class; no PR was linked.
  assert.deepEqual(def.outcomes, { parked: 3 })
  assert.deepEqual(def.failureClasses, {})
  assert.equal(def.recent[0]?.pr, null)
  assert.equal(def.definition?.start !== undefined, true)
  await assert.rejects(fluxoFlowDefinition(ctx, 'alpha', 'nobody'), { code: 'DR201' })
  // The Esteira (P5-T114): the graph of the latest version, this project's runs, a run's park lit on its node.
  const esteira = await esteiraFlow(ctx, 'alpha', 'deliver', newer.id)
  assert.deepEqual(
    esteira.graph.nodes.map((n) => [n.id, n.family, n.start]),
    [['hold', 'park', true]],
  )
  assert.equal(esteira.runs.length, 3)
  assert.equal(esteira.run?.overlay.nodes.hold?.status, 'failed')
  assert.deepEqual(
    (await esteiraFlows(ctx, 'alpha')).flows.map((f) => [f.name, f.nodes]),
    [['deliver', 1]],
  )
  await assert.rejects(esteiraFlow(ctx, 'alpha', 'nobody', null), { code: 'DR201' })
})
