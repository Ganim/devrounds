import type { Updateable } from 'kysely'
import { type Kysely, sql } from 'kysely'
import type { Database, RunsTable } from '../../db/schema.ts'
import { DevRoundsError, explain } from '../../errors/error.ts'
import { secretEnvName } from '../../job-types/file.ts'
import { settledRuns, settleJob } from '../../jobs/outcome.ts'
import type { Trx } from '../../planning/resolve.ts'
import type { Classification } from '../../runs/classify.ts'
import { batchLaunch, type Refusal, runEvents } from '../../runs/dispatch.ts'
import { nextRunState } from '../../runs/states.ts'
import { notifyScheduler } from '../../scheduler/notify.ts'
import type { SchedulerLog } from '../../scheduler/scheduler.ts'
import { type Redactor, redactor } from '../../secrets/redact.ts'
import { runRedactor, runSecretValue } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { findAgentRuntime } from '../registry.ts'
import type { AgentDef, BatchAnswer, BatchRequest, ModelBatchClient, SessionRuntimeProvider } from './contract.ts'
import { fitText, RESULT_DATA_MAX } from './engine.ts'
import { storeRunResult } from './results.ts'
import { RUN_AGENT } from './run-agent.ts'

// Model batches (P4-T21): the runs of a job type with `model_batch: true` never go to an executor. Each tick sends the
// queued ones to their provider's batch API, many runs per request, then polls each submitted batch and, once it
// ended, lands every answer on its run the way a session's final answer would: usage and cost, the result (through
// storeRunResult, so redacted like a reported one), the run's end and its job's settlement. The provider holds the
// requests for up to a day, at half the price of a live call.
//
// A batch has no machine, so what a machine enforces does not apply: memory needs and queue concurrency caps. A daily
// agent budget is checked when the runs are sent, not between them, so one batch can pass it by its own size.

// Runs per batch request; the providers' own caps are far higher (100,000 requests or 256 MB for one).
const MAX_RUNS_PER_BATCH = 1000
// A batch still `submitting` this long after it was written lost its control plane mid-call: the SDK's own timeout
// and retries end well before.
const STALE_SUBMIT_MS = 30 * 60_000
const DEFAULT_POLL_S = 60
const SUMMARY_MAX = 2000

const BATCHED = sql<boolean>`coalesce(jt.agent ->> 'model_batch', 'false') = 'true'`

export type ModelBatchesOptions = {
  db: Kysely<Database>
  vault: Vault
  log: SchedulerLog
  tickMs: number
  // Seconds between two looks at a batch the provider is still working on.
  pollS?: number
  // Per provider id, the endpoint that replaces the provider's own (tests).
  baseUrls?: Record<string, string>
}

type Batched = SessionRuntimeProvider & { batches: NonNullable<SessionRuntimeProvider['batches']> }

function batchProvider(id: string): Batched | null {
  const provider = findAgentRuntime(id)
  if (provider?.mode !== 'session' || !provider.batches) return null
  if (!provider.manifest.capabilities.includes('model-batch')) return null
  return provider as Batched
}

// The vault name of the provider's model credential: the manifest secret delivered as its credentialEnv.
function credentialSecret(provider: Batched): string | null {
  const secret = provider.manifest.secrets.find((s) => (s.as ?? secretEnvName(s.name)) === provider.credentialEnv)
  return secret?.name ?? null
}

const cut = (text: string) => (text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text)

// DR556 with the HTTP status the provider put in it: a 4xx other than a timeout or a rate limit is the request's or
// the key's fault and will fail again (environment); anything else may pass later (infra).
function callFailure(err: unknown, redact: Redactor): Refusal {
  if (!(err instanceof DevRoundsError)) {
    return { failureClass: 'infra', summary: cut(redact(err instanceof Error ? err.message : String(err))) }
  }
  const status = typeof err.data.status === 'number' ? err.data.status : null
  const refused = status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429
  return {
    failureClass: refused ? 'environment' : 'infra',
    summary: cut(redact(`${err.code} ${explain(err.code, err.data).text}`)),
  }
}

type Group = { projectId: string; provider: Batched; credential: string; requests: BatchRequest[] }

