import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { DevRoundsError } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { flowCatalog } from '../flows/catalog.ts'
import {
  applyFlow,
  FlowApplyInput,
  FlowRollbackInput,
  listFlowVersions,
  planFlow,
  rollbackFlow,
} from '../flows/editor.ts'
import { esteiraFlow, esteiraFlows } from '../flows/esteira.ts'
import {
  applyEsteira,
  EsteiraApplyInput,
  EsteiraPlanInput,
  EsteiraRollbackInput,
  planEsteira,
  planEsteiraRollback,
} from '../flows/esteira-plans.ts'
import {
  fluxoDigest,
  fluxoFlowStats,
  fluxoOverview,
  fluxoRun,
  fluxoRunStats,
  fluxoRuns,
  setDispatchPaused,
} from '../flows/fluxo.ts'
import {
  cancelParkedItem,
  fluxoActivity,
  fluxoAgent,
  fluxoAgents,
  fluxoAlerts,
  fluxoFlowDefinition,
  fluxoProposal,
  fluxoProposals,
  fluxoQueue,
  fluxoQueues,
  setAgentHeld,
  setAlertsPaused,
  setDevicePrefs,
} from '../flows/fluxo-areas.ts'
import { decideProposal, recordProposal } from '../flows/proposals.ts'
import {
  cancelFlowRun,
  type FlowCancelInput,
  FlowRerunInput,
  FlowResumeInput,
  FlowRunInput,
  FlowSignalInput,
  flowBoard,
  flowRunView,
  getFlow,
  listFlowRuns,
  listFlows,
  putFlow,
  rerunFlowRun,
  resumeFlowRun,
  signalFlowRun,
  startFlowRun,
} from '../flows/service.ts'
import { traceRun, traceRuns, traceStats } from '../flows/trace.ts'
import { type PreparedStop, prepareStop, runEvents } from '../runs/dispatch.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// A row id: a device (F-0059), an agent proposal and the run it came from (F-0060).
const Uuid = Type.String({ pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' })

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const FlowRunState = Type.Union(['running', 'done', 'parked', 'cancelled'].map((s) => Type.Literal(s)))

// Flows and flow runs of one project (P4 design §3.G). The document body is checked by putFlow, so a problem is DR101
// with its path in the document rather than a schema error of the route.
export const flowRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; sessions: Sessions }> = async (
  app,
  { db, sessions },
) => {
  authenticateMembers(app, db)

  app.post(
    '/flows',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: Type.Unknown() } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => putFlow(ctx, r.params.key, r.body)),
  )

  app.get('/flows', { schema: { params: Type.Object({ key: Key }) } }, (r) => listFlows(memberCtx(db, r), r.params.key))

  app.get(
    '/flows/:flow',
    {
      schema: {
        params: Type.Object({ key: Key, flow: Key }),
        querystring: Type.Object({ version: Type.Optional(Type.Integer({ minimum: 1 })) }),
      },
    },
    (r) => getFlow(memberCtx(db, r), r.params.key, r.params.flow, r.query.version),
  )

  // The web flow editor (flows/editor.ts). Plan writes nothing, so it takes no Idempotency-Key; apply and rollback are a
  // human member's and replay by key as every write does.
  app.post(
    '/flows/:flow/plan',
    { schema: { params: Type.Object({ key: Key, flow: Key }), body: Type.Unknown() } },
    (r) => planFlow(memberCtx(db, r), r.params.key, r.params.flow, r.body),
  )

  app.post(
    '/flows/:flow/apply',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: FlowApplyInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => applyFlow(ctx, r.params.key, r.params.flow, r.body)),
  )

  app.post(
    '/flows/:flow/rollback',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: FlowRollbackInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => rollbackFlow(ctx, r.params.key, r.params.flow, r.body)),
  )

  // The node catalog the editor's palette and inspector render (flows/catalog.ts): read-only, any member.
  app.get('/flow-catalog', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    flowCatalog(memberCtx(db, r), r.params.key),
  )

  app.get('/flows/:flow/versions', { schema: { params: Type.Object({ key: Key, flow: Key }) } }, (r) =>
    listFlowVersions(memberCtx(db, r), r.params.key, r.params.flow),
  )

  app.post(
    '/flows/:flow/runs',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: FlowRunInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => startFlowRun(ctx, r.params.key, r.params.flow, r.body)),
  )

  app.get(
    '/flow-runs',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({
          state: Type.Optional(FlowRunState),
          flow: Type.Optional(Key),
          task: Type.Optional(Key),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
      },
    },
    (r) =>
      listFlowRuns(memberCtx(db, r), r.params.key, {
        state: r.query.state as 'running' | 'done' | 'parked' | 'cancelled' | undefined,
        flow: r.query.flow,
        task: r.query.task,
        limit: r.query.limit,
      }),
  )

  // The work board: each task's newest run of the flow or its pull request flow, one page (flows/service.ts flowBoard).
  app.get(
    '/flows/:flow/board',
    {
      schema: {
        params: Type.Object({ key: Key, flow: Key }),
        querystring: Type.Object({
          cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
        }),
      },
    },
    (r) => flowBoard(memberCtx(db, r), r.params.key, r.params.flow, r.query),
  )

  // Atividade (P5-T55): cx-env's Rastro reads (`/api/trace/*`) off the flow runs, flows/trace.ts.
  app.get(
    '/trace/runs',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({
          pipeline: Type.Optional(Key),
          tag: Type.Optional(Key),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
      },
    },
    (r) => traceRuns(memberCtx(db, r), r.params.key, r.query),
  )
  app.get('/trace/runs/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (r) =>
    traceRun(memberCtx(db, r), r.params.key, r.params.id),
  )
  app.get(
    '/trace/stats',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })) }),
      },
    },
    (r) => traceStats(memberCtx(db, r), r.params.key, r.query.days),
  )

  // Fluxo (P5-T80, P5-T81): cx-env's `/api/flow/*` and `/api/stats/{run,flow}` reads, flows/fluxo.ts.
  app.get('/fluxo/overview', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoOverview(memberCtx(db, r), r.params.key),
  )
  app.get('/fluxo/digest', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoDigest(memberCtx(db, r), r.params.key),
  )
  app.get(
    '/fluxo/runs',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ status: Type.Optional(Type.String({ maxLength: 200 })) }),
      },
    },
    (r) => fluxoRuns(memberCtx(db, r), r.params.key, r.query.status ?? ''),
  )
  app.get('/fluxo/runs/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (r) =>
    fluxoRun(memberCtx(db, r), r.params.key, r.params.id),
  )
  app.get('/fluxo/runs/:id/stats', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (r) =>
    fluxoRunStats(memberCtx(db, r), r.params.key, r.params.id),
  )
  app.get(
    '/fluxo/flows/:flow/stats',
    {
      schema: {
        params: Type.Object({ key: Key, flow: Key }),
        querystring: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })) }),
      },
    },
    (r) => fluxoFlowStats(memberCtx(db, r), r.params.key, r.params.flow, r.query.days),
  )
  // The definition screen (P5-T82): the same stats plus the definition, steps, recent runs, starters and changes.
  app.get(
    '/fluxo/flows/:flow',
    {
      schema: {
        params: Type.Object({ key: Key, flow: Key }),
        querystring: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })) }),
      },
    },
    (r) => fluxoFlowDefinition(memberCtx(db, r), r.params.key, r.params.flow, r.query.days),
  )
  // The Esteira (P5-T114, cx-env esteira-routes.ts esteiraGet): the flows, one as a graph, a run lit on it.
  app.get('/fluxo/esteira', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    esteiraFlows(memberCtx(db, r), r.params.key),
  )
  app.get(
    '/fluxo/esteira/:flow',
    {
      schema: {
        params: Type.Object({ key: Key, flow: Key }),
        querystring: Type.Object({ run: Type.Optional(Type.String({ maxLength: 64 })) }),
      },
    },
    (r) => esteiraFlow(memberCtx(db, r), r.params.key, r.params.flow, r.query.run ?? null),
  )
  // Its writes (P5-T116, esteiraPost): plan and rollback store a plan and answer it as cx-env does ({ plan }); apply
  // stores the plan's document. A human member's, replayed by Idempotency-Key as every write.
  app.post(
    '/fluxo/esteira/:flow/plan',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: EsteiraPlanInput } },
    (r, reply) =>
      mutateIdempotent(db, r, reply, async (ctx) => ({
        plan: await planEsteira(ctx, r.params.key, r.params.flow, r.body),
      })),
  )
  app.post(
    '/fluxo/esteira/:flow/apply',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: EsteiraApplyInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => applyEsteira(ctx, r.params.key, r.params.flow, r.body)),
  )
  app.post(
    '/fluxo/esteira/:flow/rollback',
    { schema: { params: Type.Object({ key: Key, flow: Key }), headers: Headers, body: EsteiraRollbackInput } },
    (r, reply) =>
      mutateIdempotent(db, r, reply, async (ctx) => ({
        plan: await planEsteiraRollback(ctx, r.params.key, r.params.flow, r.body),
      })),
  )
  const DispatchBody = Type.Object(
    { reason: Type.Optional(Type.String({ maxLength: 300 })) },
    { additionalProperties: false },
  )
  app.post(
    '/fluxo/dispatch/pause',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: DispatchBody } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setDispatchPaused(ctx, r.params.key, true, r.body.reason)),
  )
  app.post(
    '/fluxo/dispatch/resume',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: DispatchBody } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setDispatchPaused(ctx, r.params.key, false, r.body.reason)),
  )

  // Fluxo areas (P5-T110 Filas, P5-T84 Agentes): cx-env's `/api/flow/{queues,agents}` reads, flows/fluxo-areas.ts. The
  // queue writes are the existing /queues/:queue/{pause,resume,drain} and /runs/:id/{retry,stop}; Cancelar on a parked
  // item stops its failed job (F-0061).
  app.get('/fluxo/queues', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoQueues(memberCtx(db, r), r.params.key),
  )
  app.get('/fluxo/queues/:queue', { schema: { params: Type.Object({ key: Key, queue: Key }) } }, (r) =>
    fluxoQueue(memberCtx(db, r), r.params.key, r.params.queue),
  )
  app.post(
    '/fluxo/items/:id/cancel',
    { schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => cancelParkedItem(ctx, r.params.key, r.params.id)),
  )
  app.get('/fluxo/agents', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoAgents(memberCtx(db, r), r.params.key),
  )
  app.get('/fluxo/agents/:agent', { schema: { params: Type.Object({ key: Key, agent: Key }) } }, (r) =>
    fluxoAgent(memberCtx(db, r), r.params.key, r.params.agent),
  )
  // Alertas (P5-T86): the calling member's devices and pause, and what agents did.
  app.get('/fluxo/alerts', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoAlerts(memberCtx(db, r), r.params.key),
  )
  app.get('/fluxo/activity', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    fluxoActivity(memberCtx(db, r), r.params.key),
  )
  app.post(
    '/fluxo/alerts/pause',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          { on: Type.Boolean(), reason: Type.Optional(Type.String({ maxLength: 300 })) },
          { additionalProperties: false },
        ),
      },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setAlertsPaused(ctx, r.params.key, r.body.on, r.body.reason)),
  )
  // The Preferências dialog of a device (F-0059); alerts/prefs.ts parsePrefs validates the set.
  app.post(
    '/fluxo/alerts/devices/:id/prefs',
    {
      schema: {
        params: Type.Object({ key: Key, id: Uuid }),
        headers: Headers,
        body: Type.Object({ prefs: Type.Unknown() }, { additionalProperties: false }),
      },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setDevicePrefs(ctx, r.params.id, r.body.prefs)),
  )
  // A convention version's Aplicar and Descartar post to /conventions/:version/approve|reject (convention-routes.ts);
  // an agent proposal's to /fluxo/proposals/:id/apply|dismiss (flows/proposals.ts, F-0060).
  app.get(
    '/fluxo/proposals',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ status: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('all')])) }),
      },
    },
    (r) => fluxoProposals(memberCtx(db, r), r.params.key, r.query.status ?? 'open'),
  )
  app.get(
    '/fluxo/proposals/:id',
    {
      schema: {
        params: Type.Object({ key: Key, id: Type.Union([Type.String({ pattern: '^[1-9][0-9]{0,8}$' }), Uuid]) }),
      },
    },
    (r) => fluxoProposal(memberCtx(db, r), r.params.key, r.params.id),
  )
  app.post(
    '/fluxo/proposals',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          {
            kind: Type.Union([Type.Literal('note'), Type.Literal('definition')]),
            title: Type.String({ minLength: 1, maxLength: 240 }),
            body: Type.Unknown(),
            runId: Type.Optional(Type.Union([Uuid, Type.Null()])),
          },
          { additionalProperties: false },
        ),
      },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => recordProposal(ctx, r.params.key, r.body)),
  )
  for (const decision of ['apply', 'dismiss'] as const) {
    app.post(
      `/fluxo/proposals/:id/${decision}`,
      {
        schema: {
          params: Type.Object({ key: Key, id: Uuid }),
          headers: Headers,
          body: Type.Object(
            { reason: Type.Optional(Type.String({ maxLength: 500 })) },
            { additionalProperties: false },
          ),
        },
      },
      (r, reply) =>
        mutateIdempotent(db, r, reply, (ctx) =>
          decideProposal(ctx, r.params.key, r.params.id, decision, r.body.reason),
        ),
    )
  }
  for (const [verb, held] of [
    ['kill', true],
    ['lift', false],
  ] as const) {
    app.post(
      `/fluxo/agents/:agent/${verb}`,
      { schema: { params: Type.Object({ key: Key, agent: Key }), headers: Headers } },
      (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setAgentHeld(ctx, r.params.key, r.params.agent, held)),
    )
  }

  app.get('/flow-runs/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (r) =>
    flowRunView(memberCtx(db, r), r.params.key, r.params.id),
  )

  // The live runs of the cancelled nodes' jobs (one per branch still out of a join or race) are stopped before the
  // answer, so the answer shows them stopped, and only when the cancel ran (a replayed Idempotency-Key stops nothing
  // again). A stop that cannot reach its machine (DR350) leaves the run as it is: its end later moves nothing, since the
  // flow run is cancelled.
  app.post(
    '/flow-runs/:id/cancel',
    // The body is optional (the web board sends none), so it is checked by cancelFlowRun, not as the route's schema.
    { schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers, body: Type.Unknown() } },
    async (r, reply) => {
      const stops: PreparedStop[] = []
      const answer = await mutateIdempotent(db, r, reply, async (ctx) => {
        const body = (r.body ?? {}) as FlowCancelInput
        const cancelled = await cancelFlowRun(ctx, r.params.key, r.params.id, body)
        if (cancelled.liveRuns.length === 0) return cancelled.view
        for (const liveRun of cancelled.liveRuns) {
          try {
            stops.push(await prepareStop(ctx, sessions, liveRun, r.params.key))
          } catch (err) {
            if (!(err instanceof DevRoundsError)) throw err
            r.log.warn({ err, run: liveRun }, 'flow run cancelled; its live run was not stopped')
          }
        }
        return flowRunView(ctx, r.params.key, r.params.id)
      })
      for (const stop of stops) {
        if (stop.ended) {
          if (stop.sendTo !== undefined)
            sessions.send(stop.sendTo, { type: 'Stop', run: stop.view.id, reason: 'cancel' })
          for (const changed of stop.changed) runEvents.emit('changed', changed)
        } else if (!sessions.send(stop.machineId, { type: 'Stop', run: stop.view.id, reason: 'cancel' })) {
          r.log.warn({ run: stop.view.id, machine: stop.machine }, 'flow run cancelled; its live run was not stopped')
        }
      }
      return answer
    },
  )

  app.post(
    '/flow-runs/:id/resume',
    { schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers, body: FlowResumeInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => resumeFlowRun(ctx, r.params.key, r.params.id, r.body)),
  )

  for (const signal of ['approve', 'reject'] as const) {
    app.post(
      `/flow-runs/:id/${signal}`,
      {
        schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers, body: Type.Optional(FlowSignalInput) },
      },
      (r, reply) =>
        mutateIdempotent(db, r, reply, (ctx) => signalFlowRun(ctx, r.params.key, r.params.id, signal, r.body ?? {})),
    )
  }

  app.post(
    '/flow-runs/:id/rerun',
    { schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers, body: FlowRerunInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => rerunFlowRun(ctx, r.params.key, r.params.id, r.body)),
  )
}
