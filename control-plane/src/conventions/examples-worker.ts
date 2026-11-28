import { parentPort, workerData } from 'node:worker_threads'
import { patternExamplesIssue } from './examples.ts'
import type { RuleFile } from './file.ts'

// Runs a document's pattern rules against their examples off the control plane's event loop (examples-check.ts). Posts
// `ready` once its modules are loaded, so the budget starts there, then one result per rule, in order, stopping at the
// first issue. The rule it is on goes to `current` before the rule runs: the parent reads it at the budget's end, so a
// result message still queued on a loaded parent cannot shift the blame to an earlier rule.
const { rules, current } = workerData as { rules: { at: string; rule: RuleFile }[]; current: Int32Array }

parentPort?.postMessage({ ready: true })
for (const [index, { at, rule }] of rules.entries()) {
  Atomics.store(current, 0, index)
  const issue = patternExamplesIssue(at, rule)
  parentPort?.postMessage({ index, issue })
  if (issue) break
}
