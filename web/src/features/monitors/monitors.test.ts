import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PatrolReviewJson, RunJson } from '../../data/contract.ts'
import { compileStatus, extraViewRows, hashWithCompile, sheetRows } from './monitors.ts'

// Why: the confirmation is the only place a person reads a patrol before it runs on its own. A field that drives a run
// and does not show (an act input, a hold, a field the server adds later) would be armed unread, and nothing else
// would notice; a compile result read wrong would confirm the wrong version or none.

const review = (extra: Record<string, unknown> = {}, docExtra: Record<string, unknown> = {}) =>
  ({
    key: 'kody',
    version: 3,
    sha: 'a'.repeat(64),
    created: false,
    request: 'every day update the checklist',
    createdAt: '2026-12-01T10:00:00.000Z',
    document: {
      key: 'kody',
      title: 'Kody curation',
      source: { kind: 'review_comments', repo: 'acme/app', authors: ['kody-ai[bot]'] },
      cadence: { daily_at: '07:00' },
      level: 'fix',
      act: { flow: 'kody-curation', input: { doc: '.claude/checklist.md', cwd: 'C:\\src\\app' } },
      holds: { migrations: ['**/migrations/**'] },
      ...docExtra,
    },
    armedVersion: 2,
    armedAt: null,
    versions: [],
    task: null,
    schedule: null,
    sweeps: [],
    findings: [],
    resolved: {
      flow: 'patrol',
      heldClasses: ['authz', 'migrations', 'payments'],
      budget: { maxFindings: 5, maxDispatchesPerDay: 3 },
    },
    ...extra,
  }) as unknown as PatrolReviewJson

test('the confirmation shows every field that drives a run, and fields it does not know as generic rows', () => {
  const rows = Object.fromEntries(sheetRows(review({}, { pinned: { patrol: 4 } })).map((r) => [r.key, r.value]))
  assert.equal(rows.sha, 'a'.repeat(64))
  assert.equal(rows.flow, 'patrol')
  assert.equal(rows.act, 'kody-curation')
  assert.equal(rows['act.input.doc'], '.claude/checklist.md')
  assert.equal(rows['act.input.cwd'], 'C:\\src\\app')
  assert.equal(rows.held, 'authz, migrations, payments')
  assert.equal(rows['holds.migrations'], '**/migrations/**')
  assert.equal(rows.budget, '5 new findings per sweep · 3 dispatches a day')
  assert.equal(rows['doc.pinned'], 'patrol: 4')
  assert.deepEqual(
    extraViewRows(review({ flowVersions: { patrol: 4, 'kody-curation': 2 } })).map((r) => [r.label, r.value]),
    [['flowVersions', 'patrol: 4; kody-curation: 2']],
  )
})

test('a compile run is waiting until it reports, then names its version, its reason or its failure', () => {
  const run = (state: string, result: unknown, failureSummary: string | null = null) =>
    ({ state, agent: result === undefined ? null : { result }, outcome: { failureSummary } }) as unknown as RunJson
  assert.deepEqual(compileStatus(run('running', undefined)), { kind: 'waiting', state: 'running' })
  assert.deepEqual(compileStatus(run('finished', { label: 'compiled', data: { patrol: 'kody', version: 3 } })), {
    kind: 'compiled',
    patrol: 'kody',
    version: 3,
  })
  // A park label fails the run; the reason is what the person reads.
  assert.deepEqual(compileStatus(run('failed', { label: 'unclear', data: { reason: 'no cadence' } })), {
    kind: 'unclear',
    reason: 'no cadence',
  })
  assert.deepEqual(compileStatus(run('failed', null, 'timeout')), { kind: 'failed', summary: 'timeout' })
})

test('the compile run rides in the query of the list or of an open patrol', () => {
  assert.equal(hashWithCompile('#/monitors', 'r1'), '#/monitors?compile=r1')
  assert.equal(hashWithCompile('#/monitors/kody?compile=r1', 'r2'), '#/monitors/kody?compile=r2')
  assert.equal(hashWithCompile('#/monitors/kody?compile=r1', null), '#/monitors/kody')
})
