import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { FastifyBaseLogger } from 'fastify'
import type { Kysely } from 'kysely'
import type { WebSocket } from 'ws'
import { bearer } from '../auth/tokens.ts'
import { defaultArtifactsRoot } from '../config.ts'
import { toDevRoundsError } from '../convert-error.ts'
import type { Database } from '../db/schema.ts'
import { ingestAgentSegment } from '../engines/agent-runtime/engine.ts'
import { putRunPatch } from '../engines/storage/artifacts.ts'
import { DevRoundsError, fail } from '../errors/error.ts'
import { type PairingLimiter, redeemPairingCode, resolveMachineToken } from '../machines/pairing.ts'
import { CLOSE_REVOKED, recordHello, recordReport } from '../machines/service.ts'
import type { TenantCtx, Trx } from '../planning/resolve.ts'
import { pendingOffers, recentlyWithdrawn, runEvents } from '../runs/dispatch.ts'
import { type LogCtx, storeSegment } from '../runs/log-store.ts'
import { applyOrphans, applyRunEvent, pendingOrphanStops, reportFinished } from '../runs/record.ts'
import { redactValue } from '../secrets/redact.ts'
import { runRedactor } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import type { Telemetry } from '../telemetry/otel.ts'
import { withTenant } from '../tenancy/scope.ts'
import { LiveLogs } from './live-logs.ts'
import {
  type CommandDone,
  type ControlPlaneMessage,
  checkHello,
  type EventMessage,
  PROTOCOL,
  parseExecutorMessage,
  SeqTracker,
} from './protocol.ts'
import { Terminals } from './terminals.ts'

// WebSocket close codes the executor acts on: 4400 protocol (no or bad Hello), 4401 token (pair again, see
// CLOSE_REVOKED), 4409 replaced by a newer session of the same machine (do not reconnect and steal it back). 4408
// ends a session that let an offer run out (scheduler/expiry.ts); the executor reconnects as for any drop, and the
// HelloAck of the new session lists the run as withdrawn.
export const CLOSE_PROTOCOL = 4400
export const CLOSE_OFFER_TIMEOUT = 4408
export const CLOSE_REPLACED = 4409
// A session is pinged this often and ended after two pings in a row go unanswered, so a half-open connection (a
// machine that slept, a NAT that dropped the mapping) stops receiving offers within 3 intervals, 45 s.
export const PING_MS = 15_000
const MAX_MISSED_PONGS = 2
// RFC 6455 "internal error"; data stays out of the reason like 5xx bodies (see server.ts).
const CLOSE_INTERNAL = 1011
export const HELLO_TIMEOUT_MS = 10_000
// How long a machine command waits for its CommandDone: a Restart waits on the successor starting.
export const COMMAND_TIMEOUT_MS = 15_000
// A LogSegment carries at most 1 MiB compressed, ~1.4 MiB as base64.
export const MAX_PAYLOAD = 4 * 1024 * 1024

// A close reason is at most 123 bytes of UTF-8.
const MAX_REASON_BYTES = 123

// The machine's latest MachineReport in this session, stamped with this process's clock: the scheduler places only
// on a machine whose report is recent (scheduler/scheduler.ts). `idleAvailable`: the available memory of the latest
// report with no run (`running` 0) in this session, the base scheduler/placeable.ts runningUsed measures runs against.
export type MachineMemory = { at: number; availableMemory: bigint; totalMemory: bigint; idleAvailable?: bigint }
// `features`: negotiated at Hello; the scheduler offers only to a session that speaks job-env. `secure`: the upgrade
// request's link was encrypted (api/client-address.ts secureLink); a run with secrets goes only to such a session.
type Session = { tenantId: string; socket: WebSocket; features: string[]; secure: boolean; report?: MachineMemory }

/** What the gateway wakes when a machine of the tenant may take work. */
export type SchedulerPoke = { poke(tenantId: string): void }

// The reason the executor reads: `DR### <data json>`, the same line it prints for its own errors.
function reasonOf(error: DevRoundsError): string {
  let reason = `${error.code} ${JSON.stringify(error.data)}`
  while (Buffer.byteLength(reason) > MAX_REASON_BYTES) reason = reason.slice(0, -1)
  return reason
}

const REASONS: Record<number, string> = {
  [CLOSE_REVOKED]: reasonOf(new DevRoundsError('DR452')),
  [CLOSE_REPLACED]: 'replaced by a newer session of this machine',
  [CLOSE_OFFER_TIMEOUT]: 'an offer was not answered in time',
}

