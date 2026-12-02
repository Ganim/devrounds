import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { BatchInput } from '../jobs/batch-file.ts'
import { batchView, submitBatch } from '../jobs/enqueue.ts'
import { drainQueue, listQueues, putQueue, QueueSettings, setQueuePaused } from '../queues/service.ts'
import { runEvents } from '../runs/dispatch.ts'
import { fireSchedule, listSchedules, putSchedule, ScheduleSettings } from '../scheduler/schedules.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const QueueParams = Type.Object({ key: Key, queue: Key })

// Queues and batches of one project. Enqueued runs wait for the scheduler; nothing is sent to an executor here.
export const jobRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.put(
    '/queues/:queue',
    { schema: { params: Type.Object({ key: Key, queue: Key }), headers: Headers, body: QueueSettings } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        putQueue(ctx, request.params.key, { ...request.body, key: request.params.queue }),
      ),
  )

  app.get('/queues', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    listQueues(memberCtx(db, request), request.params.key),
  )

  // Ops actions on a queue (queues/service.ts): pause and resume are any member's, as `queue set`; drain is a human's
  // (DR453). Each is recorded in the project history.
  for (const [verb, paused] of [
    ['pause', true],
    ['resume', false],
  ] as const) {
    app.post(`/queues/:queue/${verb}`, { schema: { params: QueueParams, headers: Headers } }, (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        setQueuePaused(ctx, request.params.key, request.params.queue, paused),
      ),
    )
  }

  app.post('/queues/:queue/drain', { schema: { params: QueueParams, headers: Headers } }, async (request, reply) => {
    let changed: string[] = []
    const answer = await mutateIdempotent(db, request, reply, async (ctx) => {
      const drained = await drainQueue(ctx, request.params.key, request.params.queue)
      changed = drained.changed
      return { queue: drained.queue, stopped: drained.stopped }
    })
    // After the commit, and only when the drain ran (not a replayed key): a `run show --wait` on a stopped run returns.
    for (const id of changed) runEvents.emit('changed', id)
    return answer
  })

  app.put(
    '/schedules/:schedule',
    { schema: { params: Type.Object({ key: Key, schedule: Key }), headers: Headers, body: ScheduleSettings } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        putSchedule(ctx, request.params.key, { ...request.body, key: request.params.schedule }),
      ),
  )

  app.get('/schedules', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    listSchedules(memberCtx(db, request), request.params.key),
  )

  // Fires a schedule once now (scheduler/schedules.ts fireSchedule): any member, as `schedule set`; recorded.
  app.post(
    '/schedules/:schedule/fire',
    { schema: { params: Type.Object({ key: Key, schedule: Key }), headers: Headers } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => fireSchedule(ctx, request.params.key, request.params.schedule)),
  )

  app.post(
    '/batches',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: BatchInput } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => submitBatch(ctx, request.params.key, request.body)),
  )

  app.get('/batches/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (request) =>
    batchView(memberCtx(db, request), request.params.key, request.params.id),
  )
}
