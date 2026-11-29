import Anthropic, { APIError } from '@anthropic-ai/sdk'
import type { MessageBatchIndividualResponse } from '@anthropic-ai/sdk/resources/messages/batches'
import type { BatchAnswer, BatchRequest, BatchStop, ModelBatchClient } from '../../engines/agent-runtime/contract.ts'
import { fail } from '../../errors/error.ts'
import { batchCost, outputTokensFor } from './price.ts'

// The Message Batches API (https://platform.claude.com/docs/en/build-with-claude/batch-processing and the
// messages/batches API reference, read 2026-11-28) for model_batch job types: every request is one Messages API call
// the API runs asynchronously, at half price, within 24 hours. The params are the executor session's first turn
// (executor/crates/agent-session/src/anthropic/wire.rs) minus what a batch refuses: `stream` and server-side
// `fallbacks` (a 400 for the whole batch). The request's custom_id is the run id, which fits ^[a-zA-Z0-9_-]{1,64}$.

export const CLIENT_ID = 'anthropic-api'
export const API_URL = 'https://api.anthropic.com'
export const DEFAULT_MODEL = 'claude-opus-5-5'
// The session's own cap per reply (wire.rs MAX_TOKENS).
const MAX_TOKENS = 64000
// Beyond the SDK's default 2: a batch call is rare and cheap to repeat, and its 429s and 529s pass.
const MAX_RETRIES = 4
// Errors a later attempt may get past (https://platform.claude.com/docs/en/api/errors).
const RETRYABLE = new Set(['api_error', 'overloaded_error', 'rate_limit_error', 'timeout_error'])

// max_tokens for the request: the session's, lowered so the run's cap pays for every output token at the batch rate.
// The input tokens are not bounded, so a long prompt can still pass a small cap.
function maxTokens(request: BatchRequest): number | null {
  const cap = request.spec.max_budget_usd
  if (cap === undefined) return MAX_TOKENS
  const tokens = outputTokensFor(request.spec.model ?? DEFAULT_MODEL, cap)
  return tokens === null ? null : Math.max(1, Math.min(MAX_TOKENS, tokens))
}

function params(request: BatchRequest, max: number): Anthropic.Messages.MessageCreateParamsNonStreaming {
  const { spec } = request
  return {
    model: spec.model ?? DEFAULT_MODEL,
    max_tokens: max,
    thinking: { type: 'adaptive' },
    // Automatic caching: requests of one job type share their system prompt; hits are best effort in a batch.
    cache_control: { type: 'ephemeral' },
    ...(spec.system === undefined ? {} : { system: spec.system }),
    messages: [{ role: 'user', content: spec.prompt }],
    ...(spec.result_schema === undefined
      ? {}
      : { output_config: { format: { type: 'json_schema', schema: spec.result_schema } } }),
  }
}

// DR556 with the HTTP status, for the engine to tell a refused request from a passing failure. The key is never in
// it: the API's error body names the problem, not the credential.
function callFailed(err: unknown): never {
  if (err instanceof APIError) {
    const reason = `HTTP ${err.status ?? 'no response'}${err.type ? ` ${err.type}` : ''}: ${err.apiMessage ?? err.message}`
    fail('DR556', { client: CLIENT_ID, reason, request_id: err.requestID ?? 'none', status: err.status ?? null })
  }
  const reason = err instanceof Error ? err.message : String(err)
  fail('DR556', { client: CLIENT_ID, reason, request_id: 'none', status: null })
}

const STOPS: Record<string, BatchStop> = {
  end_turn: 'end',
  stop_sequence: 'end',
  max_tokens: 'limit',
  model_context_window_exceeded: 'limit',
  refusal: 'refused',
}

function answerOf(line: MessageBatchIndividualResponse): BatchAnswer {
  const runId = line.custom_id
  const { result } = line
  switch (result.type) {
    case 'succeeded': {
      const { message } = result
      const stop = STOPS[message.stop_reason ?? ''] ?? 'other'
      const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      const usage = message.usage
      return {
        runId,
        kind: 'answer',
        stop,
        text,
        detail:
          stop === 'refused' ? (message.stop_details?.category ?? null) : stop === 'other' ? message.stop_reason : null,
        tokens: {
          tokensIn: usage.input_tokens,
          tokensOut: usage.output_tokens,
          cacheRead: usage.cache_read_input_tokens ?? 0,
          cacheWrite: usage.cache_creation_input_tokens ?? 0,
        },
        costUsd: batchCost(message.model, usage),
      }
    }
    case 'errored': {
      const { error } = result.error
      return {
        runId,
        kind: 'error',
        retryable: RETRYABLE.has(error.type),
        reason: `${error.type}: ${error.message}`,
        requestId: result.error.request_id,
      }
    }
    case 'expired':
      return { runId, kind: 'expired' }
    case 'canceled':
      return { runId, kind: 'canceled' }
  }
}

/** The batch client of one API key; `baseUrl` replaces api.anthropic.com (tests). */
export function messageBatches(o: { credential: string; baseUrl?: string }): ModelBatchClient {
  // Explicit key and URL, so the SDK reads neither ANTHROPIC_API_KEY nor ANTHROPIC_BASE_URL from this process.
  const client = new Anthropic({
    apiKey: o.credential,
    baseURL: o.baseUrl ?? API_URL,
    maxRetries: MAX_RETRIES,
    logLevel: 'off',
  })
  return {
    refusal(request) {
      if (maxTokens(request) !== null) return null
      return `model ${request.spec.model} has no batch price, so its per-run budget cannot bound the reply`
    },
    async submit(requests) {
      try {
        const batch = await client.messages.batches.create({
          requests: requests.map((request) => ({
            custom_id: request.runId,
            params: params(request, maxTokens(request) ?? MAX_TOKENS),
          })),
        })
        return { id: batch.id, expiresAt: new Date(batch.expires_at) }
      } catch (err) {
        callFailed(err)
      }
    },
    async ended(id) {
      try {
        return (await client.messages.batches.retrieve(id)).processing_status === 'ended'
      } catch (err) {
        callFailed(err)
      }
    },
    async *answers(id) {
      let lines: AsyncIterable<MessageBatchIndividualResponse>
      try {
        lines = await client.messages.batches.results(id)
      } catch (err) {
        callFailed(err)
      }
      for await (const line of lines) yield answerOf(line)
    },
  }
}
