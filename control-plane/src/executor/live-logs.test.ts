import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LiveLogs, type LogChunk } from './live-logs.ts'

test('a chunk reaches only watchers of its run, tenant and machine, until they unsubscribe', () => {
  const logs = new LiveLogs()
  const got: string[] = []
  const chunk = (text: string): LogChunk => ({ run: 'r1', stream: 'stdout', text })
  const stop = logs.watch('r1', { tenantId: 't1', machineId: 'm1', send: (c) => got.push(`placed:${c.text}`) })
  logs.watch('r1', { tenantId: 't1', machineId: null, send: (c) => got.push(`queued:${c.text}`) })

  logs.publish('t1', 'm1', chunk('a'))
  logs.publish('t1', 'm2', chunk('other machine'))
  logs.publish('t2', 'm1', chunk('other tenant'))
  logs.publish('t1', 'm1', { ...chunk('other run'), run: 'r2' })
  stop()
  logs.publish('t1', 'm1', chunk('b'))

  assert.deepEqual(got, ['placed:a', 'queued:a', 'queued:other machine', 'queued:b'])
  assert.equal(logs.watched, 1)
})
