import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  FlowDocumentJson,
  FlowRunJson,
  FlowRunSummaryJson,
  PullRequestJson,
  TaskView,
} from '../../data/contract.ts'
import { inputNamesOf, placeCards, plannedPath, roundFlowOf, runActions, shipNodes } from './work.ts'

// Why: the board is the owner's daily view of every card in flight. A wrong rule puts a parked run (someone must act)
// in a column nobody watches, or shows a merged card as still open, and nothing errors.

const TO_PR = {
  key: 'task-to-pr',
  requires_link: 'linear',
  start: 'implement',
  nodes: {
    implement: {
      kind: 'job',
      job_type: 'work',
      cwd: 'C:/m',
      input: { tag: '{{task.link.linear}}' },
      next: { handoff: 'ship' },
    },
    ship: { kind: 'job', job_type: 'ship', cwd: 'C:/m', next: { pr_opened: 'watch' } },
    watch: {
      kind: 'pull_request',
      provider: 'github',
      repo: '{{input.repo}}',
      number: '{{data.pr}}',
      flow: 'pr-round',
      next: { started: 'finish', running: 'finish' },
    },
    finish: { kind: 'finish' },
  },
} as FlowDocumentJson

const task = (key: string, state: TaskView['state'] = 'todo'): TaskView =>
  ({ key, title: key, state, links: [], criteria: [] }) as unknown as TaskView

let seq = 0
const run = (taskKey: string, o: Partial<FlowRunSummaryJson>): FlowRunSummaryJson =>
  ({
    id: `r${++seq}`,
    flow: 'task-to-pr',
    task: taskKey,
    state: 'running',
    reason: null,
    node: null,
    startedAt: `2026-12-01T10:${String(seq).padStart(2, '0')}:00.000Z`,
    ...o,
  }) as FlowRunSummaryJson

const pull = (taskKey: string, state: PullRequestJson['state']): PullRequestJson =>
  ({ id: `p-${taskKey}`, task: taskKey, state, number: 7, ci: 'pending' }) as PullRequestJson

test('the document tells the ship nodes, the round flow, the start input and the path the stepper draws', () => {
  assert.deepEqual([...shipNodes(TO_PR)], ['ship'])
  assert.equal(roundFlowOf(TO_PR), 'pr-round')
  assert.deepEqual(inputNamesOf(TO_PR), ['repo'])
  assert.deepEqual(plannedPath(TO_PR), ['implement', 'ship', 'watch', 'finish'])
  const loop = {
    key: 'loop',
    start: 'a',
    nodes: { a: { kind: 'wait', duration_s: 1, next: { done: 'a' } } },
  } as FlowDocumentJson
  assert.deepEqual(plannedPath(loop), ['a'])
})

test('each task sits where its newest run is; a parked run needs a person whatever else is true', () => {
  const tasks = [
    task('T-0001'),
    task('T-0002'),
    task('T-0003'),
    task('T-0004'),
    task('T-0005'),
    task('T-0006'),
    task('T-0007', 'done'),
    task('T-0008'),
    task('P4-T16'),
    task('T-0009'),
  ]
  const runs = [
    run('T-0001', { node: 'implement' }),
    run('T-0002', { node: 'ship' }),
    // An older parked run, then pr-round running on the PR.
    run('T-0003', { state: 'parked', reason: 'old' }),
    run('T-0003', { flow: 'pr-round', node: 'round' }),
    run('T-0004', { state: 'done' }),
    run('T-0004', { flow: 'pr-round', state: 'parked', reason: 'rerun needed' }),
    run('T-0005', { state: 'done' }),
    run('T-0006', { state: 'cancelled' }),
    run('T-0007', { state: 'done' }),
    run('P4-T16', { state: 'done' }),
  ]
  const pulls = [pull('T-0003', 'open'), pull('T-0004', 'open'), pull('T-0005', 'merged')]
  const cards = placeCards({ tasks, runs, pulls, flow: 'task-to-pr', ship: shipNodes(TO_PR) })
  assert.deepEqual(
    cards.map((c) => [c.task.key, c.column, c.note]),
    [
      ['T-0001', 'implementing', 'at implement'],
      ['T-0002', 'shipping', 'at ship'],
      ['T-0003', 'pr', 'at round'],
      ['T-0004', 'parked', 'rerun needed'],
      ['T-0005', 'done', null],
      ['T-0006', 'parked', 'cancelled'],
      ['T-0007', 'done', null],
      // Unstarted work task: triage. A plan task with no run is not on the board; with a run it is.
      ['T-0008', 'triage', null],
      ['P4-T16', 'done', null],
      ['T-0009', 'triage', null],
    ],
  )
})

const flowRun = (o: Partial<FlowRunJson>): FlowRunJson =>
  ({ id: 'r', state: 'parked', nodes: [], ...o }) as unknown as FlowRunJson

test('resume is offered only at a park with a resume edge; rerun only once the run stopped', () => {
  const doc = {
    key: 'ask',
    start: 'ask',
    nodes: { ask: { kind: 'park', reason: 'pick', next: { resumed: 'end' } }, end: { kind: 'finish' } },
  } as FlowDocumentJson
  const atPark = flowRun({ nodes: [{ node: 'ask', kind: 'park', branch: null }] as FlowRunJson['nodes'] })
  assert.deepEqual(runActions(atPark, doc), {
    cancel: { enabled: false, why: 'Only a running run cancels; this one is parked.' },
    resume: { enabled: true, why: null },
    rerun: { enabled: true, why: null },
  })
  const noEdge = flowRun({ nodes: [{ node: 'implement', kind: 'job', branch: null }] as FlowRunJson['nodes'] })
  assert.equal(runActions(noEdge, TO_PR).resume.enabled, false)
  const running = runActions(flowRun({ state: 'running' }), TO_PR)
  assert.deepEqual([running.cancel.enabled, running.resume.enabled, running.rerun.enabled], [true, false, false])
})
