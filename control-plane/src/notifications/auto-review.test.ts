import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AutoReviewCandidate, autoReviewPicks, autoReviewReady } from './auto-review.ts'

// Why: a wrong rule here posts an RFR for a pull request that cannot merge, or twice for two that conflict, into a
// team channel, and nothing on the server notices.
const ready = (id: string, over: Partial<AutoReviewCandidate> = {}): AutoReviewCandidate => ({
  id,
  state: 'open',
  draft: false,
  ci: 'success',
  review: null,
  mergeable: true,
  detail: {
    kody: 'approved',
    threads: { kody: 0, human: 0 },
    reviewers: { approved: [], changes: [] },
    failing: [],
    headAt: null,
  },
  headSha: 'abc',
  url: `https://host/${id}`,
  posted: false,
  ...over,
})

test('a pull request is ready only when open, green, approved by Kody, with no thread and mergeable', () => {
  assert.equal(autoReviewReady(ready('a')), true)
  assert.equal(autoReviewReady(ready('a', { draft: true })), false)
  assert.equal(autoReviewReady(ready('a', { ci: 'pending' })), false)
  assert.equal(autoReviewReady(ready('a', { mergeable: null })), false)
  assert.equal(autoReviewReady(ready('a', { review: 'changes_requested' })), false)
  const threads = { kody: 0, human: 1 }
  const open = ready('a').detail
  assert.equal(autoReviewReady(ready('a', { detail: open && { ...open, threads } })), false)
  assert.equal(autoReviewReady(ready('a', { detail: null })), false)
})

test('of two pull requests that change the same files only the first in merge order is posted, and not while a neighbour has one', () => {
  const map = { order: ['a', 'b', 'c'], overlaps: [{ a: 'a', b: 'b' }] }
  assert.deepEqual(autoReviewPicks([ready('a'), ready('b'), ready('c')], map), ['a', 'c'])
  assert.deepEqual(autoReviewPicks([ready('a', { posted: true }), ready('b'), ready('c')], map), ['c'])
  // The first one is not ready yet: the next ready one goes first, as cx-env does.
  assert.deepEqual(autoReviewPicks([ready('a', { ci: 'pending' }), ready('b'), ready('c')], map), ['b', 'c'])
  // Outside the map (its files were not read): never a candidate.
  assert.deepEqual(autoReviewPicks([ready('z')], map), [])
})
