import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { Sessions } from '../../executor/gateway.ts'
import { putJobType } from '../../job-types/service.ts'
import { submitBatch } from '../../jobs/enqueue.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { stopRun } from '../../runs/dispatch.ts'
import { runView } from '../../runs/view.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { type IsolatedTestDb, isolatedTestDb } from '../../test-support/db.ts'
import { ModelBatches } from './batches.ts'

// Criterion 3 of P4-T21: a bulk triage goes through the Message Batches API and each answer lands on its own run.
// The API is a fake on loopback speaking the documented shapes (POST /v1/messages/batches, GET of the batch, its
// results_url as JSONL in any order); the SDK and everything past it are real.

const projectKey = 'devrounds'
const tenantWide = { project: null, environment: 'default' }
const schema = {
  type: 'object',
  properties: { class: { type: 'string' }, evidence: { type: 'string' } },
  required: ['class', 'evidence'],
  additionalProperties: false,
}

type BatchParams = { model: string; max_tokens: number; messages: { role: string; content: string }[] } & Record<
  string,
  unknown
>
type Line = { custom_id: string; result: Record<string, unknown> }

// The fake API: one batch at a time; `answer` builds each request's result line once the test ends the batch.
const api = {
  submits: [] as { key: string | undefined; requests: { custom_id: string; params: BatchParams }[] }[],
  submitStatus: 200,
  ended: false,
  answer: (_request: { custom_id: string; params: BatchParams }): Line['result'] => ({ type: 'expired' }),
}

let t: IsolatedTestDb
let server: Server
let base: string
let batches: ModelBatches
const vault = new Vault(kekFromBytes(randomBytes(32)))
const sessions = new Sessions()

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
}

