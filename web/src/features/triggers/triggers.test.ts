import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TriggerJson } from '../../data/contract.ts'
import { matchesFilters, matchText, pendingText } from './triggers.ts'

// Why: a pending fire is the only debounce state the page shows, and "due later" versus "held by a live run" reads
// from one timestamp; a flipped comparison would tell a person the wrong reason a flow has not started.
test('a pending fire reads as debounced until due, then as held by the live run', () => {
  const now = Date.parse('2026-12-02T12:00:00Z')
  assert.match(
    pendingText({ outcome: 'pending', dueAt: '2026-12-02T12:05:00Z' }, now) ?? '',
    /^starts 2026-12-02 12:05/,
  )
  assert.equal(pendingText({ outcome: 'pending', dueAt: '2026-12-02T11:59:00Z' }, now), 'waits for the live run to end')
  assert.equal(pendingText({ outcome: 'superseded', dueAt: '2026-12-02T12:05:00Z' }, now), null)
})

test('the match line and the filters read the trigger document', () => {
  const t: TriggerJson = {
    key: 'red-ci',
    flow: 'fix-ci',
    task: 'linked',
    enabled: false,
    on: {
      provider: 'github',
      event: 'check_suite',
      actions: ['completed'],
      where: { conclusion: ['failure', 'timed_out'] },
    },
    throttlePerH: 20,
    debounceS: 0,
    updatedBy: 'Guilherme',
    updatedAt: '2026-12-02T12:00:00.000Z',
    flowVersion: 1,
    fires24h: 0,
    pending: 0,
    lastFire: null,
  }
  assert.equal(matchText(t), 'github check_suite.completed where conclusion=failure|timed_out')
  assert.ok(matchesFilters(t, 'paused', 'github check_suite', 'timed_out'))
  assert.ok(!matchesFilters(t, 'active', '', ''))
  assert.ok(!matchesFilters(t, 'all', 'github pull_request', ''))
})