/** Live executor sessions of this process, one per machine. */
export class Sessions {
  #live = new Map<string, Session>()
  #watchers = new Set<(tenantId: string, machineId: string) => void>()
  // Machine commands waiting for their CommandDone, by command id.
  #pending = new Map<string, { machineId: string; resolve: (done: CommandDone) => void }>()
  // The terminal relays over these sessions (feature pty); they outlive a session, as the terminals do on the machine.
  readonly terminals = new Terminals((machineId, message) => this.send(machineId, message))
  // Live output of running runs for the web's log tail (executor/live-logs.ts); a machine whose session speaks
  // log-watch is told which runs to send, and sends no other.
  readonly logs = new LiveLogs((machineId, message) => {
    if (this.#live.get(machineId)?.features.includes('log-watch')) this.send(machineId, message)
  })

  get(machineId: string): Session | undefined {
    return this.#live.get(machineId)
  }

  list(): { machineId: string; tenantId: string; features: string[]; report?: MachineMemory }[] {
    return [...this.#live].map(([machineId, { tenantId, features, report }]) => ({
      machineId,
      tenantId,
      features,
      report,
    }))
  }

  /** False when the machine has no live session. */
  send(machineId: string, message: ControlPlaneMessage): boolean {
    const session = this.#live.get(machineId)
    if (!session) return false
    session.socket.send(JSON.stringify(message))
    return true
  }

  close(machineId: string, code: number): void {
    const session = this.#live.get(machineId)
    if (!session) return
    this.#live.delete(machineId)
    session.socket.close(code, REASONS[code])
    this.#changed(session.tenantId, machineId)
  }

  // A newer session wins: after an executor restart the old process may still hold a socket that has not timed out.
  open(machineId: string, session: Session): void {
    this.close(machineId, CLOSE_REPLACED)
    this.#live.set(machineId, session)
    this.#changed(session.tenantId, machineId)
  }

  ended(machineId: string, session: Session): void {
    if (this.#live.get(machineId) !== session) return
    this.#live.delete(machineId)
    this.#changed(session.tenantId, machineId)
  }

  /**
   * Sends a machine command (Restart, Rescan, Reclaim) and waits for its CommandDone. DR360 when the machine has no
   * session or its executor does not speak `feature`; DR361 when the executor refused it or did not answer within
   * `timeoutMs` (a Restart that succeeded may still lose its answer with the old session; the caller says so).
   */
  async command(
    machine: { id: string; name: string },
    feature: string,
    message: Extract<
      ControlPlaneMessage,
      { type: 'Restart' | 'Rescan' | 'Reclaim' | 'PoolProvision' | 'PoolRelease' | 'PoolList' }
    >,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<CommandDone> {
    const session = this.#live.get(machine.id)
    const command = message.type
    if (!session) fail('DR360', { machine: machine.name, command, reason: 'it is not connected' })
    if (!session.features.includes(feature)) {
      fail('DR360', { machine: machine.name, command, reason: `its executor is too old (no ${feature}); upgrade it` })
    }
    const done = new Promise<CommandDone | null>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(message.id)
        resolve(null)
      }, timeoutMs)
      this.#pending.set(message.id, {
        machineId: machine.id,
        resolve: (answer) => {
          clearTimeout(timer)
          this.#pending.delete(message.id)
          resolve(answer)
        },
      })
    })
    session.socket.send(JSON.stringify(message))
    const answer = await done
    if (!answer) fail('DR361', { machine: machine.name, command, reason: 'no answer in time' })
    if (answer.error !== undefined) fail('DR361', { machine: machine.name, command, reason: answer.error })
    return answer
  }

  /** Hands a CommandDone to the command waiting for it; one from another machine or after the wait is dropped. */
  commandDone(machineId: string, done: CommandDone): void {
    const pending = this.#pending.get(done.id)
    if (pending?.machineId === machineId) pending.resolve(done)
  }

  /** Calls `onChange` whenever a machine connects or disconnects (the machines page shows it, api/server.ts). */
  watch(onChange: (tenantId: string, machineId: string) => void): () => void {
    this.#watchers.add(onChange)
    return () => {
      this.#watchers.delete(onChange)
    }
  }

  #changed(tenantId: string, machineId: string): void {
    for (const onChange of this.#watchers) onChange(tenantId, machineId)
  }
}

