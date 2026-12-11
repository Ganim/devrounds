#!/usr/bin/env node
// pnpm test: node's test runner over the three test roots, with the file concurrency sized to the CPUs this process
// may use. A fixed 8 files at once inside linux-1's CPUQuota 200% (two CPUs, shared with the test Postgres in the same
// slice) held each file's timers and sockets for whole throttle periods, so a different timing-bound test failed in
// every gate (F-0121). availableParallelism() reads the cgroup quota on Linux, so the VPS gets 4 and a desktop keeps 8.
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'

// Two files per CPU: most test time waits on Postgres or a child process, so one per CPU leaves CPUs idle.
function testConcurrency(cpus: number): number {
  return Math.max(2, Math.min(8, 2 * cpus))
}

const ROOTS = ['control-plane/src/**/*.test.ts', 'web/src/**/*.test.ts', 'scripts/**/*.test.ts']

const child = spawn(
  process.execPath,
  ['--test', `--test-concurrency=${testConcurrency(availableParallelism())}`, ...process.argv.slice(2), ...ROOTS],
  { stdio: 'inherit' },
)
child.on('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0)
})
