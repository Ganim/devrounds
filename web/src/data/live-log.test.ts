import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendLive, settleLive } from './live-log.ts'

test('a stored page takes its lines out of the live ones, whatever order the streams interleave in', () => {
  // Sent live as stdout then stderr; stored as written: err between the two stdout lines.
  const live = appendLive(appendLive([], ['a', 'b']), ['err'])
  assert.deepEqual(settleLive(live, ['a', 'err']), ['b'])
  assert.deepEqual(settleLive(['b'], ['b', 'c']), [])
})
