import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import { findFlowIssue, parseFlowFile } from './document.ts'

const job = (next: Record<string, string>, extra: object = {}) => ({
  kind: 'job',
  job_type: 'check',
  cwd: 'C:\\src',
  next,
  ...extra,
})

const doc = (nodes: Record<string, unknown>, start = 'a') => ({ key: 'flow', start, nodes })

test('a cycle must pass through a node with max_visits', () => {
  const unbounded = doc({ a: job({ done: 'b' }), b: { kind: 'wait', duration_s: 5, next: { done: 'a' } } })
  assert.deepEqual(findFlowIssue(unbounded), {
    path: '/nodes/a/max_visits',
    reason: 'is required on a node of the cycle a → b → a, so the loop is bounded',
  })
  const bounded = doc({ a: job({ done: 'b' }), b: { kind: 'wait', duration_s: 5, max_visits: 3, next: { done: 'a' } } })
  assert.equal(findFlowIssue(bounded), null)
  // A branch looping on itself is a cycle too.
  const self = doc({ a: { kind: 'branch', cases: [{ field: 'label', equals: 'x', label: 'x' }], next: { x: 'a' } } })
  assert.equal(findFlowIssue(self)?.path, '/nodes/a/max_visits')
})

test('edges, the start, templates, kinds and ask fields are checked with their path', () => {
  const cases: [unknown, string][] = [
    [doc({ a: job({ done: 'nowhere' }) }), '/nodes/a/next/done'],
    [doc({ a: { kind: 'finish' } }, 'b'), '/start'],
    [doc({ a: job({}, { cwd: '{{steps.x}}' }) }), '/nodes/a/cwd'],
    [doc({ a: job({}, { args: ['{{task.owner}}'] }) }), '/nodes/a/args/0'],
    // A title is free text: never in an argv, env or cwd.
    [doc({ a: job({}, { args: ['{{task.title}}'] }) }), '/nodes/a/args/0'],
    [doc({ a: job({}, { env: { T: '{{task.title}}' } }) }), '/nodes/a/env/T'],
    [doc({ a: job({}, { args: ['{{task.link.Linear}}'] }) }), '/nodes/a/args/0'],
    [{ ...doc({ a: { kind: 'finish' } }), requires_link: 'a:b' }, '/requires_link'],
    [doc({ a: { kind: 'sleep' } }), '/nodes/a/kind'],
    [doc({ a: { kind: 'toString' } }), '/nodes/a/kind'],
    [doc({ a: { kind: 'wait', duration_s: 0 } }), '/nodes/a/duration_s'],
    [doc({ a: job({}, { extra: 1 }) }), '/nodes/a/extra'],
    // A run's reported data reaches a pull_request node only, never a job's argv, env or prompt input.
    [doc({ a: job({}, { args: ['{{data.pr}}'] }) }), '/nodes/a/args/0'],
    [doc({ a: job({}, { input: { tag: '{{data.tag}}' } }) }), '/nodes/a/input/tag'],
    [doc({ a: { kind: 'pull_request', provider: 'github', repo: '{{steps.x}}', number: '1' } }), '/nodes/a/repo'],
    [
      doc({ a: { kind: 'park', reason: 'r', ask: { type: 'object', properties: {}, required: ['who'] } } }),
      '/nodes/a/ask/required/0',
    ],
  ]
  for (const [value, path] of cases) assert.equal(findFlowIssue(value)?.path, path, JSON.stringify(value))
  const linked = doc({
    a: { kind: 'pull_request', provider: 'github', repo: '{{input.repo}}', number: '{{data.pr}}', flow: 'pr-round' },
  })
  assert.equal(findFlowIssue(linked), null)
  const task = {
    ...doc({ a: job({}, { args: ['{{task.link.linear}}', '{{task.key}}'], input: { title: '{{task.title}}' } }) }),
    requires_link: 'linear',
  }
  assert.equal(findFlowIssue(task), null)
})

