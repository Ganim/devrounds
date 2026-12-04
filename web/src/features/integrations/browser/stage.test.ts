import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addressOf, pagePoint } from './stage.ts'

// Why: a wrong scale clicks a different element than the one the person saw, silently; a phone shows the picture at a
// third of its size, so the mapping is never the identity.
test('a point on the shown picture maps to the page pixel under it', () => {
  const box = { left: 100, top: 50, width: 640, height: 400 }
  const page = { width: 1280, height: 800 }
  assert.deepEqual(pagePoint(100, 50, box, page), { x: 0, y: 0 })
  assert.deepEqual(pagePoint(420, 250, box, page), { x: 640, y: 400 })
  assert.equal(pagePoint(99, 60, box, page), null)
  assert.equal(pagePoint(740, 60, box, page), null)
})

test('a typed address becomes one the drawer opens', () => {
  assert.equal(addressOf('example.com/a'), 'https://example.com/a')
  assert.equal(addressOf('localhost:4993/#/runs'), 'http://localhost:4993/#/runs')
  assert.equal(addressOf('http://app.test/'), 'http://app.test/')
  assert.equal(addressOf(' '), 'about:blank')
})
