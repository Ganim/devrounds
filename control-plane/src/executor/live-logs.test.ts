import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LiveLogs, type LogChunk, type Watcher } from './live-logs.ts'

test('a chunk reaches a watcher only from the machine its run is placed on, in its tenant', () => {
  const logs = new LiveLogs()
  const got: string[] = []
  const chunk = (text: string): LogChunk => ({ run: 'r1', stream: 'stdout', text })
  const watcher: Watcher = { tenantId: 't1', machineId: null, send: (c) => got.push(c.text) }
  const stop = logs.watch('r1', watcher)

  // Not placed yet: no machine of the tenant may write into it.
  logs.publish('t1', 'm2', chunk('before placing'))
  watcher.machineId = 'm1'
  logs.publish('t1', 'm1', chunk('a'))
  logs.publish('t1', 'm2', chunk('other machine'))
  logs.publish('t2', 'm1', chunk('other tenant'))
  logs.publish('t1', 'm1', { ...chunk('other run'), run: 'r2' })
  stop()
  logs.publish('t1', 'm1', chunk('after stop'))

  assert.deepEqual(got, ['a'])
  assert.equal(logs.watched, 0)
})
