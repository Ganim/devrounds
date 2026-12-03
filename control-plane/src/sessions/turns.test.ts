import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lastAnswer } from './turns.ts'

// The transcript is Claude Code's own format, which changes without notice; a wrong reading shows the session modal
// an old answer, or tool output as if the agent had said it, and fails nothing else. Lines in its 2026-12 shape.
const transcript = (lines: unknown[]) => lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')
const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })

test('lastAnswer keeps only what the agent said since the last prompt', () => {
  const text = transcript([
    'ut":"cut"}]}}',
    { type: 'user', message: { content: 'primeiro pedido' } },
    said('resposta antiga'),
    { type: 'user', message: { content: [{ type: 'text', text: 'segundo pedido' }] } },
    said('Vou olhar.'),
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] } },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagente' }] } },
    said('Pronto: **feito**.'),
  ])
  assert.equal(lastAnswer(text), 'Vou olhar.\n\nPronto: **feito**.')
})

test('lastAnswer is null for a turn of only tool calls', () => {
  const text = transcript([
    { type: 'user', message: { content: 'rode o gate' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
  ])
  assert.equal(lastAnswer(text), null)
})
