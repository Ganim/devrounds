import assert from 'node:assert/strict'
import { test } from 'node:test'
import { routeOf } from './architect.ts'

test('a plan line picks the route; an attach with no open session falls back to a new terminal', () => {
  const open = (task: string) => (task === 'T-0001' ? 'session-1' : null)
  assert.deepEqual(routeOf('Plan\n\nRoute: group login-fixes\n', open), {
    kind: 'group',
    groupId: 'login-fixes',
    reason: 'O plano agrupa este item em "login-fixes": os itens do grupo rodam juntos.',
  })
  assert.equal(routeOf('route: attach T-0001', open).kind, 'attach')
  assert.equal(routeOf('Route: attach T-0002', open).kind, 'new')
  assert.equal(routeOf('no route line', open).kind, 'new')
})
