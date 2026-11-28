import assert from 'node:assert/strict'
import { test } from 'node:test'
import { columnOrder, moveCard, sortCards } from './board.ts'

// Why: the card order is a member pref shared across devices and phases; a move that drops the keys of the phase not
// on screen loses that member's order there, silently.

test('moving a card keeps the order of keys not on screen and puts it at the index', () => {
  const order = { todo: ['A', 'X', 'B'], done: ['Y'] }
  const shown = { todo: ['A', 'B', 'C'], done: ['D'] }
  const next = moveCard(order, shown, { key: 'C', from: 'todo', to: 'done', index: 0 })
  assert.deepEqual(next.done, ['C', 'D', 'Y'])
  assert.deepEqual(next.todo, ['A', 'B', 'X'])
  const within = moveCard(order, shown, { key: 'B', from: 'todo', to: 'todo', index: 0 })
  assert.deepEqual(within.todo, ['B', 'A', 'C', 'X'])
})

test('cards the order does not name come last by key; a column order lists every state once', () => {
  assert.deepEqual(
    sortCards(['C', 'B', 'A', 'D'], ['D', 'B'], (k) => k),
    ['D', 'B', 'A', 'C'],
  )
  assert.deepEqual(columnOrder({ order: ['done', 'bogus', 'done', 'todo'], collapsed: [] }), [
    'done',
    'todo',
    'in_progress',
    'blocked',
    'cancelled',
  ])
})
