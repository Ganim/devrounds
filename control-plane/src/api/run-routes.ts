import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { JobInput } from '../engines/agent-runtime/contract.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { Watcher } from '../executor/live-logs.ts'
import { EnvValues, JobArgs, readJobTypeFile } from '../job-types/file.ts'
import { getJobType, listJobTypes, putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { MAX_FILES } from '../jobs/files.ts'
import { JobWorkspace } from '../jobs/workspace.ts'
import { run } from '../planning/resolve.ts'
import { type PreparedStop, prepareStop, runEvents, waitForRun } from '../runs/dispatch.ts'
import { clearRunFeedback, MAX_FEEDBACK_NOTE, runFeedback, setRunFeedback } from '../runs/feedback.ts'
import { isLogTrimmed, readRunLog } from '../runs/log-store.ts'
import { prioritizeRun } from '../runs/prioritize.ts'
import { retryRun } from '../runs/record.ts'
import { TERMINAL } from '../runs/states.ts'
import { stepBaselines } from '../runs/step-baselines.ts'
import { loadRunView } from '../runs/view.ts'
import { unplacedReasons } from '../scheduler/placeable.ts'
import { stopServiceOfRun } from '../scheduler/services.ts'
import { runRedactor, ungrantedJobTypeSecrets } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { HEARTBEAT_MS, RECHECK_MS } from './live-routes.ts'
import { authenticateMembers, memberCtx, memberOf } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const JobTypeParams = Type.Object({ key: Key, jobType: Key })
const RunParams = Type.Object({ key: Key, id: Key })
// The agent output budget (cli/output.ts BODY_BUDGET): one page is one CLI screen.
const LOG_PAGE_BYTES = 16384
const RUN_BODY_LIMIT = 2 * 1024 * 1024
// A run in these states is held by its machine (runs_placed_machine_check), the only one that may feed its live log.
const PLACED = ['offered', 'admitted', 'running']

// Job types and runs of one project. A Stop goes out only after mutateIdempotent committed, and only when the
// mutation ran: a replayed Idempotency-Key stops nothing again.
export const runRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  sessions: Sessions
  logsRoot: string
  vault: Vault
}> = async (app, { db, sessions, logsRoot, vault }) => {
  authenticateMembers(app, db)

  // Open live log streams, ended before the server closes: Fastify never ends a hijacked response, so close would wait.
  const open = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const end of open) end()
  })

  app.put(
    '/job-types/:jobType',
    {
      schema: {
        params: JobTypeParams,
        headers: Headers,
        body: Type.String({ minLength: 1 }),
        // An agent block change ships with a passed experiment or a human's reason (experiments/service.ts).
        querystring: Type.Object(
          {
            experiment: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            no_experiment_reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    // The answer adds `ungranted`: the declared secrets its runs would fail on (DR201 or DR403), which the CLI
    // prints as warnings. Saving does not wait for them: grants name the job type, so it must exist first.
    (request, reply) =>
      mutateIdempotent(db, request, reply, async (ctx) => {
        const file = readJobTypeFile(request.body)
        if (file.key !== request.params.jobType) {
          fail('DR101', { path: '/key', reason: `the file is for job type ${file.key}` })
        }
        const { experiment, no_experiment_reason: noExperimentReason } = request.query
        const def = await putJobType(ctx, request.params.key, file, { experiment, noExperimentReason })
        return { ...def, ungranted: await ungrantedJobTypeSecrets(ctx, request.params.key, def.key, def.secrets) }
      }),
  )

  app.get('/job-types', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    listJobTypes(memberCtx(db, request), request.params.key),
  )

  app.get('/job-types/:jobType', { schema: { params: JobTypeParams } }, (request) =>
    getJobType(memberCtx(db, request), request.params.key, request.params.jobType),
  )

  app.post(
    '/runs',
    {
      // 1 MiB of files in base64 is about 1.4 MiB; jobs/files.ts holds the real limit.
      bodyLimit: RUN_BODY_LIMIT,
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          {
            jobType: Key,
            // Exactly one of cwd and workspace (jobs/workspace.ts).
            cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
            workspace: Type.Optional(JobWorkspace),
            machine: Type.Optional(Key),
            queue: Type.Optional(Key),
            task: Type.Optional(Key),
            args: Type.Optional(JobArgs),
            env: Type.Optional(EnvValues),
            input: Type.Optional(JobInput),
            files: Type.Optional(
              Type.Array(
                Type.Object(
                  { path: Type.String({ maxLength: 200 }), content_b64: Type.String({ maxLength: RUN_BODY_LIMIT }) },
                  { additionalProperties: false },
                ),
                { maxItems: MAX_FILES },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) => {
      const { jobType, cwd, workspace, machine, queue, task, args, env, input, files } = request.body
      // The Offer comes from the scheduler, woken at the commit, so a replayed key offers nothing again.
      return mutateIdempotent(db, request, reply, (ctx) =>
        enqueueRun(ctx, {
          projectKey: request.params.key,
          jobTypeKey: jobType,
          cwd,
          workspace,
          machineName: machine,
          queueKey: queue,
          taskKey: task,
          args,
          env,
          input,
          files,
        }),
      )
    },
  )

  app.get(
    '/runs/:id',
    {
      schema: {
        params: RunParams,
        querystring: Type.Object({ wait: Type.Optional(Type.Integer({ minimum: 0, maximum: 60 })) }),
      },
    },
    async (request, reply) => {
      // The response closing before it was sent means the client went away: end the wait and drop its listener.
      const gone = new AbortController()
      if (request.raw.socket.destroyed) gone.abort()
      else reply.raw.once('close', () => gone.abort())
      const ctx = memberCtx(db, request)
      const view = await waitForRun(ctx, request.params.id, request.query.wait ?? 0, {
        projectKey: request.params.key,
        signal: gone.signal,
      })
      // Read after the wait, so it describes the run as answered; `run show --wait` prints it.
      const unplaced = (await unplacedReasons(ctx, sessions, [view.id])).get(view.id) ?? null
      return { ...view, unplaced }
    },
  )

  // One page of the run's output; the CLI shows it as `devrounds run logs <id> [--cursor <n>]`.
  app.get(
    '/runs/:id/logs',
    {
      schema: {
        params: RunParams,
        querystring: Type.Object({ cursor: Type.Optional(Type.String({ pattern: '^[0-9]{1,19}$' })) }),
      },
    },
    async (request) => {
      const { cursor } = request.query
      const ctx = { ...memberCtx(db, request), logsRoot }
      const page = await readRunLog(ctx, request.params.id, {
        cursor: cursor === undefined ? undefined : BigInt(cursor),
        maxBytes: LOG_PAGE_BYTES,
        projectKey: request.params.key,
        log: request.log,
      })
      // Seqs fit a JS number: the protocol refuses any past 2^53 (executor/protocol.ts).
      return {
        lines: page.lines,
        nextCursor: page.nextCursor === null ? null : Number(page.nextCursor),
        trimmed: await isLogTrimmed(ctx, request.params.id),
      }
    },
  )

  // GET /runs/:id/logs/live: the lines a running run writes as its executor reads them (Server-Sent Events; each
  // `data:` is {stream, lines}), ahead of the stored segments GET /runs/:id/logs pages through. Only what arrives while
  // the stream is open: the web shows the stored log first and drops a live line once a stored segment holds it. Lines
  // are redacted with the run's secret values, as stored lines are, and the stream ends when the run does. Member auth
  // and the 60 s recheck as GET /live. An executor without LogChunk sends nothing; the stored tail still moves.
  app.get('/runs/:id/logs/live', { schema: { params: RunParams } }, async (request, reply) => {
    const ctx = memberCtx(db, request)
    const runId = request.params.id
    // Before the hijack, so a run of another project (or tenant) answers DR201 as JSON.
    const target = await run(ctx, async (trx) => {
      await loadRunView(trx, runId, request.params.key)
      return trx.selectFrom('runs').select(['state', 'machine_id']).where('id', '=', runId).executeTakeFirstOrThrow()
    })
    const redact = await runRedactor(ctx, vault, runId)

    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    res.write(': open\n\n')
    let ended = false
    const stops: (() => void)[] = []
    const end = () => {
      if (ended) return
      ended = true
      open.delete(end)
      for (const stop of stops) stop()
      res.end()
    }
    open.add(end)
    res.on('close', end)
    if (TERMINAL.includes(target.state)) return end()

    // Only the machine holding the run (offered, admitted or running on it) feeds the watcher; until the run is placed
    // no machine does, so another machine of the tenant cannot write into its tail.
    const holder = (row: { state: string; machine_id: string | null }) =>
      PLACED.includes(row.state) ? row.machine_id : null
    const watcher: Watcher = {
      tenantId: ctx.tenantId,
      machineId: holder(target),
      send: (chunk) => {
        // Values handed over after the Offer join the vault's remembered redactor, so it is asked again per chunk.
        const redactLine = vault.remembered(runId) ?? redact
        const lines = chunk.text.split('\n')
        if (lines.at(-1) === '') lines.pop()
        if (lines.length === 0) return
        res.write(`data: ${JSON.stringify({ stream: chunk.stream, lines: lines.map(redactLine) })}\n\n`)
      },
    }
    stops.push(sessions.logs.watch(runId, watcher))
    // A change of the run (placed, started, ended) is checked against the database: it moves the machine that may
    // feed the watcher, and once the run ended nothing more comes.
    const changed = (id: string) => {
      if (id !== runId) return
      run(ctx, (trx) =>
        trx.selectFrom('runs').select(['state', 'machine_id']).where('id', '=', runId).executeTakeFirst(),
      ).then(
        (row) => {
          if (!row || TERMINAL.includes(row.state)) return end()
          sessions.logs.place(runId, watcher, holder(row))
        },
        () => end(),
      )
    }
    runEvents.on('changed', changed)
    stops.push(() => runEvents.off('changed', changed))
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS)
    const recheck = setInterval(() => {
      memberOf(app, db, request).then(
        (owner) => {
          if (owner.tenantId !== ctx.tenantId) end()
        },
        () => end(),
      )
    }, RECHECK_MS)
    stops.push(
      () => clearInterval(heartbeat),
      () => clearInterval(recheck),
    )
  })

  // How long each step of the run took against the same steps of the job type's runs of the last 7 days.
  app.get('/runs/:id/step-baselines', { schema: { params: RunParams } }, (request) =>
    stepBaselines(memberCtx(db, request), request.params.id, request.params.key),
  )

  // Moves a queued run to the front of its queue (runs/prioritize.ts); any member, as stop and retry.
  app.post('/runs/:id/prioritize', { schema: { params: RunParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => prioritizeRun(ctx, request.params.id, request.params.key)),
  )
  // Back to the queue's normal order (the Fila's "Tirar urgência"); the same rules.
  app.post('/runs/:id/deprioritize', { schema: { params: RunParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => prioritizeRun(ctx, request.params.id, request.params.key, false)),
  )

  // A person's retry of an ended run (runs/record.ts retryRun): the scheduler is woken at the commit.
  app.post('/runs/:id/retry', { schema: { params: RunParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => retryRun(ctx, request.params.id, request.params.key)),
  )

  // People's verdicts on an ended run (runs/feedback.ts); the indicators count the runs rated bad per job type.
  app.get('/runs/:id/feedback', { schema: { params: RunParams } }, (request) =>
    runFeedback(memberCtx(db, request), request.params.id, request.params.key),
  )

  app.put(
    '/runs/:id/feedback',
    {
      schema: {
        params: RunParams,
        headers: Headers,
        body: Type.Object(
          {
            rating: Type.Union([Type.Literal('good'), Type.Literal('bad')]),
            note: Type.Optional(Type.Union([Type.String({ maxLength: MAX_FEEDBACK_NOTE }), Type.Null()])),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        setRunFeedback(ctx, request.params.id, request.params.key, request.body),
      ),
  )

  app.delete('/runs/:id/feedback', { schema: { params: RunParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => clearRunFeedback(ctx, request.params.id, request.params.key)),
  )

  app.post('/runs/:id/stop', { schema: { params: RunParams, headers: Headers } }, async (request, reply) => {
    let target: PreparedStop | undefined
    const answer = await mutateIdempotent(db, request, reply, async (ctx) => {
      // One transaction: a person's stop of a service run also turns the service off, or the tick would restart it.
      target = await run(ctx, async (trx) => {
        const stop = await prepareStop({ ...ctx, trx }, sessions, request.params.id, request.params.key)
        await stopServiceOfRun(ctx, trx, request.params.id)
        return stop
      })
      return target.view
    })
    if (target?.ended) {
      if (target.sendTo !== undefined) {
        sessions.send(target.sendTo, { type: 'Stop', run: request.params.id, reason: 'cancel' })
      }
      for (const changed of target.changed) runEvents.emit('changed', changed)
    }
    // Same answer as stopRun: a session lost since the check is DR350, not a stop that silently went nowhere.
    else if (
      target &&
      !target.ended &&
      !sessions.send(target.machineId, { type: 'Stop', run: request.params.id, reason: 'cancel' })
    ) {
      fail('DR350', { machine: target.machine })
    }
    return answer
  })
}