type GatewayOptions = {
  db: Kysely<Database>
  sessions: Sessions
  limiter: PairingLimiter
  logsRoot: string
  telemetry?: Telemetry | null
  scheduler?: SchedulerPoke
  pingMs?: number
  // Redacts the secret values resolved for a run from its output; without one the vault has no KEK.
  vault?: Vault
  // Where the storage providers keep local bytes; the patch a run captured is stored as an artifact there.
  artifactsRoot?: string
}

// Moves machines.last_seq to `seq`, only while it is below: the row lock and condition keep a replaced session still
// draining frames from applying a seq the newer one already did. False when the seq was applied already.
async function advanceLastSeq(trx: Trx, machineId: string, seq: number): Promise<boolean> {
  const row = await trx
    .updateTable('machines')
    .set({ last_seq: seq })
    .where('id', '=', machineId)
    .where('last_seq', '<', String(seq))
    .returning('id')
    .executeTakeFirst()
  return row !== undefined
}

type Rejected = { code: string; machineId: string; seq: number; run?: string }

// A rejected event is deterministic: replaying it fails the same way, so its seq counts as applied (nothing else
// changes) or it would block every later event. Only the code and identifiers are logged, never the payload.
async function skipEvent(ctx: TenantCtx, rejected: Rejected, log: FastifyBaseLogger) {
  log.warn(rejected, 'executor event rejected; counted as applied')
  await withTenant(ctx.db, ctx.tenantId, (trx) => advanceLastSeq(trx, rejected.machineId, rejected.seq))
}

/**
 * Applies one new event and moves machines.last_seq to its seq in one transaction, so after a crash the executor
 * resends exactly what was not applied. An event applyRunEvent rejects with a DevRounds code below DR5xx (DR351,
 * DR201, an input code) rolls back and is skipped (skipEvent); any other failure, DR5xx included, throws and closes
 * the session 1011, so the executor resends it later. Unknown event kinds advance last_seq and change nothing else. The Stops an Orphans event answers
 * go out through `reply` after the commit and before the caller's Ack: the executor reads an Ack of its Orphans event
 * with no Stop before it as the let_finish policy.
 */
async function applyEvent(
  ctx: LogCtx,
  machineId: string,
  message: EventMessage,
  log: FastifyBaseLogger,
  reply: (message: ControlPlaneMessage) => void,
  telemetry: Telemetry | null,
  vault: Vault,
  artifactsRoot: string,
) {
  try {
    // The patch of a RunFinished applied now, redacted with the run's secrets inside the transaction.
    let patch: string | undefined
    const applied = await withTenant(ctx.db, ctx.tenantId, async (trx) => {
      const none = { changed: [] as string[], replies: [] as ControlPlaneMessage[] }
      let { event } = message
      if (!(await advanceLastSeq(trx, machineId, message.seq)) || event.kind === 'Unknown') return none
      // The second fence after the executor's own redaction (P4 design §2.A 6): output of a run that got secrets is
      // stored only with the values it got replaced, whatever the executor sent (an orphan's recovered segments were
      // cut by a process that never had them).
      const output =
        event.kind === 'LogSegment' || event.kind === 'StepStarted' || event.kind === 'RunFinished'
          ? event.run
          : undefined
      const redactor = output === undefined ? undefined : await runRedactor({ ...ctx, trx }, vault, output)
      // A segment changes no run state, so nobody waiting on the run is woken for it.
      if (event.kind === 'LogSegment') {
        await storeSegment({ ...ctx, trx }, event.run, event, { machineId, redact: redactor })
        // Agent events are read from the same lines, so they get the same redaction.
        await ingestAgentSegment(trx, ctx.tenantId, event.run, event, redactor)
        return none
      }
      if (event.kind === 'StepStarted' && redactor) event = { ...event, name: redactor(event.name) }
      if (event.kind === 'RunFinished' && redactor) {
        event = {
          ...event,
          tail: event.tail.map(redactor),
          summary: event.summary === null ? null : redactor(event.summary),
          capture: event.capture === undefined ? undefined : redactor(event.capture),
          // A code node's returned value is output too: one that returns a secret it read is stored redacted.
          result: event.result === undefined ? undefined : redactValue(event.result, redactor),
        }
      }
      if (event.kind === 'RunFinished') patch = event.capture
      const at = new Date(message.at)
      if (event.kind === 'Orphans') {
        const { stops, changed } = await applyOrphans({ ...ctx, trx }, machineId, event, at, log)
        return { changed: [...event.runs.map((orphan) => orphan.run), ...changed], replies: stops }
      }
      const others = await applyRunEvent({ ...ctx, trx }, machineId, event, at, log)
      return { changed: [event.run, ...others], replies: [] }
    })
    for (const message of applied.replies) reply(message)
    // After the commit, so a waiting `GET /runs/:id?wait` reads the new state.
    for (const run of applied.changed) runEvents.emit('changed', run)
    if (patch && message.event.kind === 'RunFinished' && applied.changed.length > 0) {
      await storePatch(ctx, vault, artifactsRoot, message.event.run, patch, log)
    }
    // Only for a RunFinished applied now, never for a repeat of one already applied.
    if (telemetry && message.event.kind === 'RunFinished' && applied.changed.length > 0) {
      await reportFinished(ctx, telemetry, message.event.run, log)
    }
  } catch (err) {
    // A DR5xx is this side's fault (DR501 wraps a database error), not the event's: a replay can succeed.
    if (!(err instanceof DevRoundsError) || err.code.startsWith('DR5')) throw err
    const run = 'run' in message.event ? message.event.run : undefined
    await skipEvent(ctx, { code: err.code, machineId, seq: message.seq, run }, log)
  }
}

