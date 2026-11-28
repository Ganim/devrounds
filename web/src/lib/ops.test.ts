import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countsText, countsTone, rate, sumBy, timingText } from './ops.ts'

const counts = (c: Partial<Record<'open' | 'finished' | 'failed' | 'stopped' | 'skipped', number>>) => ({
  open: 0,
  finished: 0,
  failed: 0,
  stopped: 0,
  skipped: 0,
  ...c,
})

test('a batch is open while a job is open, red once one ended red, idle when empty', () => {
  assert.equal(countsTone(counts({ open: 1, failed: 1 })), 'info')
  assert.equal(countsTone(counts({ finished: 2, skipped: 1 })), 'danger')
  assert.equal(countsTone(counts({ finished: 2 })), 'ok')
  assert.equal(countsTone(counts({})), 'idle')
  assert.equal(countsText(counts({ finished: 2, failed: 1 }), 'check'), '3 checks · 1 failed')
})

test('schedule timing and rates read as the CLI prints them', () => {
  assert.equal(timingText(7200, null), 'every 2 h')
  assert.equal(timingText(5400, null), 'every 90 min')
  assert.equal(timingText(null, '06:00'), 'daily 06:00')
  assert.equal(rate(1, 0), null)
  assert.equal(rate(1, 4), 0.25)
})

test('sumBy folds the rows of every period into one row per key', () => {
  const rows = [
    { jobType: 'lint', checks: 2, red: 1 },
    { jobType: 'test', checks: 1, red: 0 },
    { jobType: 'lint', checks: 3, red: 0 },
  ]
  assert.deepEqual(
    sumBy(rows, (r) => r.jobType, ['checks', 'red']),
    [
      { key: 'lint', checks: 5, red: 1 },
      { key: 'test', checks: 1, red: 0 },
    ],
  )
})
