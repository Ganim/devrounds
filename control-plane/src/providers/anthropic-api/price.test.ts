import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { EXECUTOR } from '../../test-support/rust-files.ts'
import { batchCost, outputTokensFor, TABLE } from './price.ts'

// The batch prices are the executor session's table at half (price.ts); a model added or repriced on one side only
// would bill batch runs differently from session runs of the same job type.
test("the batch price table is the executor session's", async () => {
  const rust = await readFile(join(EXECUTOR, 'crates/agent-session/src/anthropic/price.rs'), 'utf8')
  const numbers = (list: string) => list.split(',').map((n) => Number(n.trim()))
  const named = new Map(
    [...rust.matchAll(/const (\w+): Rates = rates\(([^)]*)\);/g)].map(([, name, list]) => [name, numbers(list)]),
  )
  const table = rust.slice(rust.indexOf('const TABLE'), rust.indexOf('];', rust.indexOf('const TABLE')))
  const rows = [...table.matchAll(/\("([^"]+)",\s*(?:rates\(([^)]*)\)|(\w+))\)/g)].map(([, id, list, name]) => [
    id,
    list === undefined ? named.get(name) : numbers(list),
  ])
  assert.ok(rows.length > 0)
  assert.deepEqual(
    TABLE.map(([id, r]) => [id, [r.input, r.write5m, r.write1h, r.read, r.output]]),
    rows,
  )
})

test('a batch reply costs half the listed rates, and a cap bounds its output at the dearest of them', () => {
  // claude-opus-5-5: $4 input, $20 output per MTok listed.
  assert.equal(batchCost('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 100_000 }), 3)
  assert.equal(batchCost('claude-opus-5-5-20261101', { input_tokens: 1_000_000 }), 2)
  assert.equal(batchCost('claude-opus-5-7', { input_tokens: 1 }), null)
  // $10 per MTok of batch output, times 1.1 for a US-only reply.
  assert.equal(outputTokensFor('claude-opus-5-5', 0.011), 1000)
})