/**
 * Sends and collects model batches. Ticks run one at a time on `tickMs`; `tick()` runs one at once (tests). Each
 * tenant's work is in its own transactions, read through model_batch_tenants (0038) across tenants first.
 */
export class ModelBatches {
  readonly #o: ModelBatchesOptions
  readonly #pollS: number
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #stopped = false

  constructor(o: ModelBatchesOptions) {
    this.#o = o
    this.#pollS = o.pollS ?? DEFAULT_POLL_S
  }

  start(): void {
    if (this.#stopped) return
    this.#timer = setInterval(() => void this.tick(), this.#o.tickMs)
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#timer)
    while (this.#running) await this.#running
  }

  /** One pass over every tenant with batch work; a tick already running is waited for instead. */
  tick(): Promise<void> {
    if (this.#stopped) return Promise.resolve()
    this.#running ??= this.#pass().finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  async #pass(): Promise<void> {
    let tenants: string[]
    try {
      const { rows } = await sql<{ tenant_id: string }>`select tenant_id from model_batch_tenants()`.execute(this.#o.db)
      tenants = rows.map((row) => row.tenant_id)
    } catch (err) {
      this.#o.log.error({ err }, 'model batch tick failed')
      return
    }
    for (const tenantId of tenants) {
      if (this.#stopped) return
      try {
        await this.#submit(tenantId)
        await this.#collect(tenantId)
      } catch (err) {
        // The database, usually; every step is its own transaction, so the next tick goes on from what committed.
        this.#o.log.error({ err, tenantId }, 'model batch tick failed')
      }
    }
  }

  // Every queued run of a batch job type that may start, grouped into one batch per project, provider and credential.
  async #submit(tenantId: string): Promise<void> {
    for (;;) {
      const taken = await withTenant(this.#o.db, tenantId, (trx) => this.#take(trx, tenantId))
      for (const id of taken.changed) runEvents.emit('changed', id)
      for (const batch of taken.batches) await this.#send(tenantId, batch)
      if (!taken.more || this.#stopped) return
    }
  }

  async #take(trx: Trx, tenantId: string) {
    const { rows } = await sql<{ id: string; project_id: string }>`
      select r.id, r.project_id
      from runs r
      join jobs j on j.id = r.job_id
      join job_types jt on jt.id = r.job_type_id
      join queues q on q.id = j.queue_id
      join projects p on p.id = r.project_id
      where r.state = 'queued' and r.not_before <= now() and jt.agent is not null and ${BATCHED}
        -- A paused queue holds its batch runs as claim_run holds the others (0057), a paused despacho all of them (0064).
        and not q.paused
        and p.dispatch_paused_reason is null
        and not exists (
          select 1 from job_dependencies d join jobs dj on dj.id = d.depends_on_job_id
          where d.job_id = j.id and dj.state <> 'finished'
        )
        and not public.run_over_budget(r.id)
      order by r.prioritized_at desc nulls last, r.queued_at, r.id
      limit ${MAX_RUNS_PER_BATCH}
      for update of r skip locked`.execute(trx)
    const changed: string[] = []
    const groups = new Map<string, Group>()
    for (const row of rows) {
      const prepared = await this.#prepare(trx, tenantId, row.id)
      if ('summary' in prepared) {
        changed.push(...(await refuse(trx, tenantId, row.id, prepared)))
        continue
      }
      const { provider, credential, request } = prepared
      // The credential only keys the map in memory: runs of one key share one batch.
      const key = JSON.stringify([row.project_id, provider.manifest.id, credential])
      const group = groups.get(key) ?? { projectId: row.project_id, provider, credential, requests: [] }
      group.requests.push(request)
      groups.set(key, group)
    }
    const batches: (Group & { id: string })[] = []
    for (const group of groups.values()) {
      const { id } = await trx
        .insertInto('model_batches')
        .values({
          tenant_id: tenantId,
          project_id: group.projectId,
          provider: group.provider.manifest.id,
          requests: group.requests.length,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const runIds = group.requests.map((request) => request.runId)
      const next = nextRunState('queued', 'batch', runIds[0])
      await trx
        .updateTable('runs')
        .set({ state: next.state, started_at: sql<Date>`now()`, model_batch_id: id })
        .where('id', 'in', runIds)
        .execute()
      changed.push(...runIds)
      batches.push({ ...group, id })
    }
    return { batches, changed, more: rows.length === MAX_RUNS_PER_BATCH }
  }

  async #prepare(
    trx: Trx,
    tenantId: string,
    runId: string,
  ): Promise<{ provider: Batched; credential: string; request: BatchRequest } | Refusal> {
    const launch = await batchLaunch(trx, tenantId, runId, this.#o.vault)
    if ('summary' in launch) return launch
    const provider = batchProvider(launch.provider)
    if (!provider) return { failureClass: 'environment', summary: 'its agent runtime has no batch API' }
    const request = { runId, spec: launch.spec }
    const refused = this.#client(provider, launch.credential).refusal(request)
    if (refused !== null) return { failureClass: 'environment', summary: refused }
    return { provider, credential: launch.credential, request }
  }

  #client(provider: Batched, credential: string): ModelBatchClient {
    const baseUrl = this.#o.baseUrls?.[provider.manifest.id]
    return provider.batches({ credential, ...(baseUrl === undefined ? {} : { baseUrl }) })
  }

  // The HTTP call, after the runs and the batch row committed: a run is never sent twice, and a control plane that
  // stops mid-call leaves the row `submitting` for #collect to end.
  async #send(tenantId: string, batch: Group & { id: string }): Promise<void> {
    let submitted: { id: string; expiresAt: Date | null }
    try {
      submitted = await this.#client(batch.provider, batch.credential).submit(batch.requests)
    } catch (err) {
      const secret = credentialSecret(batch.provider) ?? 'model-credential'
      const failure = callFailure(err, redactor([{ name: secret, value: batch.credential }]))
      this.#o.log.warn({ batch: batch.id, summary: failure.summary }, 'model batch submit failed')
      await this.#failBatch(tenantId, batch.id, failure)
      return
    }
    await withTenant(this.#o.db, tenantId, (trx) =>
      trx
        .updateTable('model_batches')
        .set({
          state: 'in_progress',
          external_id: submitted.id,
          submitted_at: sql<Date>`now()`,
          expires_at: submitted.expiresAt,
          next_poll_at: sql<Date>`now() + make_interval(secs => ${this.#pollS})`,
        })
        .where('id', '=', batch.id)
        .execute(),
    )
  }

  // Polls every open batch of the tenant that is due and lands the answers of each one that ended.
  async #collect(tenantId: string): Promise<void> {
    const open = await withTenant(this.#o.db, tenantId, (trx) =>
      trx
        .selectFrom('model_batches')
        .select(['id', 'provider', 'state', 'external_id', 'created_at'])
        .where((eb) =>
          eb.or([
            eb.and([eb('state', '=', 'in_progress'), eb('next_poll_at', '<=', sql<Date>`now()`)]),
            eb.and([
              eb('state', '=', 'submitting'),
              eb('created_at', '<', sql<Date>`now() - make_interval(secs => ${STALE_SUBMIT_MS / 1000})`),
            ]),
          ]),
        )
        .orderBy('created_at')
        .execute(),
    )
    for (const batch of open) {
      if (this.#stopped) return
      if (batch.state === 'submitting' || batch.external_id === null) {
        await this.#failBatch(tenantId, batch.id, {
          failureClass: 'infra',
          summary: 'the control plane stopped while sending its model batch; the provider may still answer it unread',
        })
        continue
      }
      await this.#poll(tenantId, batch.id, batch.provider, batch.external_id)
    }
  }

  async #poll(tenantId: string, batchId: string, providerId: string, externalId: string): Promise<void> {
    const provider = batchProvider(providerId)
    const credential = provider
      ? await withTenant(this.#o.db, tenantId, (trx) => this.#credential(trx, tenantId, batchId, provider))
      : null
    if (!provider || credential === null) {
      await this.#failBatch(tenantId, batchId, {
        failureClass: 'environment',
        summary: provider
          ? "the model credential its runs used is gone from the vault, so the batch's answers cannot be read"
          : `agent runtime ${providerId} is no longer registered with a batch API`,
      })
      return
    }
    const client = this.#client(provider, credential)
    const redact = redactor([{ name: credentialSecret(provider) ?? 'model-credential', value: credential }])
    try {
      if (!(await client.ended(externalId))) {
        await this.#pollLater(tenantId, batchId)
        return
      }
      for await (const answer of client.answers(externalId)) {
        const changed = await withTenant(this.#o.db, tenantId, (trx) => this.#land(trx, tenantId, batchId, answer))
        for (const id of changed) runEvents.emit('changed', id)
      }
    } catch (err) {
      // Landing is idempotent (an answered run is no longer running), so the next poll reads the results again.
      this.#o.log.warn({ batch: batchId, summary: callFailure(err, redact).summary }, 'model batch poll failed')
      await this.#pollLater(tenantId, batchId)
      return
    }
    await this.#endBatch(tenantId, batchId, 'ended', null, {
      failureClass: 'infra',
      summary: 'its model batch ended without an answer for it',
    })
  }

