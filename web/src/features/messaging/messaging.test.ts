import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emojiOf, startsGroup, textParts } from './messaging.ts'

// Why: a message's text becomes links and mention chips in the browser. A link rule that took another scheme would
// render a `javascript:` URL someone typed as a live link; a wrong mention split drops or repeats text silently.

test('only https links become links, and the longest mentioned name wins', () => {
  const parts = textParts('ping @Ana Souza and @Ana: see https://example.com/a?b=1. not javascript:alert(1)', [
    { name: 'Ana', me: false },
    { name: 'Ana Souza', me: true },
  ])
  assert.deepEqual(
    parts.map((p) => [p.kind, p.text]),
    [
      ['text', 'ping '],
      ['mention', '@Ana Souza'],
      ['text', ' and '],
      ['mention', '@Ana'],
      ['text', ': see '],
      ['link', 'https://example.com/a?b=1'],
      ['text', '. not javascript:alert(1)'],
    ],
  )
  assert.equal(
    parts.map((p) => p.text).join(''),
    'ping @Ana Souza and @Ana: see https://example.com/a?b=1. not javascript:alert(1)',
  )
  assert.deepEqual(
    parts.filter((p) => p.kind === 'mention').map((p) => p.kind === 'mention' && p.me),
    [true, false],
  )
})

test('messages group by author within five minutes, and reactions drop their skin tone', () => {
  const at = Date.UTC(2026, 11, 1, 12)
  assert.equal(startsGroup(undefined, { author: 'Ana', at }), true)
  assert.equal(startsGroup({ author: 'Ana', at }, { author: 'Ana', at: at + 60_000 }), false)
  assert.equal(startsGroup({ author: 'Ana', at }, { author: 'Bia', at: at + 60_000 }), true)
  assert.equal(startsGroup({ author: 'Ana', at }, { author: 'Ana', at: at + 6 * 60_000 }), true)
  assert.equal(emojiOf('+1::skin-tone-3'), '👍')
  assert.equal(emojiOf('custom_party'), null)
})
