import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionJson } from '../../data/contract.ts'
import {
  currentModel,
  groupSessions,
  moveToSection,
  reorderLayout,
  replaceSessions,
  sessionRows,
  slashMatches,
  slashQuery,
} from './sessions.ts'

// Why: the slash list opens and filters from the composer's text, and a wrong rule either hides the list or keeps it
// over the arguments being typed; the list nests children under their parent, and a filtered-out parent must not
// drop its children from view.

test('the slash list opens on a leading slash, ranks prefix matches first and closes at the first space', () => {
  assert.equal(slashQuery('/'), '')
  assert.equal(slashQuery('/com'), 'com')
  assert.equal(slashQuery('/model claude'), null)
  assert.equal(slashQuery('fix /this'), null)
  const commands = [
    { name: 'compact', description: '' },
    { name: 'context', description: '' },
    { name: 'skills', description: '' },
    { name: 'clear', description: '' },
  ]
  assert.deepEqual(
    slashMatches(commands, 'c').map((c) => c.name),
    ['compact', 'context', 'clear'],
  )
  assert.deepEqual(
    slashMatches(commands, 'ill').map((c) => c.name),
    ['skills'],
  )
})

const session = (id: string, state: SessionJson['state'], parent: string | null = null) =>
  ({ id, state, parent }) as SessionJson

test('children sit under their parent; a child whose parent is filtered out stands alone', () => {
  const all = [
    session('p', 'working'),
    session('c1', 'ended', 'p'),
    session('c2', 'working', 'p'),
    session('q', 'ended'),
  ]
  const rows = (filter: 'open' | 'ended' | 'all') =>
    sessionRows(all, filter).map((r) => `${r.child ? '-' : ''}${r.session.id}`)
  assert.deepEqual(rows('all'), ['p', '-c1', '-c2', 'q'])
  assert.deepEqual(rows('open'), ['p', '-c2'])
  assert.deepEqual(rows('ended'), ['c1', 'q'])
})

test('the model shown is the last one asked for, else the job type default', () => {
  const jobType = {
    key: 'pair',
    runtime: 'x',
    model: 'base',
    inputs: [],
    commands: [],
    models: [],
    modelCommand: 'model',
  }
  const detail = (bodies: string[]) =>
    ({ instructions: bodies.map((body) => ({ body })) }) as unknown as Parameters<typeof currentModel>[0]
  assert.equal(currentModel(detail(['hello']), jobType), 'base')
  assert.equal(currentModel(detail(['/model small', '/model large']), jobType), 'small')
})

// Why: the member's arrangement is applied on every render of a live list; a wrong rule buries new sessions, splits a
// child from its parent, or scrambles the other sections when one is dragged, and nothing on the server would notice.
test('sections keep their sessions in the member order, new sessions first, children with their parent', () => {
  const all = [
    session('new', 'working'),
    session('a', 'working'),
    session('c', 'working', 'a'),
    session('b', 'working'),
  ]
  const layout = {
    order: ['b', 'a'],
    sections: [
      { id: 's1', name: 'Mine', sessions: ['a'] },
      { id: 'r', name: 'Daily', sessions: ['gone'], routine: true },
      { id: 'e', name: 'Empty', sessions: [] },
    ],
    dismissed: [],
  }
  const groups = groupSessions(sessionRows(all, 'all'), layout).map((g) => [
    g.section?.id ?? '-',
    g.rows.map((r) => `${r.child ? '-' : ''}${r.session.id}`),
  ])
  assert.deepEqual(groups, [
    ['s1', ['a', '-c']],
    ['r', []],
    ['-', ['new', 'b']],
  ])
  const dismissed = groupSessions(sessionRows(all, 'all'), { ...layout, dismissed: ['a'] })
  assert.deepEqual(dismissed[0].rows, [])
})

test('dragging one group reorders only its sessions in the shared order', () => {
  const layout = { order: ['x', 'a', 'y', 'b'], sections: [], dismissed: [] }
  assert.deepEqual(reorderLayout(layout, ['b', 'a']).order, ['x', 'b', 'a', 'y'])
  assert.deepEqual(reorderLayout({ ...layout, order: [] }, ['b', 'a']).order, ['b', 'a'])
  const moved = moveToSection({ ...layout, sections: [{ id: 's', name: 'S', sessions: ['a'] }] }, 'a', null)
  assert.deepEqual(moved.sections[0].sessions, [])
})

test('opening a routine again puts each fresh session where the old one was, so the routine does not grow', () => {
  const layout = {
    order: ['x', 'a', 'b'],
    sections: [{ id: 'r', name: 'R', sessions: ['a', 'b'], routine: true }],
    dismissed: [],
  }
  const next = replaceSessions(layout, new Map([['a', 'a2']]))
  assert.deepEqual(next.sections[0].sessions, ['a2', 'b'])
  assert.deepEqual(next.order, ['x', 'a2', 'b'])
})
