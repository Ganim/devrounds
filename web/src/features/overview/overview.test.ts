import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attentionItems, capOf } from './overview.ts'

const NOTHING = {
  parkedFlowRuns: 0,
  sessionsAsking: 0,
  conventionsProposal: null,
  visualProposals: 0,
  patrolsToConfirm: 0,
  overBudget: [],
  openFindings: 0,
}

// Why: an empty list reads as "nothing waits for you"; a kind dropped or a zero shown would mislead the person.
test('attention lists only what waits, held-up runs before decisions and findings', () => {
  assert.deepEqual(attentionItems(NOTHING), [])
  const items = attentionItems({ ...NOTHING, openFindings: 3, conventionsProposal: 4, parkedFlowRuns: 1 })
  assert.deepEqual(
    items.map((i) => [i.key, i.title]),
    [
      ['parked', '1 flow run parked'],
      ['conventions', 'Conventions proposal 4 to decide'],
      ['findings', '3 open findings'],
    ],
  )
})

test('a budget cap is blank for none, a number above 0, or invalid', () => {
  assert.equal(capOf(' '), null)
  assert.equal(capOf('0'), 'invalid')
  assert.equal(capOf('2.5'), 2.5)
  assert.equal(capOf('-1'), 'invalid')
  assert.equal(capOf('ten'), 'invalid')
})