function batchObject(id: string) {
  return {
    id,
    type: 'message_batch',
    processing_status: api.ended ? 'ended' : 'in_progress',
    request_counts: { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    created_at: '2026-11-28T10:00:00Z',
    expires_at: '2026-11-29T10:00:00Z',
    ended_at: api.ended ? '2026-11-28T11:00:00Z' : null,
    cancel_initiated_at: null,
    archived_at: null,
    results_url: api.ended ? `${base}/v1/messages/batches/${id}/results` : null,
  }
}

before(async () => {
  // Its own database: a tick reads every tenant's batch work, which another file's tenants must not feed.
  t = await isolatedTestDb('model_batches')
  // What an earlier run of this file left open has secrets under another KEK; it would only fail every tick.
  await sql`update model_batches set state = 'failed', next_poll_at = null where state in ('submitting', 'in_progress')`.execute(
    t.admin,
  )
  await sql`update runs set state = 'failed', finished_at = now(), failure_class = 'infra'
    where state in ('queued', 'running')
      and job_type_id in (select id from job_types where agent ->> 'model_batch' = 'true')`.execute(t.admin)
  server = createServer(async (req, res) => {
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_fake' })
      res.end(JSON.stringify(value))
    }
    const url = req.url ?? ''
    if (req.method === 'POST' && url === '/v1/messages/batches') {
      const sent = (await body(req)) as { requests: { custom_id: string; params: BatchParams }[] }
      // The SDK sends the API key as a bearer token.
      api.submits.push({ key: req.headers.authorization?.replace(/^Bearer /, ''), requests: sent.requests })
      if (api.submitStatus !== 200) {
        json(api.submitStatus, {
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
          request_id: 'req_fake',
        })
        return
      }
      json(200, batchObject(`msgbatch_${api.submits.length}`))
      return
    }
    const results = url.match(/^\/v1\/messages\/batches\/(msgbatch_\d+)\/results$/)
    if (req.method === 'GET' && results) {
      const sent = api.submits[Number(results[1].split('_')[1]) - 1]
      // Any order, as the API says: the custom_id is what pairs a line with its request.
      const lines = sent.requests
        .map((request) => ({ custom_id: request.custom_id, result: api.answer(request) }))
        .sort((a, b) => (a.custom_id.slice(-4) < b.custom_id.slice(-4) ? -1 : 1))
      res.writeHead(200, { 'content-type': 'application/binary' })
      res.end(lines.map((line) => JSON.stringify(line)).join('\n'))
      return
    }
    const batch = url.match(/^\/v1\/messages\/batches\/(msgbatch_\d+)$/)
    if (req.method === 'GET' && batch) {
      json(200, batchObject(batch[1]))
      return
    }
    json(404, { type: 'error', error: { type: 'not_found_error', message: url } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  batches = new ModelBatches({
    db: t.db,
    vault,
    // A refused submit warns; the test reads the runs instead.
    log: { warn: () => {}, error: console.error },
    tickMs: 600_000,
    pollS: 0,
    baseUrls: { 'anthropic-api': base },
  })
})

after(async () => {
  await batches.stop()
  await new Promise((resolve) => server.close(resolve))
})

async function setup(key: string, items: number) {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, {
    key: 'triage',
    env: ['PATH'],
    timeout_s: 600,
    agent: {
      runtime: 'anthropic-api',
      prompt: 'Triage this failure: {{input.log}}',
      model_batch: true,
      result: { kind: 'json', schema },
    },
  })
  await setSecret(ctx, vault, { name: 'anthropic-api-key', scope: tenantWide, value: key })
  await grantSecret(ctx, 'anthropic-api-key', tenantWide, { provider: 'anthropic-api' })
  const jobs = Array.from({ length: items }, (_, i) => ({
    ref: `item-${i}`,
    job_type: 'triage',
    cwd: 'C:\\work',
    input: { log: `failure ${i}` },
  }))
  const batch = await submitBatch(ctx, projectKey, { jobs })
  // In item order: the view lists the jobs by ref, so item-10 before item-2.
  const runs = jobs.map(({ ref }) => batch.jobs.find((job) => job.ref === ref)?.runId as string)
  return { ctx, runs }
}

const succeeded = (text: string, stop = 'end_turn', extra: Record<string, unknown> = {}) => ({
  type: 'succeeded',
  message: {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text }],
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    ...extra,
  },
})

test('a bulk triage of 50 items goes through one batch and lands each answer on its own run', async () => {
  const key = 'sk-ant-batch-canary-7d41c2'
  const { ctx, runs } = await setup(key, 50)
  api.submits = []
  api.ended = false
  api.submitStatus = 200

  await batches.tick()
  assert.equal(api.submits.length, 1)
  const [sent] = api.submits
  assert.equal(sent.key, key)
  assert.deepEqual(sent.requests.map((r) => r.custom_id).sort(), [...runs].sort())
  const first = sent.requests.find((r) => r.custom_id === runs[7])
  assert.equal(first?.params.model, 'claude-opus-5-5')
  assert.equal(first?.params.stream, undefined)
  assert.deepEqual(first?.params.messages, [{ role: 'user', content: 'Triage this failure: failure 7' }])
  assert.deepEqual(first?.params.output_config, { format: { type: 'json_schema', schema } })
  for (const id of runs) {
    const view = await runView(ctx, id)
    assert.equal(view.state, 'running')
    assert.equal(view.machine, null)
  }

  // Polled while the provider works: nothing lands.
  await batches.tick()
  assert.equal((await runView(ctx, runs[10])).state, 'running')

  // A run stopped while in the batch ends at once; its answer later only records what it cost.
  assert.equal((await stopRun(ctx, sessions, runs[4], projectKey)).state, 'stopped')

  const item = (id: string) => runs.indexOf(id)
  api.answer = (request) => {
    const i = item(request.custom_id)
    if (i === 0) return succeeded('', 'refusal', { stop_details: { type: 'refusal', category: 'cyber' } })
    if (i === 1) {
      return {
        type: 'errored',
        error: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_x' },
      }
    }
    if (i === 2) return { type: 'expired' }
    // The model echoes the key: the stored result must not.
    if (i === 3) return succeeded(JSON.stringify({ class: 'leak', evidence: `found ${key} in the log` }))
    return succeeded(
      JSON.stringify({
        class: 'flaky',
        evidence: request.params.messages[0].content.replace('Triage this failure: ', ''),
      }),
    )
  }
  api.ended = true
  await batches.tick()

  for (const [i, id] of runs.entries()) {
    const view = await runView(ctx, id)
    assert.ok(!JSON.stringify(view).includes(key), `run ${i} shows the key`)
    if (i === 0) {
      assert.equal(view.state, 'failed')
      assert.equal(view.outcome.failureClass, 'unclassified')
      assert.match(view.outcome.failureSummary ?? '', /^DR557 .*cyber/)
      continue
    }
    if (i === 1 || i === 2) {
      assert.equal(view.state, 'failed')
      assert.equal(view.outcome.failureClass, 'infra')
      continue
    }
    if (i === 4) {
      assert.equal(view.state, 'stopped')
      assert.equal(view.agent?.usage?.costUsd, 0.004)
      assert.equal(view.agent?.result, null)
      continue
    }
    assert.equal(view.state, 'finished', `run ${i}`)
    // claude-opus-5-5 at half its $4 input and $20 output per MTok: (1000 × 4 + 200 × 20) / 1e6 / 2.
    assert.deepEqual(view.agent?.usage, {
      source: 'result',
      tokensIn: 1000,
      tokensOut: 200,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0.004,
    })
    if (i === 3) {
      assert.deepEqual(view.agent?.result?.data, {
        value: { class: 'leak', evidence: 'found [secret:anthropic-api-key] in the log' },
      })
      continue
    }
    assert.deepEqual(view.agent?.result, {
      label: 'json',
      data: { value: { class: 'flaky', evidence: `failure ${i}` } },
    })
  }
  const done = await t.admin
    .selectFrom('model_batches')
    .select(['state', 'requests'])
    .where('tenant_id', '=', ctx.tenantId)
    .execute()
  assert.deepEqual(done, [{ state: 'ended', requests: 50 }])

  // A repeated read of the results changes nothing.
  await batches.tick()
  assert.equal(api.submits.length, 1)
})

test('a batch the API refuses fails its runs as environment, with the key out of the summary', async () => {
  const key = 'sk-ant-batch-refused-91ab3e'
  const { ctx, runs } = await setup(key, 3)
  api.submits = []
  api.ended = false
  api.submitStatus = 401
  await batches.tick()
  api.submitStatus = 200
  assert.equal(api.submits.length, 1)
  for (const id of runs) {
    const view = await runView(ctx, id)
    assert.equal(view.state, 'failed')
    assert.equal(view.outcome.failureClass, 'environment')
    assert.match(view.outcome.failureSummary ?? '', /^DR556 .*HTTP 401/)
    assert.ok(!JSON.stringify(view).includes(key))
  }
})
