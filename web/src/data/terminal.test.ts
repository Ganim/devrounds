import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clampSize, closeReason } from './terminal.ts'

// Why: the terminal panel tells a refusal from an ended run by the socket's close code alone (the browser hides the
// body of a refused upgrade), so the mapping is the contract with api/session-routes.ts closeWith.
test('a terminal close reads as the run ended, a DR code or a dropped connection', () => {
  assert.equal(closeReason(1000, 'ended'), null)
  assert.equal(closeReason(4201, 'DR201'), 'DR201')
  assert.equal(closeReason(4055, ''), 'DR055')
  assert.equal(closeReason(1006, ''), 'disconnected')
})

test('a terminal size is kept within what the server accepts', () => {
  assert.deepEqual(clampSize({ cols: 4.7, rows: 900 }), { cols: 20, rows: 500 })
  assert.deepEqual(clampSize({ cols: 132.9, rows: 40 }), { cols: 132, rows: 40 })
})