test('a flow file points a problem at its line', () => {
  const text =
    'key: flow\nstart: a\nnodes:\n  a:\n    kind: job\n    job_type: check\n    cwd: x\n    next: { done: b }\n'
  assert.throws(
    () => parseFlowFile(text),
    (err) =>
      err instanceof DevRoundsError &&
      err.code === 'DR101' &&
      err.data.path === '/nodes/a/next/done' &&
      err.data.line === 8,
  )
})

test('a join or race needs two branches that each come back to it and stay inside it', () => {
  const wait = (next: Record<string, string>, extra: object = {}) => ({ kind: 'wait', duration_s: 5, next, ...extra })
  const race = (branches: Record<string, string>, next: Record<string, string> = { default: 'end' }) => ({
    kind: 'race',
    branches,
    next,
  })
  const end = { kind: 'finish' }
  // fast and slow each come back to r; r leads on to end.
  const valid = doc({ r: race({ fast: 'f', slow: 's' }), f: wait({ done: 'r' }), s: wait({ done: 'r' }), end }, 'r')
  assert.equal(findFlowIssue(valid), null)
  const join = doc(
    { j: { ...race({ a: 'f', b: 's' }), kind: 'join' }, f: wait({ done: 'j' }), s: wait({ done: 'j' }), end },
    'j',
  )
  assert.equal(findFlowIssue(join), null)

  const cases: [unknown, string, string][] = [
    [
      doc({ j: { kind: 'join', branches: { a: 'f' } }, f: wait({ done: 'j' }) }, 'j'),
      '/nodes/j/branches',
      'at least 2',
    ],
    [
      doc({ r: race({ a: 'f', b: 'nowhere' }), f: wait({ done: 'r' }), end }, 'r'),
      '/nodes/r/branches/b',
      'names no node',
    ],
    [doc({ r: race({ a: 'f', b: 'f' }), f: wait({ done: 'r' }), end }, 'r'), '/nodes/r/branches/b', 'as branch a does'],
    [doc({ r: race({ a: 'f', b: 'r' }), f: wait({ done: 'r' }), end }, 'r'), '/nodes/r/branches/b', 'itself'],
    [
      doc({ r: race({ a: 'f', b: 's' }), f: wait({ done: 'r' }), s: wait({ done: 'end' }), end }, 'r'),
      '/nodes/r/branches/b',
      'never comes back',
    ],
    [
      doc({ r: race({ a: 'f', b: 's' }), f: wait({ done: 'r' }), s: wait({ done: 'r', failed: 'end' }), end }, 'r'),
      '/nodes/end/kind',
      'finish cannot be inside branch b of r',
    ],
    [
      doc({ r: race({ a: 'f', b: 's' }), f: wait({ done: 'r' }), s: wait({ done: 'f' }), end }, 'r'),
      '/nodes/f',
      'is in branch b of r and in branch a of r',
    ],
    [
      doc(
        {
          r: race({ a: 'f', b: 'p' }),
          f: wait({ done: 'r' }),
          p: { kind: 'park', reason: 'x', next: { resumed: 'r' } },
          end,
        },
        'r',
      ),
      '/nodes/p/next',
      'cannot resume',
    ],
  ]
  for (const [value, path, reason] of cases) {
    const issue = findFlowIssue(value)
    assert.equal(issue?.path, path, JSON.stringify(value))
    assert.ok(issue?.reason.includes(reason), `${issue?.reason} should say ${reason}`)
  }
  // A node both inside a branch and on the path after the block.
  const shared = doc(
    { r: race({ a: 'f', b: 's' }, { default: 'f' }), f: wait({ done: 'r' }), s: wait({ done: 'r' }) },
    'r',
  )
  assert.match(findFlowIssue(shared)?.reason ?? '', /^is in branch a of r and outside it$/)
  // Coming back to the block is not a loop; leading into it again from outside is, and needs max_visits.
  const loop = doc(
    {
      r: race({ a: 'f', b: 's' }, { default: 'w' }),
      f: wait({ done: 'r' }),
      s: wait({ done: 'r' }),
      w: wait({ done: 'r' }),
    },
    'r',
  )
  assert.equal(findFlowIssue(loop)?.path, '/nodes/r/max_visits')
})
