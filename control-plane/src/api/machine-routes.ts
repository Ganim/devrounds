import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { browserPoolView, type PoolReports } from '../engines/browser/pool.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { createPairingCode, MACHINE_NAME } from '../machines/pairing.ts'
import { closeRevoked, commandTarget, listMachines, revokeMachine, setRamGate } from '../machines/service.ts'
import { run } from '../planning/resolve.ts'
import { runEvents } from '../runs/dispatch.ts'
import { machineWorkspaces } from '../workspaces/checkout.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Name = Type.String({ pattern: MACHINE_NAME })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) })

// Member routes for the tenant's machines. Creating codes and revoking are for human members (DR453).
export const machineRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  sessions: Sessions
  pools: PoolReports
}> = async (app, { db, sessions, pools }) => {
  authenticateMembers(app, db)

  app.get('/', async (request) => {
    const machines = await listMachines(memberCtx(db, request))
    return machines.map((machine) => ({ ...machine, connected: sessions.get(machine.id) !== undefined }))
  })

  // One machine as GET / lists it, with the repository mirrors it holds (P6-T13 workspaces).
  app.get(
    '/:name',
    { schema: { params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }) } },
    async (request) => {
      const ctx = memberCtx(db, request)
      const machine =
        (await listMachines(ctx)).find((m) => m.name === request.params.name) ??
        fail('DR201', { kind: 'machine', key: request.params.name })
      const workspaces = await run(ctx, (trx) => machineWorkspaces(trx, machine.id))
      return { ...machine, connected: sessions.get(machine.id) !== undefined, workspaces }
    },
  )

  // The machine's browser pool (P4 design §3.D): browsers and contexts by run as its hub reported them, and the hub
  // run's need and Job figures.
  app.get(
    '/:name/browser',
    { schema: { params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }) } },
    (request) => browserPoolView(memberCtx(db, request), pools, request.params.name),
  )

  // Exempt from Idempotency-Key: a stored replay would keep the code's plaintext for 24 h, and codes are stored only
  // as SHA-256. A retry mints a new code.
  app.post(
    '/pairing-codes',
    { schema: { body: Type.Object({ name: Name }, { additionalProperties: false }) } },
    async (request) => {
      const { code, expiresAt } = await createPairingCode(memberCtx(db, request), request.body.name)
      return { code, expiresAt, machineName: request.body.name }
    },
  )

  // Slots › Trava de RAM (P5-T92). The scheduler reads it on its next pass; a wake places what was waiting for room.
  app.post(
    '/:name/ram-gate',
    {
      schema: {
        headers: Headers,
        params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }),
        body: Type.Object({ bypass: Type.Boolean() }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => setRamGate(ctx, request.params.name, request.body.bypass)),
  )

  // Computador's machine commands (P5-T83, P5-T113): sent over the machine's session and answered by its CommandDone
  // (executor/gateway.ts Sessions.command). Exempt from Idempotency-Key: nothing is stored, and a stored replay would
  // hold a transaction for the whole wait. Human members only (DR453).
  const NameParams = Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) })

  // The executor restarts as an upgrade to its own image, so its runs carry on in the successor.
  app.post('/:name/restart', { schema: { params: NameParams } }, async (request) => {
    const machine = await commandTarget(memberCtx(db, request), request.params.name, 'restart the executor')
    await sessions.command(machine, 'machine-commands', { type: 'Restart', id: randomUUID() })
    return { name: machine.name, restarting: true }
  })

  // Scans the disk now; the scan arrives with a later report (`disk.scanned_at` moves).
  app.post('/:name/rescan', { schema: { params: NameParams } }, async (request) => {
    const machine = await commandTarget(memberCtx(db, request), request.params.name, 'rescan the disk')
    await sessions.command(machine, 'machine-commands', { type: 'Rescan', id: randomUUID() })
    return { name: machine.name, rescanning: true }
  })

  // Ends residual process trees the machine reported (memory.reclaim); the executor re-checks every pid.
  app.post(
    '/:name/reclaim',
    {
      schema: {
        params: NameParams,
        body: Type.Object(
          { pids: Type.Array(Type.Integer({ minimum: 1, maximum: 4294967295 }), { minItems: 1, maxItems: 100 }) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => {
      const machine = await commandTarget(memberCtx(db, request), request.params.name, 'end residual processes')
      const done = await sessions.command(machine, 'reclaim', {
        type: 'Reclaim',
        id: randomUUID(),
        pids: request.body.pids,
      })
      const outcome = done.reclaim ?? { killed: [], skipped: request.body.pids, freed_bytes: 0 }
      return { killed: outcome.killed, skipped: outcome.skipped, freedBytes: outcome.freed_bytes }
    },
  )

  app.post(
    '/:name/revoke',
    { schema: { headers: Headers, params: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }) } },
    async (request, reply) => {
      let revoked: { machineId: string; changedRuns: string[] } | undefined
      const sent = await mutateIdempotent(db, request, reply, async (ctx) => {
        const { name, machineId, changedRuns } = await revokeMachine(ctx, request.params.name)
        revoked = { machineId, changedRuns }
        return { name }
      })
      // mutateIdempotent has committed by now; a replayed key revokes nothing and closes nothing.
      if (revoked) {
        closeRevoked(sessions, revoked.machineId)
        for (const run of revoked.changedRuns) runEvents.emit('changed', run)
      }
      return sent
    },
  )
}
