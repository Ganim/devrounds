import assert from 'node:assert/strict'
import { test } from 'node:test'
import { axisOf, place, ticksOf } from './gantt.ts'
import { type MergeFacts, mergeReadiness, orderOf, overlapsOf } from './merge.ts'

// Why: the merge box decides whether a person may click Merge on a shared branch, and the Gantt draws each try where
// it happened; a wrong rule here merges what should wait or shows a try at the wrong time, both without an error.

const ready: MergeFacts = {
  state: 'open',
  draft: false,
  headSha: 'a'.repeat(40),
  mergeable: true,
  ci: 'success',
  review: 'approved',
  behind: false,
}

test('the merge box blocks anything not approved, green and up to date, and only warns about unknowns', () => {
  assert.deepEqual(mergeReadiness(ready), { blocked: null, warnings: [] })
  assert.equal(mergeReadiness({ ...ready, state: 'merged' }).blocked, 'It is merged.')
  assert.match(mergeReadiness({ ...ready, draft: true }).blocked ?? '', /draft/)
  assert.match(mergeReadiness({ ...ready, mergeable: false }).blocked ?? '', /conflicts with its base/)
  assert.match(mergeReadiness({ ...ready, ci: 'failure' }).blocked ?? '', /CI failed/)
  assert.match(mergeReadiness({ ...ready, review: 'changes_requested' }).blocked ?? '', /Changes were requested/)
  assert.match(mergeReadiness({ ...ready, ci: 'pending' }).blocked ?? '', /CI is still running/)
  assert.match(mergeReadiness({ ...ready, review: null }).blocked ?? '', /Not approved yet/)
  assert.match(mergeReadiness({ ...ready, behind: true }).blocked ?? '', /behind its base/)
  assert.deepEqual(mergeReadiness({ ...ready, ci: null, mergeable: null }), {
    blocked: null,
    warnings: ['No CI reported on its head.', 'The host has not worked out whether it merges cleanly.'],
  })
})

test('overlaps and merge order are read per pull request and per repository', () => {
  const pr = (id: string, number: number, repo = 'acme/app') => ({ id, number, title: id, repo, mergeable: null })
  const map = {
    pullRequests: [pr('a', 1), pr('b', 2), pr('c', 3), pr('x', 9, 'acme/other')],
    overlaps: [{ a: 'a', b: 'b', files: ['src/s.ts'], more: 0 }],
    order: ['c', 'a', 'b', 'x'],
    skipped: [],
  }
  assert.deepEqual(overlapsOf(map, 'b'), [{ id: 'a', number: 1, title: 'a', files: ['src/s.ts'], more: 0 }])
  assert.deepEqual(overlapsOf(map, 'c'), [])
  assert.deepEqual(orderOf(map, 'b'), { place: 3, of: 3 })
  assert.deepEqual(orderOf(map, 'x'), { place: 1, of: 1 })
  assert.equal(orderOf(map, 'nope'), null)
})

test('a Gantt span sits where it ran on the shared axis; an open one runs to now', () => {
  const now = 10_000
  const spans = [
    { start: 0, end: 4_000 },
    { start: 5_000, end: null },
  ]
  const axis = axisOf(spans, now)
  assert.deepEqual(axis, { from: 0, to: 10_000 })
  assert.deepEqual(place(spans[0], axis, now), { left: 0, width: 40, open: false })
  assert.deepEqual(place(spans[1], axis, now), { left: 50, width: 50, open: true })
  // A zero-length span still shows, and never runs past the track.
  assert.deepEqual(place({ start: 10_000, end: 10_000 }, axis, now), { left: 99.4, width: 0.6, open: false })
  assert.deepEqual(
    ticksOf(axis).map((t) => t.at),
    [0, 5_000],
  )
})
