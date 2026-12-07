import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FlowBoardRunJson, FlowDocumentJson, FlowRunJson, PullRequestJson, TaskView } from '../../data/contract.ts'
import {
  answersOf,
  bulkTargets,
  filterCards,
  inputNamesOf,
  NO_ASSIGNEE,
  placeCards,
  plannedPath,
  roundFlowOf,
  runActions,
  shipNodes,
  startInput,
} from './work.ts'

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

const task = (key: string, state: TaskView['state'] = 'todo', assignee: string | null = null): TaskView =>
  ({ key, title: key, state, assignee, links: [], criteria: [] }) as unknown as TaskView

let seq = 0
const run = (taskKey: string, o: Partial<FlowBoardRunJson>): FlowBoardRunJson =>
  ({
    id: `r${++seq}`,
    flow: 'task-to-pr',
    task: taskKey,
    state: 'running',
    reason: null,
    node: null,
    input: { repo: 'acme/app' },
    startedAt: `2026-12-01T10:${String(seq).padStart(2, '0')}:00.000Z`,
    ...o,
  }) as FlowBoardRunJson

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
    task('T-0010'),
    task('P4-T17'),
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
    // A parked run a person dismissed (F-0031): it needs no one now.
    run('T-0006', { state: 'cancelled', reason: 'stale' }),
    run('T-0007', { state: 'done' }),
    run('P4-T16', { state: 'done' }),
    run('T-0010', { state: 'cancelled' }),
    run('P4-T17', { state: 'cancelled' }),
  ]
  const pulls = [pull('T-0003', 'open'), pull('T-0004', 'open'), pull('T-0005', 'merged'), pull('T-0010', 'open')]
  const cards = placeCards({ tasks, runs, pulls, flow: 'task-to-pr', ship: shipNodes(TO_PR) })
  assert.deepEqual(
    cards.map((c) => [c.task.key, c.column, c.note]),
    [
      ['T-0001', 'implementing', 'at implement'],
      ['T-0002', 'shipping', 'at ship'],
      ['T-0003', 'pr', 'at round'],
      ['T-0004', 'parked', 'rerun needed'],
      ['T-0005', 'done', null],
      // Cancelled: a work task goes back to triage, one with an open PR follows it, any other is done.
      ['T-0006', 'triage', 'cancelled: stale'],
      ['T-0007', 'done', null],
      // Unstarted work task: triage. A plan task with no run is not on the board; with a run it is.
      ['T-0008', 'triage', null],
      ['P4-T16', 'done', null],
      ['T-0009', 'triage', null],
      ['T-0010', 'pr', 'cancelled'],
      ['P4-T17', 'done', 'cancelled'],
    ],
  )
})

test('the filters keep the cards of one repository and one assignee; a card with no run has no repository', () => {
  const tasks = [task('T-0001', 'todo', 'ana'), task('T-0002'), task('T-0003', 'todo', 'ana')]
  const runs = [run('T-0001', { input: { repo: 'acme/web' } }), run('T-0002', {})]
  const cards = placeCards({ tasks, runs, pulls: [], flow: 'task-to-pr', ship: shipNodes(TO_PR) })
  const keys = (repo: string, assignee: string) => filterCards(cards, { repo, assignee }).map((c) => c.task.key)
  assert.deepEqual(keys('', ''), ['T-0001', 'T-0002', 'T-0003'])
  assert.deepEqual(keys('acme/web', ''), ['T-0001'])
  assert.deepEqual(keys('', 'ana'), ['T-0001', 'T-0003'])
  assert.deepEqual(keys('', NO_ASSIGNEE), ['T-0002'])
  assert.deepEqual(keys('acme/app', 'ana'), [])
})

test('the bulk bar starts only cards no run picked up, cancels running runs and dismisses parked ones', () => {
  const tasks = ['T-0001', 'T-0002', 'T-0003', 'T-0004', 'T-0005'].map((key) => task(key))
  const runs = [
    run('T-0002', { id: 'running' }),
    run('T-0003', { id: 'parked', state: 'parked' }),
    run('T-0004', { id: 'gone', state: 'cancelled' }),
  ]
  const cards = placeCards({ tasks, runs, pulls: [], flow: 'task-to-pr', ship: shipNodes(TO_PR) })
  assert.deepEqual(bulkTargets(cards, new Set(['T-0001', 'T-0002', 'T-0003', 'T-0004'])), {
    start: ['T-0001'],
    cancel: ['running'],
    dismiss: ['parked'],
    other: 1,
  })
  // A card that is not picked is never touched.
  assert.deepEqual(bulkTargets(cards, new Set(['T-0005'])), { start: ['T-0005'], cancel: [], dismiss: [], other: 0 })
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
    dismiss: { enabled: true, why: null },
    resume: { enabled: true, why: null },
    rerun: { enabled: true, why: null },
  })
  const noEdge = flowRun({ nodes: [{ node: 'implement', kind: 'job', branch: null }] as FlowRunJson['nodes'] })
  assert.equal(runActions(noEdge, TO_PR).resume.enabled, false)
  const running = runActions(flowRun({ state: 'running' }), TO_PR)
  assert.deepEqual(
    [running.cancel.enabled, running.dismiss.enabled, running.resume.enabled, running.rerun.enabled],
    [true, false, false, false],
  )
})

// Why (F-0063): the triager reads answers by position; a reply split wrong pairs an answer with the wrong question and
// nothing fails.
test('a numbered reply answers each question on its own, anything else answers all of them', () => {
  assert.deepEqual(answersOf('1. yes\n2. the staging one\nand only there', 2), [
    'yes',
    'the staging one\nand only there',
  ])
  assert.deepEqual(answersOf('2) b\n1) a', 2), ['a', 'b'])
  assert.deepEqual(answersOf('1. only the first', 2), ['1. only the first', '1. only the first'])
  assert.deepEqual(answersOf('go ahead', 3), ['go ahead', 'go ahead', 'go ahead'])
})

// Why: the server refuses a start whose templates read an input nobody gave (DR101); the play button must give the repo
// of the newest run, or of a pull request, and say what is missing instead of failing on every click.
test('a start takes each input from the newest run, repo from a pull request, and names what is missing', () => {
  const runs: { input: Record<string, string> }[] = [{ input: {} }, { input: { repo: 'acme/web' } }]
  assert.deepEqual(startInput(['repo'], runs, null), { input: { repo: 'acme/web' }, missing: [] })
  assert.deepEqual(startInput(['repo'], [], 'acme/app'), { input: { repo: 'acme/app' }, missing: [] })
  assert.deepEqual(startInput(['repo', 'branch'], [], null), { input: {}, missing: ['repo', 'branch'] })
})
