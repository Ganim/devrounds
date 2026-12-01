import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { JobInput } from '../engines/agent-runtime/contract.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { EnvValues, JobArgs, readJobTypeFile } from '../job-types/file.ts'
import { getJobType, listJobTypes, putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { run } from '../planning/resolve.ts'
import { type PreparedStop, prepareStop, runEvents, waitForRun } from '../runs/dispatch.ts'
import { clearRunFeedback, MAX_FEEDBACK_NOTE, runFeedback, setRunFeedback } from '../runs/feedback.ts'
import { readRunLog } from '../runs/log-store.ts'
import { retryRun } from '../runs/record.ts'
import { unplacedReasons } from '../scheduler/placeable.ts'
import { stopServiceOfRun } from '../scheduler/services.ts'
import { ungrantedJobTypeSecrets } from '../secrets/service.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const JobTypeParams = Type.Object({ key: Key, jobType: Key })
const RunParams = Type.Object({ key: Key, id: Key })
// The agent output budget (cli/output.ts BODY_BUDGET): one page is one CLI screen.
const LOG_PAGE_BYTES = 16384

// Job types and runs of one project. A Stop goes out only after mutateIdempotent committed, and only when the
// mutation ran: a replayed Idempotency-Key stops nothing again.
export const runRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  sessions: Sessions
  logsRoot: string
}> = async (app, { db, sessions, logsRoot }) => {
  authenticateMembers(app, db)

  app.put(
    '/job-types/:jobType',
    { schema: { params: JobTypeParams, headers: Headers, body: Type.String({ minLength: 1 }) } },
    // The answer adds `ungranted`: the declared secrets its runs would fail on (DR201 or DR403), which the CLI
    // prints as warnings. Saving does not wait for them: grants name the job type, so it must exist first.
    (request, reply) =>
      mutateIdempotent(db, request, reply, async (ctx) => {
        const file = readJobTypeFile(request.body)
        if (file.key !== request.params.jobType) {
          fail('DR101', { path: '/key', reason: `the file is for job type ${file.key}` })
        }
        const def = await putJobType(ctx, request.params.key, file)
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
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          {
            jobType: Key,
            cwd: Type.String({ minLength: 1, maxLength: 1000 }),
            machine: Type.Optional(Key),
            queue: Type.Optional(Key),
            task: Type.Optional(Key),
            args: Type.Optional(JobArgs),
            env: Type.Optional(EnvValues),
            input: Type.Optional(JobInput),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) => {
      const { jobType, cwd, machine, queue, task, args, env, input } = request.body
      // The Offer comes from the scheduler, woken at the commit, so a replayed key offers nothing again.
      return mutateIdempotent(db, request, reply, (ctx) =>
        enqueueRun(ctx, {
          projectKey: request.params.key,
          jobTypeKey: jobType,
          cwd,
          machineName: machine,
          queueKey: queue,
          taskKey: task,
          args,
          env,
          input,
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
      const page = await readRunLog({ ...memberCtx(db, request), logsRoot }, request.params.id, {
        cursor: cursor === undefined ? undefined : BigInt(cursor),
        maxBytes: LOG_PAGE_BYTES,
        projectKey: request.params.key,
        log: request.log,
      })
      // Seqs fit a JS number: the protocol refuses any past 2^53 (executor/protocol.ts).
      return { lines: page.lines, nextCursor: page.nextCursor === null ? null : Number(page.nextCursor) }
    },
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
