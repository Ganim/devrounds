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
  logs.place('r1', watcher, 'm1')
  logs.publish('t1', 'm1', chunk('a'))
  logs.publish('t1', 'm2', chunk('other machine'))
  logs.publish('t2', 'm1', chunk('other tenant'))
  logs.publish('t1', 'm1', { ...chunk('other run'), run: 'r2' })
  stop()
  logs.publish('t1', 'm1', chunk('after stop'))

  assert.deepEqual(got, ['a'])
  assert.equal(logs.watched, 0)
})

test('a machine is told to send a run only while someone watches it there, and again on a new session', () => {
  const told: string[] = []
  const logs = new LiveLogs((machineId, message) => told.push(`${machineId} ${message.type} ${message.run}`))
  const a: Watcher = { tenantId: 't1', machineId: null, send: () => {} }
  const b: Watcher = { tenantId: 't1', machineId: null, send: () => {} }
  const stopA = logs.watch('r1', a)
  // Not placed: no machine holds it yet.
  assert.deepEqual(told, [])
  logs.place('r1', a, 'm1')
  const stopB = logs.watch('r1', b)
  logs.place('r1', b, 'm1')
  stopA()
  // Still watched by b on m1: nothing new.
  assert.deepEqual(told, ['m1 LogWatch r1'])
  logs.reopen('m1')
  logs.reopen('m2')
  stopB()
  assert.deepEqual(told, ['m1 LogWatch r1', 'm1 LogWatch r1', 'm1 LogUnwatch r1'])
  logs.reopen('m1')
  assert.equal(told.length, 3)
})
