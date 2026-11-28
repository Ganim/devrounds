import { Worker } from 'node:worker_threads'
import type { Issue } from '../yaml-file.ts'
import { type ConventionsFile, findConventionsShapeIssue } from './file.ts'

// For the whole document: a sane one runs every example of 500 rules in a few milliseconds.
export const EXAMPLES_BUDGET_MS = 1000

/**
 * findConventionsIssue for the control plane: the shape on this thread, the examples in a worker under one budget.
 * Why a worker: a member-written pattern can backtrack for minutes on one example, and on the main thread that would
 * stall every tenant (as log patterns, runs/classify.ts). Out of budget, the rule the worker was on is DR101's issue at
 * its forbid. The budget starts once the worker has loaded its modules (its `ready`), so a thread start slowed by a
 * loaded machine does not eat it and get blamed on the first rule.
 */
export async function findDocumentIssue(value: unknown, budgetMs = EXAMPLES_BUDGET_MS): Promise<Issue | null> {
  const shape = findConventionsShapeIssue(value)
  if (shape) return shape
  const rules = (value as ConventionsFile).rules
    .map((rule, i) => ({ at: `/rules/${i}`, rule }))
    .filter(({ rule }) => rule.check.kind === 'pattern')
  if (rules.length === 0) return null
  // Each worker can spin a core for the whole budget; a burst of hostile proposals waits here instead of taking
  // every core from the control plane.
  while (running >= MAX_WORKERS) await new Promise<void>((resolve) => waiting.push(resolve))
  running++
  try {
    return await examplesIssue(rules, budgetMs)
  } finally {
    running--
    waiting.shift()?.()
  }
}

const MAX_WORKERS = 2
let running = 0
const waiting: (() => void)[] = []

function examplesIssue(rules: { at: string; rule: ConventionsFile['rules'][number] }[], budgetMs: number) {
  return new Promise<Issue | null>((resolve) => {
    // A worker that cannot start (ERR_WORKER_INIT_FAILED) throws here, which rejects: an unchecked document is refused.
    const current = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(new URL('./examples-worker.ts', import.meta.url), { workerData: { rules, current } })
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const finish = (issue: Issue | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(issue)
    }
    // Out of budget, or a worker that died mid-rule (a regex can overflow the stack): the rule it was on is at fault.
    const stalled = (
      reason = `the examples went over the ${budgetMs} ms budget while this rule ran; make its pattern simpler`,
    ) => finish({ path: `${rules[Atomics.load(current, 0)].at}/check/forbid`, reason })
    worker.on('message', (message: { ready: true } | { index: number; issue: Issue | null }) => {
      if ('ready' in message) timer = setTimeout(() => stalled(), budgetMs)
      else if (message.issue) finish(message.issue)
      else if (message.index === rules.length - 1) finish(null)
    })
    worker.on('error', (err) => stalled(`the pattern failed on the examples (${err.message})`))
    worker.on('exit', () => stalled())
  })
}