/**
 * Keeps the patch a finished run captured as its private artifact. After the commit, because the bytes go to a storage
 * provider; a failure is logged and swallowed, as a replay of the event would be skipped by seq anyway and a missing
 * patch never changes how the run ended. A crash between the commit and the upload loses the patch.
 */
async function storePatch(
  ctx: LogCtx,
  vault: Vault,
  artifactsRoot: string,
  runId: string,
  patch: string,
  log: FastifyBaseLogger,
) {
  try {
    const owner = await withTenant(ctx.db, ctx.tenantId, (trx) =>
      trx
        .selectFrom('runs as r')
        .innerJoin('jobs as j', 'j.id', 'r.job_id')
        .select(['j.project_id', 'j.task_id', 'j.created_by'])
        .where('r.id', '=', runId)
        .executeTakeFirstOrThrow(),
    )
    await putRunPatch(ctx.db, vault, artifactsRoot, {
      tenantId: ctx.tenantId,
      projectId: owner.project_id,
      runId,
      taskId: owner.task_id,
      memberId: owner.created_by,
      bytes: Buffer.from(patch, 'utf8'),
    })
  } catch (err) {
    log.warn({ err, run: runId }, 'run patch not stored')
  }
}

// The seq of an Event frame that failed its shape check, when the envelope still names a usable one.
function rejectedSeq(text: string): number | undefined {
  try {
    const value = JSON.parse(text) as { type?: unknown; seq?: unknown } | null
    const seq = value?.seq
    if (value?.type !== 'Event' || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined
    return seq
  } catch {
    return undefined
  }
}

// Messages are handled one at a time, in arrival order, on a promise chain: the listener must be attached before the
// token lookup awaits, or frames sent right after the upgrade are lost.
function serveSession(
  socket: WebSocket,
  authorization: string | undefined,
  secure: boolean,
  opts: GatewayOptions,
  log: FastifyBaseLogger,
) {
  const { db, sessions } = opts
  const vault = opts.vault ?? new Vault(null)
  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot()
  let machine: { tenantId: string; machineId: string } | undefined
  let session: Session | undefined
  // From HelloAck on: the last seq applied for this machine, as of this session.
  let tracker: SeqTracker | undefined
  let closed = false

  const end = (code: number, error: DevRoundsError) => {
    if (closed) return
    closed = true
    if (machine && session) sessions.ended(machine.machineId, session)
    socket.close(code, reasonOf(error))
  }

  const hello = setTimeout(
    () =>
      end(CLOSE_PROTOCOL, new DevRoundsError('DR150', { type: 'Hello', path: '/', reason: 'no Hello within 10 s' })),
    HELLO_TIMEOUT_MS,
  )

  // terminate, not close: a peer that answers no ping would not answer the closing handshake either. The session
  // leaves `sessions` first, so the scheduler stops placing on it before the socket is gone.
  let missedPongs = 0
  socket.on('pong', () => {
    missedPongs = 0
  })
  const heartbeat = setInterval(() => {
    if (missedPongs >= MAX_MISSED_PONGS) {
      closed = true
      if (machine && session) sessions.ended(machine.machineId, session)
      log.warn({ machineId: machine?.machineId }, 'executor session answered no ping; ended')
      socket.terminate()
      return
    }
    missedPongs += 1
    socket.ping()
  }, opts.pingMs ?? PING_MS)

  const handle = async (text: string) => {
    if (closed || !machine) return
    const ctx = { db, tenantId: machine.tenantId, logsRoot: opts.logsRoot }
    let message: ReturnType<typeof parseExecutorMessage>
    try {
      message = parseExecutorMessage(text)
    } catch (err) {
      if (!session) return end(CLOSE_PROTOCOL, toDevRoundsError(err))
      // One bad frame does not end a session that runs work; the executor and control plane differ in version.
      const seq = rejectedSeq(text)
      if (seq === undefined || !tracker) {
        log.warn({ err, machineId: machine.machineId }, 'executor message rejected')
        return
      }
      // A malformed event still takes its place in the sequence, or the gap behind it would never close.
      const { code } = toDevRoundsError(err)
      const rejected = { code, machineId: machine.machineId, seq }
      return sequenced(seq, () => skipEvent(ctx, rejected, log))
    }
    if (!session) {
      if (message.type !== 'Hello') {
        const reason = 'the first message must be Hello'
        return end(CLOSE_PROTOCOL, new DevRoundsError('DR150', { type: message.type, path: '/type', reason }))
      }
      const features = checkHello(message)
      clearTimeout(hello)
      session = { tenantId: machine.tenantId, socket, features, secure }
      sessions.open(machine.machineId, session)
      // Revoked between the token lookup and now: the update finds no live row.
      const seen = await recordHello(
        ctx,
        machine.machineId,
        message.version,
        message.acked_through,
        features.includes('isolation') && message.capabilities
          ? { ...message.capabilities, workspace: features.includes('workspace') }
          : null,
      )
      if (seen === null) return end(CLOSE_REVOKED, new DevRoundsError('DR452'))
      const { lastSeq, raisedFrom } = seen
      if (raisedFrom !== null) {
        // The events between were applied by another machine row or lost with a restored database; logged, not waited for.
        const gap = { machineId: machine.machineId, lastSeq: Number(raisedFrom), ackedThrough: Number(lastSeq) }
        log.warn({ ...gap, lost: gap.ackedThrough - gap.lastSeq }, 'executor acked past last_seq; last_seq raised')
      }
      if (message.adopted?.length) {
        // The runs stay as they are: the new session reports their events and ending as the old one would have.
        log.info(
          { machineId: machine.machineId, adopted: message.adopted },
          'executor took over running runs on an upgrade',
        )
      }
      if (closed) return
      tracker = new SeqTracker(lastSeq)
      // An executor without the feature would ignore the list, so it gets none and the query is skipped.
      const withdrawn = features.includes('withdraw') ? await recentlyWithdrawn(ctx, machine.machineId) : []
      if (closed) return
      sessions.send(machine.machineId, {
        type: 'HelloAck',
        protocol: PROTOCOL,
        features,
        machine_id: machine.machineId,
        last_seq: Number(lastSeq),
        withdrawn,
      })
      // The derived outbox (see pendingOffers in runs/dispatch.ts): no command is queued anywhere, each one is recomputed
      // from committed state on every HelloAck, together with `withdrawn` above, so a send lost with a dropped session
      // is simply made again.
      // Offers lost with an earlier session; on the chain, so they go out before any later frame is handled.
      const pending = await pendingOffers(ctx, machine.machineId, { vault, features, secure })
      for (const offer of pending.offers) reply(offer)
      for (const run of pending.changed) runEvents.emit('changed', run)
      // Orphan Stops lost the same way; they must precede this session's first Ack (see pendingOrphanStops).
      for (const stop of await pendingOrphanStops(ctx, machine.machineId)) reply(stop)
      // Relays still watched; the executor dropped every relay with its old session.
      if (features.includes('pty')) sessions.terminals.reopen(machine.machineId)
      // Live logs still watched; a new session starts with none.
      if (features.includes('log-watch')) sessions.logs.reopen(machine.machineId)
      opts.scheduler?.poke(machine.tenantId)
      return
    }
    if (message.type === 'MachineReport') {
      const availableMemory = BigInt(message.available_memory)
      session.report = {
        at: Date.now(),
        availableMemory,
        totalMemory: BigInt(message.total_memory),
        idleAvailable: message.running === 0 ? availableMemory : session.report?.idleAvailable,
      }
      await recordReport(ctx, machine.machineId, message)
      // Freed memory may fit a queued run, and the first report is what makes the machine placeable at all.
      opts.scheduler?.poke(machine.tenantId)
    }
    if (message.type === 'Event') {
      const event = message
      const { machineId } = machine
      await sequenced(event.seq, () =>
        applyEvent(ctx, machineId, event, log, reply, opts.telemetry ?? null, vault, artifactsRoot),
      )
    }
    // Terminal output for the viewers of a run of this machine (executor/terminals.ts); not sequenced, a relay that
    // breaks starts again with a snapshot.
    if (message.type === 'PtyOutput') sessions.terminals.output(machine.machineId, message)
    if (message.type === 'PtyClosed') sessions.terminals.closed(machine.machineId, message)
    // Live output for whoever watches the run (GET /runs/:id/logs/live); not sequenced, the durable copy arrives as
    // LogSegment events. Unknown types are ignored by design.
    if (message.type === 'LogChunk') sessions.logs.publish(machine.tenantId, machine.machineId, message)
    if (message.type === 'CommandDone') sessions.commandDone(machine.machineId, message)
  }

  // Ack is cumulative, so it always names tracker.lastSeq, the last applied seq, never the incoming one: acking an
  // ahead-of-gap event would let the executor drop the events still missing.
  // `apply` runs only for the next seq.
  const sequenced = async (seq: number, apply: () => Promise<void>) => {
    if (!tracker) return
    const verdict = tracker.accept(seq)
    if (verdict === 'gap') return reply({ type: 'Resync', from_seq: Number(tracker.lastSeq + 1n) })
    if (verdict === 'new') await apply()
    reply({ type: 'Ack', seq: Number(tracker.lastSeq) })
  }

  // This session's own socket: once replaced, sessions.send would reach the newer session.
  const reply = (message: ControlPlaneMessage) => {
    if (!closed) socket.send(JSON.stringify(message))
  }

  // A server fault (the database, usually): logged here, never sent to the client, and the executor reconnects
  // after its backoff.
  const internal = (err: unknown, message: string) => {
    log.error({ err, machineId: machine?.machineId }, message)
    end(CLOSE_INTERNAL, new DevRoundsError('DR501'))
  }

  let chain = resolveMachineToken(db, bearer(authorization)).then(
    (found) => {
      machine = found
    },
    (err) => {
      // Only a token the control plane rejected closes 4401: the executor stops for good and needs a new pairing.
      if (err instanceof DevRoundsError && err.code === 'DR452') return end(CLOSE_REVOKED, err)
      internal(err, 'machine token lookup failed')
    },
  )
  socket.on('message', (data) => {
    const text = data.toString()
    chain = chain
      .then(() => handle(text))
      .catch((err) => {
        const error = toDevRoundsError(err)
        if (error.code !== 'DR501') return end(CLOSE_PROTOCOL, error)
        internal(err, 'executor message failed')
      })
  })
  socket.on('close', () => {
    clearTimeout(hello)
    clearInterval(heartbeat)
    closed = true
    if (machine && session) sessions.ended(machine.machineId, session)
  })
}

// Executor-facing routes. Neither carries a member token: pairing trades a one-time code for a machine token, and
// the session authenticates with that token.
export const executorRoutes: FastifyPluginAsyncTypebox<GatewayOptions> = async (app, opts) => {
  app.post(
    '/pair',
    {
      schema: {
        body: Type.Object(
          {
            code: Type.String({ maxLength: 64 }),
            os: Type.String({ minLength: 1, maxLength: 100 }),
            version: Type.String({ minLength: 1, maxLength: 100 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => {
      const { code, os, version } = request.body
      // clientIp is the socket's address, or the proxy's header only when the socket is the configured proxy
      // (api/client-address.ts): a guesser cannot pick a fresh failure bucket per request by sending a header, and
      // behind the proxy the buckets still key by the real client instead of one shared proxy address.
      return redeemPairingCode(opts.db, opts.limiter, code, { os, version }, request.clientIp)
    },
  )

  app.get('/connect', { websocket: true }, (socket, request) =>
    serveSession(socket, request.headers.authorization, request.secureLink, opts, request.log),
  )
}
