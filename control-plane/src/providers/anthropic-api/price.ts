// What a Message Batches API reply cost, from its `usage`. The standard rates are the executor's session table
// (executor/crates/agent-session/src/anthropic/price.rs, USD per million tokens from
// https://platform.claude.com/docs/en/about-claude/pricing, read 2026-11-28); price.test.ts keeps the two equal. A
// batch bills every token category at half of them (https://platform.claude.com/docs/en/build-with-claude/batch-processing,
// Pricing). A model missing here is unpriced.

type Rates = { input: number; write5m: number; write1h: number; read: number; output: number }

const rates = (input: number, write5m: number, write1h: number, read: number, output: number): Rates => ({
  input,
  write5m,
  write1h,
  read,
  output,
})

const OPUS_4 = rates(5.0, 6.25, 10.0, 0.5, 25.0)
const SONNET_4 = rates(3.0, 3.75, 6.0, 0.3, 15.0)
const HAIKU_5_5 = rates(0.1, 0.125, 0.2, 0.01, 0.5)
// A Haiku 5.5 request whose prompt (input, cache reads and writes) passes 100,000 tokens pays these on all of it.
const HAIKU_5_5_LONG = rates(0.5, 0.625, 1.0, 0.05, 2.5)
const HAIKU_LONG_PROMPT = 100_000

export const TABLE: [model: string, rates: Rates][] = [
  ['claude-fable-5-2', rates(8.0, 10.0, 16.0, 0.2, 40.0)],
  ['claude-fable-5-1', rates(10.0, 12.5, 20.0, 0.25, 50.0)],
  ['claude-fable-5', rates(10.0, 12.5, 20.0, 1.0, 50.0)],
  ['claude-opus-5-5', rates(4.0, 5.0, 8.0, 0.2, 20.0)],
  ['claude-opus-5', OPUS_4],
  ['claude-opus-4-8', OPUS_4],
  ['claude-opus-4-7', OPUS_4],
  ['claude-opus-4-6', OPUS_4],
  ['claude-opus-4-5', OPUS_4],
  ['claude-sonnet-5-5', rates(2.0, 2.5, 4.0, 0.1, 10.0)],
  ['claude-sonnet-5', rates(2.0, 2.5, 4.0, 0.2, 10.0)],
  ['claude-sonnet-4-6', SONNET_4],
  ['claude-sonnet-4-5', SONNET_4],
  ['claude-haiku-5-5', HAIKU_5_5],
  ['claude-haiku-4-5', rates(1.0, 1.25, 2.0, 0.1, 5.0)],
]

const BATCH = 0.5
// `inference_geo: "us"` costs 1.1x on every token category.
const US_GEO = 1.1

// The entry of `model`: its id as listed, or with a date snapshot suffix (`claude-haiku-4-5-20251001`); a longer id
// that only starts with a listed one (`claude-opus-5-7` against `claude-opus-5`) is not it.
function entryOf(model: string): [string, Rates] | undefined {
  return TABLE.find(([id]) => model === id || new RegExp(`^${id}-\\d{8}$`).test(model))
}

/** The usage fields a reply's cost reads; absent counts are 0. */
export type Usage = {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null
  inference_geo?: string | null
}

/** What one batch reply of `model` with `usage` cost, or null for an unpriced model. */
export function batchCost(model: string, usage: Usage): number | null {
  const entry = entryOf(model)
  if (!entry) return null
  const [id, listed] = entry
  const input = usage.input_tokens ?? 0
  const read = usage.cache_read_input_tokens ?? 0
  const written = usage.cache_creation_input_tokens ?? 0
  const r = id === 'claude-haiku-5-5' && input + read + written > HAIKU_LONG_PROMPT ? HAIKU_5_5_LONG : listed
  // Writes are 5-minute ones unless the breakdown says otherwise; the client asks only for the 5-minute cache.
  const write5m = usage.cache_creation ? (usage.cache_creation.ephemeral_5m_input_tokens ?? 0) : written
  const write1h = usage.cache_creation ? (usage.cache_creation.ephemeral_1h_input_tokens ?? 0) : 0
  const usd =
    (input * r.input +
      write5m * r.write5m +
      write1h * r.write1h +
      read * r.read +
      (usage.output_tokens ?? 0) * r.output) /
    1_000_000
  return usd * BATCH * (usage.inference_geo === 'us' ? US_GEO : 1)
}

/** The most output tokens `capUsd` pays for at `model`'s batch output rate, or null for an unpriced model. */
export function outputTokensFor(model: string, capUsd: number): number | null {
  const entry = entryOf(model)
  if (!entry) return null
  // The long-prompt Haiku rate and the US multiplier are the dearest output a reply of the model can pay.
  const output = (entry[0] === 'claude-haiku-5-5' ? HAIKU_5_5_LONG : entry[1]).output * BATCH * US_GEO
  return Math.floor((capUsd * 1_000_000) / output)
}
