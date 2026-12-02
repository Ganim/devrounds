import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activityOf, avatarOf } from './projects.ts'

const project = (key: string, name: string, online = 0, waiting = 0, running = 0) => ({
  key,
  name,
  online,
  waiting,
  running,
})

test('an avatar shows the initial, or two letters when another project shares it', () => {
  const all = [project('cm', 'clickmax'), project('co', 'Collage'), project('dr', 'DevRounds')]
  assert.deepEqual(
    all.map((p) => avatarOf(p, all)),
    ['Cl', 'Co', 'D'],
  )
})

test('the activity line names only what is going on', () => {
  assert.equal(activityOf(project('a', 'A')), '')
  assert.equal(activityOf(project('a', 'A', 1, 0, 2)), '1 session online · 2 runs running')
  assert.equal(activityOf(project('a', 'A', 3, 1)), '3 sessions online · 1 waiting for you')
})