  #pollLater(tenantId: string, batchId: string) {
    return withTenant(this.#o.db, tenantId, (trx) =>
      trx
        .updateTable('model_batches')
        .set({ next_poll_at: sql<Date>`now() + make_interval(secs => ${this.#pollS})` })
        .where('id', '=', batchId)
        .execute(),
    )
  }

  // The credential the batch's runs resolved at submission (any of them: one batch is one credential).
  async #credential(trx: Trx, tenantId: string, batchId: string, provider: Batched): Promise<string | null> {
    const secret = credentialSecret(provider)
    const run = await trx
      .selectFrom('runs')
      .select('id')
      .where('model_batch_id', '=', batchId)
      .limit(1)
      .executeTakeFirst()
    if (!secret || !run) return null
    return runSecretValue(trx, this.#o.vault, tenantId, run.id, secret)
  }

  #failBatch(tenantId: string, batchId: string, failure: Refusal) {
    return this.#endBatch(tenantId, batchId, 'failed', failure.summary, failure)
  }

  // Ends the batch and fails each of its runs still running with `leftover`.
  async #endBatch(
    tenantId: string,
    batchId: string,
    state: 'ended' | 'failed',
    error: string | null,
    leftover: Refusal,
  ): Promise<void> {
    const changed = await withTenant(this.#o.db, tenantId, async (trx) => {
      const runs = await trx
        .selectFrom('runs')
        .select('id')
        .where('model_batch_id', '=', batchId)
        .where('state', '=', 'running')
        .forNoKeyUpdate()
        .execute()
      const changed: string[] = []
      for (const run of runs) {
        changed.push(
          ...(await endRun(trx, tenantId, run.id, {
            state: 'failed',
            failureClass: leftover.failureClass,
            failureSummary: leftover.summary,
          })),
        )
      }
      await trx
        .updateTable('model_batches')
        .set({ state, error, ended_at: sql<Date>`now()`, next_poll_at: null })
        .where('id', '=', batchId)
        .execute()
      return changed
    })
    for (const id of changed) runEvents.emit('changed', id)
  }

  // One answer on its run, in its own transaction. An answer for a run that is not in this batch is dropped; one for a
  // run that already ended (stopped meanwhile, or landed by an earlier poll) only records its cost if none is there.
  async #land(trx: Trx, tenantId: string, batchId: string, answer: BatchAnswer): Promise<string[]> {
    if (!UUID.test(answer.runId)) return []
    const run = await trx
      .selectFrom('runs')
      .innerJoin('jobs', 'jobs.id', 'runs.job_id')
      .innerJoin('job_types', 'job_types.id', 'runs.job_type_id')
      .select(['runs.state', 'runs.cost_usd', 'runs.model_batch_id', RUN_AGENT.as('agent')])
      .where('runs.id', '=', answer.runId)
      .forNoKeyUpdate('runs')
      .executeTakeFirst()
    if (!run || run.model_batch_id !== batchId) return []
    const usage = usageOf(answer)
    if (run.state !== 'running') {
      if (usage && run.cost_usd === null)
        await trx.updateTable('runs').set(usage).where('id', '=', answer.runId).execute()
      return []
    }
    if (usage) await trx.updateTable('runs').set(usage).where('id', '=', answer.runId).execute()
    const redact = await runRedactor({ db: trx, tenantId, trx }, this.#o.vault, answer.runId)
    const classified = await this.#classify(trx, tenantId, answer, run.agent as AgentDef)
    return endRun(trx, tenantId, answer.runId, {
      ...classified,
      failureSummary: classified.failureSummary === null ? null : cut(redact(classified.failureSummary)),
    })
  }

  // As settleAgentRun reads a session's end (engine.ts), from the one reply a batch request gets.
  async #classify(trx: Trx, tenantId: string, answer: BatchAnswer, agent: AgentDef): Promise<Classification> {
    const failed = (failureClass: Classification['failureClass'], failureSummary: string): Classification => ({
      state: 'failed',
      failureClass,
      failureSummary,
    })
    const client = agent.runtime
    switch (answer.kind) {
      case 'expired':
        return failed('infra', 'its model batch expired before the request ran')
      case 'canceled':
        return failed('infra', 'its model batch was canceled before the request ran')
      case 'error': {
        const data = { client, reason: answer.reason, request_id: answer.requestId ?? 'none' }
        return failed(answer.retryable ? 'infra' : 'environment', `DR556 ${explain('DR556', data).text}`)
      }
      case 'answer':
        break
    }
    if (answer.stop === 'limit') return failed('limit', 'the model stopped at its output cap or context window')
    if (answer.stop === 'refused') {
      return failed('unclassified', `DR557 ${explain('DR557', { client, category: answer.detail ?? 'none' }).text}`)
    }
    if (answer.stop === 'other') return failed('no_outcome', `the model stopped with ${answer.detail ?? 'no reason'}`)
    if (answer.text === '') return failed('no_outcome', 'the agent ended without a final answer')
    let data: Record<string, unknown>
    if (agent.result.kind === 'json') {
      try {
        data = { value: JSON.parse(answer.text) }
      } catch {
        return failed('no_outcome', 'the final answer is not JSON')
      }
    } else {
      // Room for the redaction markers, which can be longer than what they replace.
      data = { text: fitText(answer.text, RESULT_DATA_MAX / 2) }
    }
    try {
      await storeRunResult(trx, tenantId, this.#o.vault, answer.runId, { label: agent.result.kind, data }, null)
    } catch (err) {
      if (err instanceof DevRoundsError && err.code === 'DR101')
        return failed('no_outcome', 'the final answer is over 64 KiB as JSON')
      throw err
    }
    return { state: 'finished', failureClass: null, failureSummary: null }
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function usageOf(answer: BatchAnswer): Updateable<RunsTable> | null {
  if (answer.kind !== 'answer') return null
  return {
    tokens_in: answer.tokens.tokensIn,
    tokens_out: answer.tokens.tokensOut,
    tokens_cache_read: answer.tokens.cacheRead,
    tokens_cache_write: answer.tokens.cacheWrite,
    cost_usd: answer.costUsd,
    usage_source: 'result',
  }
}

// Fails a queued run that cannot go in a batch, before anything is sent, and settles its job.
async function refuse(trx: Trx, tenantId: string, runId: string, refusal: Refusal): Promise<string[]> {
  const next = nextRunState('queued', 'refuse', runId)
  await trx
    .updateTable('runs')
    .set({
      state: next.state,
      finished_at: sql<Date>`now()`,
      failure_class: refusal.failureClass,
      failure_summary: cut(refusal.summary),
    })
    .where('id', '=', runId)
    .execute()
  return [runId, ...settledRuns(await settleJob(trx, tenantId, runId))]
}

// Ends a running batch run with `result` and settles its job; the scheduler looks again at the commit.
async function endRun(trx: Trx, tenantId: string, runId: string, result: Classification): Promise<string[]> {
  const next = nextRunState('running', result.state === 'finished' ? 'finish' : 'fail', runId)
  await trx
    .updateTable('runs')
    .set({
      state: next.state,
      finished_at: sql<Date>`greatest(now(), started_at)`,
      failure_class: result.failureClass,
      failure_summary: result.failureSummary,
    })
    .where('id', '=', runId)
    .execute()
  const others = settledRuns(await settleJob(trx, tenantId, runId))
  await notifyScheduler(trx, tenantId)
  return [runId, ...others]
}
