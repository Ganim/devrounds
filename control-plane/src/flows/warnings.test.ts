import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import type { FlowDocument } from './document.ts'
import { flowWarnings, type WarnedJobType } from './warnings.ts'

// Why: each of these is a flow that stores fine and then parks its runs at run time ("node round has no edge for
// outcome failed", "job type noop does not let a job set CI"), found only after a run was lost. The plan and `flow
// set` are the one place a person sees it before applying; a warning class that stopped firing would say nothing.

const plain = (key: string, o: Partial<WarnedJobType> = {}): WarnedJobType => ({
  key,
  args_from_job: false,
  job_env: [],
  agent: null,
  ...o,
})

const agent = (prompt: string, done: string[], park: string[]) =>
  ({ prompt, result: { kind: 'reported', done, park } }) as unknown as AgentDef

const jobTypes = new Map(
  [
    plain('check', { job_env: ['DEBUG'] }),
    plain('remove'),
    plain('ship', {
      args_from_job: true,
      agent: agent('/ship {{input.tag}} {{job.args.1}}', ['pr_opened'], ['aborted']),
    }),
  ].map((jt) => [jt.key, jt]),
)

test('the warnings name each node a run would park at, and nothing a run means to park at', () => {
  const doc = {
    key: 'flow',
    start: 'build',
    nodes: {
      // env CI is not in its job_env, args need args_from_job, input needs an agent; failed has no edge.
      build: {
        kind: 'job',
        job_type: 'check',
        cwd: 'C:\\src',
        args: ['x'],
        env: { CI: '1', debug: '1' },
        input: { tag: 'T' },
        next: { done: 'ship' },
      },
      // The prompt reads input.tag (not given) and job.args.1 (one arg given); `extra` is read by no prompt. Its park
      // label (aborted) and stopped have no edge and are not warned about.
      ship: {
        kind: 'job',
        job_type: 'ship',
        cwd: 'C:\\src',
        args: ['a'],
        input: { extra: 'x' },
        next: { pr_opened: 'pick', failed: 'end' },
      },
      // No case matches: default has no edge.
      pick: { kind: 'branch', cases: [{ field: 'label', equals: 'x', label: 'go' }], next: { go: 'wake' } },
      wake: { kind: 'wait', duration_s: 5, wake_on_fire: true, next: { done: 'tidy' } },
      // cleanup hands its job [path, branch] as args.
      tidy: { kind: 'cleanup', job_type: 'remove', cwd: 'C:\\src', next: { default: 'ask' } },
      // A park with edges resumes by resumed.
      ask: { kind: 'park', reason: 'why', next: { other: 'end' } },
      end: { kind: 'finish' },
      // Nothing leads here; its own missing edges are not warned about.
      stray: { kind: 'job', job_type: 'gone', cwd: 'C:\\src' },
      // A park without edges ends the run: nothing to warn.
      stop: { kind: 'park', reason: 'why' },
    },
  } as unknown as FlowDocument
  assert.deepEqual(flowWarnings(doc, jobTypes), [
    { path: '/nodes/ask/next', reason: 'has no edge for resumed (nor default); a run that leaves by it parks' },
    { path: '/nodes/build/args', reason: 'job type check does not take job args (args_from_job); a run parks here' },
    {
      path: '/nodes/build/env/CI',
      reason: 'job type check does not let a job set CI (its job_env: DEBUG); a run parks here',
    },
    { path: '/nodes/build/input', reason: 'job type check is not an agent job type; a run parks here' },
    { path: '/nodes/build/next', reason: 'has no edge for failed (nor default); a run that leaves by it parks' },
    {
      path: '/nodes/pick/next',
      reason: 'has no edge for default (no case matches); a run that leaves by it parks',
    },
    {
      path: '/nodes/ship/input',
      reason: 'the prompt of ship reads {{input.tag}}, which the node does not give; a run parks here',
    },
    {
      path: '/nodes/ship/input/extra',
      reason: 'the prompt of ship does not read {{input.extra}}, so the value goes nowhere',
    },
    {
      path: '/nodes/ship/args',
      reason: 'the prompt of ship reads {{job.args.1}}, past the 1 args the node gives; a run parks here',
    },
    { path: '/nodes/stop', reason: 'no path from the start (build) reaches it, so it never runs' },
    { path: '/nodes/stray/job_type', reason: 'names no job type (gone); a start would refuse it' },
    { path: '/nodes/stray', reason: 'no path from the start (build) reaches it, so it never runs' },
    {
      path: '/nodes/tidy/job_type',
      reason:
        'cleanup gives its job the args [path, branch], which job type remove does not take (args_from_job); a run parks here',
    },
    {
      path: '/nodes/wake/next',
      reason: 'has no edge for fired (nor default); a run that leaves by it parks',
    },
  ])
})
