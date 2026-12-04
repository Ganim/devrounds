import assert from 'node:assert/strict'
import { test } from 'node:test'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import { deliveryReport } from './delivery.ts'
import { saveGoals } from './goals.ts'

// Why: the Métricas screen reads every number from this report. A lead time from the wrong start, a round counted on
// the wrong pull request, spend summed over another tenant's runs, or a saved goal not applied would show figures that
// look plausible and that nobody can check by eye.

const projectKey = 'devrounds'
const HOUR = 3_600_000
// 2026-11-10 00:00 to 2026-11-12 00:00 in America/Sao_Paulo (UTC-3).
const SINCE = Date.parse('2026-11-10T03:00:00Z')
const UNTIL = Date.parse('2026-11-12T03:00:00Z')
const at = (iso: string) => new Date(iso)

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  await t.admin
    .updateTable('tenants')
    .set({ timezone: 'America/Sao_Paulo' })
    .where('id', '=', tenant.tenantId)
    .execute()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, { key: 'fix', command: { program: 'node', args: ['fix'] } })
  const project = await t.admin
    .selectFrom('projects')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .executeTakeFirstOrThrow()
  const flow = await t.admin
    .insertInto('flows')
    .values({
      tenant_id: tenant.tenantId,
      project_id: project.id,
      key: 'task-to-pr',
      version: 1,
      document: JSON.stringify({}),
      document_sha: '0'.repeat(64),
      created_by: tenant.human.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  let number = 0

  /** A task whose flow runs start at `runs`, its pull request opened, ready and merged at those times, and the cost of one run. */
  const pr = async (o: { runs: string[]; opened: string; ready?: string; merged?: string; cost?: number }) => {
    number++
    const key = `P1-T${number}`
    const task = await t.admin
      .insertInto('tasks')
      .values({ tenant_id: tenant.tenantId, project_id: project.id, key, title: key, state: 'done' })
      .returning('id')
      .executeTakeFirstOrThrow()
    await t.admin
      .insertInto('pull_requests')
      .values({
        tenant_id: tenant.tenantId,
        project_id: project.id,
        provider: 'host',
        repo: 'o/r',
        number,
        task_id: task.id,
        state: o.merged ? 'merged' : 'open',
        last_event_at: at(o.opened),
        opened_at: at(o.opened),
        ready_at: o.ready ? at(o.ready) : null,
        merged_at: o.merged ? at(o.merged) : null,
      })
      .execute()
    for (const start of o.runs) {
      await t.admin
        .insertInto('flow_runs')
        .values({
          tenant_id: tenant.tenantId,
          project_id: project.id,
          flow_id: flow.id,
          flow_key: 'task-to-pr',
          task_id: task.id,
          state: 'done',
          created_by: tenant.human.id,
          started_at: at(start),
          ended_at: at(start),
        })
        .execute()
    }
    if (o.cost !== undefined) {
      const queued = await enqueueRun(ctx, { projectKey, jobTypeKey: 'fix', cwd: 'C:\\work', taskKey: key })
      await t.admin
        .updateTable('runs')
        .set({ state: 'finished', queued_at: at(o.opened), finished_at: at(o.opened), cost_usd: String(o.cost) })
        .where('id', '=', queued.id)
        .execute()
    }
  }
  /** A pull request no task links, as the code host opened it (P5-T75). */
  const hostPr = async (o: {
    title: string
    headRef: string
    opened: string
    merged: string
    firstAt?: string
    firstCommitAt?: string
  }) => {
    number++
    await t.admin
      .insertInto('pull_requests')
      .values({
        tenant_id: tenant.tenantId,
        project_id: project.id,
        provider: 'host',
        repo: 'o/r',
        number,
        title: o.title,
        head_ref: o.headRef,
        state: 'merged',
        last_event_at: at(o.opened),
        opened_at: at(o.opened),
        merged_at: at(o.merged),
        ...(o.firstAt ? { review_detail: JSON.stringify({ firstAt: o.firstAt }) } : {}),
        ...(o.firstCommitAt ? { first_commit_at: at(o.firstCommitAt) } : {}),
      })
      .execute()
    return number
  }
  /** A row the cx-env import wrote (stats/import-cx-env.ts): a round of `o/r#pr` or a start of work on `tag`. */
  const cxHistory = async (sourceId: string, h: { round?: number; start?: string; at: string }) => {
    await t.admin
      .insertInto('imported_history')
      .values({
        tenant_id: tenant.tenantId,
        project_id: project.id,
        source: 'cx-env',
        source_id: sourceId,
        kind: h.round === undefined ? 'card_start' : 'round',
        tag: h.start ?? null,
        repo: h.round === undefined ? null : 'o/r',
        pr: h.round ?? null,
        at: at(h.at),
      })
      .execute()
  }
  /** A task brought from Linear (its title opens with the TAG) and its flow runs. */
  const linearTask = async (key: string, title: string, runs: string[]) => {
    const task = await t.admin
      .insertInto('tasks')
      .values({ tenant_id: tenant.tenantId, project_id: project.id, key, title, state: 'done' })
      .returning('id')
      .executeTakeFirstOrThrow()
    for (const start of runs) {
      await t.admin
        .insertInto('flow_runs')
        .values({
          tenant_id: tenant.tenantId,
          project_id: project.id,
          flow_id: flow.id,
          flow_key: 'task-to-pr',
          task_id: task.id,
          state: 'done',
          created_by: tenant.human.id,
          started_at: at(start),
          ended_at: at(start),
        })
        .execute()
    }
  }
  return { ctx, pr, hostPr, linearTask, cxHistory }
}

test('a period reads card → merge from the first flow run, rounds after it, spend and the goals', async () => {
  const { ctx, pr } = await setup()
  // Card at 10:00Z, PR at 12:00Z, ready at 13:00Z, merged at 14:00Z, a second run (a round) at 12:30Z, $0.5 spent.
  await pr({
    runs: ['2026-11-10T10:00:00Z', '2026-11-10T12:30:00Z'],
    opened: '2026-11-10T12:00:00Z',
    ready: '2026-11-10T13:00:00Z',
    merged: '2026-11-10T14:00:00Z',
    cost: 0.5,
  })
  // Merged with no round: card 6 h before the merge.
  await pr({ runs: ['2026-11-11T10:00:00Z'], opened: '2026-11-11T12:00:00Z', merged: '2026-11-11T16:00:00Z' })
  // Still open at the end.
  await pr({ runs: ['2026-11-11T11:00:00Z'], opened: '2026-11-11T13:00:00Z' })
  // Another tenant's merged pull request in the same days never counts.
  const other = await setup()
  await other.pr({ runs: ['2026-11-10T10:00:00Z'], opened: '2026-11-10T11:00:00Z', merged: '2026-11-10T12:00:00Z' })
  await saveGoals(ctx, projectKey, { cardToMergeP50: 5 * HOUR })

  const r = await deliveryReport(ctx, projectKey, { since: SINCE, until: UNTIL })
  assert.deepEqual(
    { opened: r.prs.opened, merged: r.prs.merged, open: r.prs.open, worked: r.tasks.worked },
    { opened: 3, merged: 2, open: 1, worked: 3 },
  )
  assert.deepEqual(r.leadTime.cardToMerge, { n: 2, avg: 5 * HOUR, p50: 4 * HOUR, p90: 6 * HOUR })
  assert.equal(r.leadTime.prToReady.p50, HOUR)
  assert.deepEqual(
    { rounds: r.kpis.rounds, firstPass: r.kpis.firstPassRate, usd: r.spend.usd, perMerged: r.spend.perMergedPr },
    { rounds: 1, firstPass: 0.5, usd: 0.5, perMerged: 0.25 },
  )
  assert.deepEqual(
    r.perDay.map((d) => [d.day, d.merged, d.cycleP50]),
    [
      ['2026-11-10', 1, 4 * HOUR],
      ['2026-11-11', 1, 6 * HOUR],
    ],
  )
  const goal = r.goals.find((g) => g.key === 'cardToMergeP50')
  assert.deepEqual(
    { target: goal?.target, isDefault: goal?.isDefault, value: goal?.value, status: goal?.status },
    { target: 5 * HOUR, isDefault: false, value: 4 * HOUR, status: 'met' },
  )
})

test('a pull request no task links takes its TAG from the title or branch, its card from that TAG or its first commit', async () => {
  const { ctx, hostPr, linearTask } = await setup()
  // A Linear card run here as T-0001: its runs at 10:00Z (start) and 12:30Z (a round); the PR names it in its branch.
  await linearTask('T-0001', 'COPS-7 Área de membros sem leadId', ['2026-11-10T10:00:00Z', '2026-11-10T12:30:00Z'])
  await hostPr({
    title: 'Fix the members area',
    headRef: 'someone/cops-7-members',
    opened: '2026-11-10T12:00:00Z',
    merged: '2026-11-10T14:00:00Z',
  })
  // No task carries FLOWS-9: its card starts at the first commit, 6 h before the merge.
  await hostPr({
    title: 'Fluxo novo FLOWS-9',
    headRef: 'someone/fluxo-novo',
    opened: '2026-11-11T12:00:00Z',
    merged: '2026-11-11T16:00:00Z',
    firstAt: '2026-11-11T10:00:00Z',
  })
  // Neither a TAG nor a first commit: merged under `sem TAG`, with no card time.
  await hostPr({
    title: 'Ajuste',
    headRef: 'someone/ajuste',
    opened: '2026-11-11T12:00:00Z',
    merged: '2026-11-11T13:00:00Z',
  })

  const r = await deliveryReport(ctx, projectKey, { since: SINCE, until: UNTIL })
  assert.deepEqual(r.leadTime.cardToMerge, { n: 2, avg: 5 * HOUR, p50: 4 * HOUR, p90: 6 * HOUR })
  assert.deepEqual(
    r.prs.byTeam.map((t) => [t.team, t.merged, t.rounds]),
    [
      ['COPS', 1, 1],
      ['FLOWS', 1, 0],
      ['sem TAG', 1, 0],
    ],
  )
  assert.deepEqual(r.bottlenecks.roundsPerPr.top, [{ pr: 1, tag: 'COPS-7', rounds: 1 }])
})

test('history imported from cx-env adds its rounds and its earlier card start; a backfilled first commit starts a card', async () => {
  const { ctx, hostPr, cxHistory } = await setup()
  // cx-env started FLOWS-9 at 08:00Z, before the first commit (10:00Z), and ran two rounds on its pull request; one
  // more round was recorded the day before the period.
  const flows = await hostPr({
    title: 'Fluxo novo FLOWS-9',
    headRef: 'someone/fluxo-novo',
    opened: '2026-11-11T12:00:00Z',
    merged: '2026-11-11T16:00:00Z',
    firstCommitAt: '2026-11-11T10:00:00Z',
  })
  await cxHistory('runs:1', { start: 'FLOWS-9', at: '2026-11-11T08:00:00Z' })
  await cxHistory('runs:2', { round: flows, at: '2026-11-11T13:00:00Z' })
  await cxHistory('runs:3', { round: flows, at: '2026-11-11T14:00:00Z' })
  await cxHistory('runs:4', { round: flows, at: '2026-11-09T14:00:00Z' })
  // No cx-env history: the backfilled first commit (merged, so no review detail) is its card start, 3 h before the merge.
  await hostPr({
    title: 'PLAT-3 ajuste',
    headRef: 'someone/plat-3',
    opened: '2026-11-11T12:00:00Z',
    merged: '2026-11-11T13:00:00Z',
    firstCommitAt: '2026-11-11T10:00:00Z',
  })

  const r = await deliveryReport(ctx, projectKey, { since: SINCE, until: UNTIL })
  assert.deepEqual(r.leadTime.cardToMerge, { n: 2, avg: 5.5 * HOUR, p50: 3 * HOUR, p90: 8 * HOUR })
  assert.deepEqual(
    r.prs.byTeam.map((t) => [t.team, t.merged, t.rounds]),
    [
      ['FLOWS', 1, 2],
      ['PLAT', 1, 0],
    ],
  )
  // The team counts the period's rounds; the pull request carries all of its own.
  assert.deepEqual(r.bottlenecks.roundsPerPr.top, [{ pr: flows, tag: 'FLOWS-9', rounds: 3 }])
})
