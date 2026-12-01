import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionJson } from '../../data/contract.ts'
import { currentModel, sessionRows, slashMatches, slashQuery } from './sessions.ts'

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
