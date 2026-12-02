import assert from 'node:assert/strict'
import { test } from 'node:test'
import { atLeast, checkLabel, unused } from './disk.ts'

test('check labels, lower bounds and the unused worktrees of a scan', () => {
  assert.equal(checkLabel('volume:D:/'), 'Volume D:/')
  assert.equal(checkLabel('report'), 'Executor report')
  assert.equal(checkLabel('custom'), 'custom')
  assert.equal(atLeast('2 GiB', false), '2 GiB+')
  assert.equal(atLeast('2 GiB', true), '2 GiB')
  const worktree = (path: string, bytes: number, runs: number) => ({
    path,
    branch: null,
    bytes,
    entries: 1,
    complete: true,
    runs,
    lastRunAt: null,
  })
  const disk = {
    scanned_at: '2026-12-02T10:00:00Z',
    duration_ms: 1,
    complete: true,
    volumes: [],
    paths: [],
    worktrees: [worktree('a', 5, 0), worktree('b', 3, 2), worktree('c', 1, 0)],
  }
  assert.deepEqual(unused(disk), { count: 2, bytes: 6 })
})
