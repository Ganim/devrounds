import { type Static, type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { fail } from '../errors/error.ts'

// Wire messages between executor and control plane, mirroring executor/crates/protocol/src/lib.rs 1:1 (JSON keys
// are the Rust field names). Both sides test against executor/crates/protocol/fixtures/*.json. Rust names the
// executor's messages ClientMessage and the control plane's ServerMessage.

export const PROTOCOL = 1
export const FEATURES = [
  'seq',
  'steps',
  'log-segments',
  'orphans',
  'trace-context',
  'acked-through',
  'withdraw',
  'job-env',
  'environment',
  'stall',
  'secret-env',
  'adopt',
  'agent-session',
  'memory-categories',
  'pty',
  'json-set',
  'run-jobs',
  'disk-scan',
  'notify',
  'machine-commands',
  'reclaim',
  'docker',
  'log-watch',
  'installed-binary',
  'run-files',
  'run-result',
  'capture',
  'isolation',
  'workspace',
  'pool-host',
  'checkout-ro',
] as const

const U32 = Type.Integer({ minimum: 0, maximum: 4294967295 })
const U16 = Type.Integer({ minimum: 0, maximum: 65535 })
// Rust sends u64; a JSON number above 2^53 would silently round here, so the schema refuses it. Seqs and byte counts
// stay far below. Values that can exceed it (a FILETIME start_time) travel as decimal strings.
const U64 = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const I64 = Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER })
const DecimalU64 = Type.String({ pattern: '^[0-9]{1,20}$' })
const RFC3339_UTC = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$' })
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()])
const OneOf = <T extends string[]>(...words: [...T]) => Type.Union(words.map((word) => Type.Literal(word)))

// Feature isolation: the isolation modes the machine runs (`none` always; `container` on Linux with Podman) and the
// container runtime's version.
const Probe = Type.Object({ program: Type.String(), args: Type.Array(Type.String()) })

// Feature pool-host: one pool container on a host executor's machine.
const PoolInstance = Type.Object({
  name: Type.String(),
  pool: Type.String(),
  deployment: Type.String(),
  running: Type.Boolean(),
})
export type PoolInstance = Static<typeof PoolInstance>

const MachineCapabilities = Type.Object({
  os: Type.String(),
  arch: Type.String(),
  isolation: Type.Array(Type.String()),
  container_runtime: Type.Optional(Type.String()),
  // Never sent by the executor: the gateway adds it when the session negotiated feature workspace, so claim_run sends
  // a workspace run only to such a machine (db/migrations/0087_workspaces.ts).
  workspace: Type.Optional(Type.Boolean()),
})
export type MachineCapabilities = Static<typeof MachineCapabilities>

const JobSpec = Type.Object({
  job_type: Type.String(),
  program: Type.String(),
  args: Type.Array(Type.String()),
  cwd: Type.String(),
  env_allow: Type.Array(Type.String()),
  timeout_s: U32,
  // Feature job-env: values the run gets (job type env_set, then the job's env); never secrets.
  env_set: Type.Record(Type.String(), Type.String()),
  // Feature environment: run in cwd just before the run, its stdout read back on RunStarted (environments/).
  environment_probe: Type.Optional(Type.Object({ program: Type.String(), args: Type.Array(Type.String()) })),
  // Feature stall: seconds without output and CPU after which the executor stops the run (reason stalled).
  stall_s: Type.Optional(U32),
  // Feature agent-session: the executor drives this agent session itself (engines/agent-runtime/session.ts) instead
  // of `program`. `credential_env` names the run variable holding the model credential, never its value.
  agent_session: Type.Optional(
    Type.Object({
      client: Type.String(),
      model: Type.Optional(Type.String()),
      credential_env: Type.Optional(Type.String()),
      session_id: Type.String(),
      prompt: Type.String(),
      system: Type.Optional(Type.String()),
      tools: Type.Array(Type.String()),
      max_turns: U32,
      tool_timeout_s: U32,
      // The run's per-run cap in USD (agent max_budget_usd and budgets, the lowest); the session stops at it.
      max_budget_usd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      // A json result's schema, for a model client that can hold the final answer to it.
      result_schema: Type.Optional(Type.Object({}, { additionalProperties: true })),
    }),
  ),
  // Feature pty: the run is a terminal session; `devrounds-executor pty-host` leads it and starts `program` in a
  // pseudo console of this size (sessions/).
  pty: Type.Optional(Type.Object({ cols: U16, rows: U16 })),
  // Feature json-set: values the executor merges into JSON files of the machine before the run starts
  // (engines/agent-runtime/contract.ts JsonSet).
  json_set: Type.Optional(
    Type.Array(
      Type.Object({
        dir_env: Type.Array(Type.String()),
        file: Type.String(),
        path: Type.Array(Type.String()),
        value: Type.Unknown(),
      }),
    ),
  ),
  // Feature run-files: files the executor writes under in/ of the run's directory before the run starts
  // (jobs/files.ts); content is base64.
  files: Type.Optional(Type.Array(Type.Object({ path: Type.String(), content_b64: Type.String() }))),
  // Feature run-result: the run leaves out/result.json, returned on RunFinished (job type expect_result).
  expect_result: Type.Optional(Type.Boolean()),
  // Feature capture: commands run in cwd before and after the run; the last `after` one's stdout returns on
  // RunFinished as the run's patch. `{before.N}` in an after argument is the N-th before command's output.
  capture: Type.Optional(
    Type.Object({
      before: Type.Array(Type.Object({ program: Type.String(), args: Type.Array(Type.String()) })),
      after: Type.Array(Type.Object({ program: Type.String(), args: Type.Array(Type.String()) })),
    }),
  ),
  // Feature isolation: the run's processes run in a rootless container (job type isolation, job-types/file.ts).
  // Absent: a native run. claim_run sends one only to a machine whose capabilities list the mode.
  isolation: Type.Optional(
    Type.Object({
      mode: Type.Literal('container'),
      image: Type.Optional(Type.String()),
      network: OneOf('none', 'egress'),
      memory_mb: Type.Optional(U32),
      read_only: Type.Boolean(),
      from_devcontainer: Type.Boolean(),
      // Feature checkout-ro: the checkout is mounted read-only (a code node's job, runs/dispatch.ts isolationSpec).
      checkout_read_only: Type.Optional(Type.Boolean()),
    }),
  ),
  // Feature workspace: the executor checks the job's repository out before the run and runs it there, in place of
  // cwd (workspaces/checkout.ts). `{mirror}` and `{checkout}` in an argument are the machine's paths; secret_env names
  // the Offer's secret_env entries that reach these commands only, never the run.
  workspace: Type.Optional(
    Type.Object({
      mirror: Type.String(),
      init: Type.Array(Probe),
      stage: Type.Array(Probe),
      fetch: Type.Array(Probe),
      store: Type.Array(Probe),
      checkout: Type.Array(Probe),
      remove: Type.Array(Probe),
      keep: Type.Array(Type.String()),
      write: Type.Record(Type.String(), Type.String()),
      scrub: Type.Array(Type.String()),
      env: Type.Record(Type.String(), Type.String()),
      secret_env: Type.Array(Type.String()),
    }),
  ),
})

export type AgentSessionSpec = NonNullable<Static<typeof JobSpec>['agent_session']>

// Feature environment: what the probe printed, as JSON, or why there is nothing (error). The exit code stands apart,
// as a probe may describe a failed environment and still print it.
const EnvironmentReading = Type.Object({
  output: Type.Unknown(),
  exit_code: Nullable(I64),
  error: Nullable(Type.String()),
})
export type EnvironmentReading = Static<typeof EnvironmentReading>

// `category` is executor, runs, system, apps, residual (set by the process tree) or a key of the executor's category
// rules (executor/crates/executor/src/memory.rs).
const Category = Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' })
// Feature reclaim: the root of a process tree nobody owns any more (executor/crates/executor/src/reclaim.rs), which a
// Reclaim may end. `reason` is already in the web's words.
const ReclaimCandidate = Type.Object({
  pid: U32,
  name: Type.String(),
  bytes: U64,
  processes: U32,
  reason: Type.String(),
  command_line: Type.String(),
})
export type ReclaimCandidate = Static<typeof ReclaimCandidate>
const MemoryReading = Type.Object({
  categories: Type.Array(Type.Object({ category: Category, bytes: U64, processes: U32 })),
  top: Type.Array(Type.Object({ name: Type.String(), category: Category, bytes: U64, processes: U32 })),
  reclaim: Type.Optional(Type.Array(ReclaimCandidate)),
})
export type MemoryReading = Static<typeof MemoryReading>

// Feature docker: the container engine and its broker (executor/crates/executor/src/docker.rs). `error` is why the
// engine did not answer, `broker_error` the same for the broker; the rest of a reading stays when one fails.
const BinaryReading = Type.Object({
  // The image the executor runs, and the copy the scheduled task starts (absent when there is none).
  running: Type.String(),
  installed: Nullable(Type.String()),
  same: Type.Boolean(),
})
export type BinaryReading = Static<typeof BinaryReading>

const DockerReading = Type.Object({
  read_at: RFC3339_UTC,
  vm_memory_bytes: Nullable(U64),
  vm_cpus: Nullable(U32),
  containers: Type.Array(
    Type.Object({
      name: Type.String(),
      memory_bytes: U64,
      memory_limit_bytes: U64,
      // Share of one core: 318 is a bit over three.
      cpu_percent: Type.Number({ minimum: 0 }),
    }),
  ),
  broker: Nullable(
    Type.Object({
      memory_used_bytes: U64,
      memory_limit_bytes: U64,
      memory_alarm: Type.Boolean(),
      disk_alarm: Type.Boolean(),
    }),
  ),
  error: Nullable(Type.String()),
  broker_error: Nullable(Type.String()),
})
export type DockerReading = Static<typeof DockerReading>

// One run's job: live members, their private bytes, and the most it ever committed at once (the kernel's own peak).
const RunJob = Type.Object({ run: Type.String(), members: U32, private_bytes: U64, peak_bytes: U64 })
export type RunJob = Static<typeof RunJob>

// Feature disk-scan: the executor's latest bounded, read-only scan (executor/crates/executor/src/disk.rs): the volumes
// holding what it measured, the named paths of its watch file, and the worktrees of the repositories it ran in. A
// measurement cut by the scan's budget says complete false; its bytes are a lower bound.
const DiskReading = Type.Object({
  scanned_at: RFC3339_UTC,
  duration_ms: U64,
  complete: Type.Boolean(),
  volumes: Type.Array(Type.Object({ root: Type.String(), total_bytes: U64, free_bytes: U64 })),
  paths: Type.Array(Type.Object({ name: Category, path: Type.String(), bytes: U64, complete: Type.Boolean() })),
  worktrees: Type.Array(
    Type.Object({
      path: Type.String(),
      branch: Nullable(Type.String()),
      bytes: U64,
      entries: U64,
      complete: Type.Boolean(),
    }),
  ),
})
export type DiskReading = Static<typeof DiskReading>

export const RUN_EVENTS = {
  Admitted: Type.Object({ kind: Type.Literal('Admitted'), run: Type.String() }),
  Delayed: Type.Object({
    kind: Type.Literal('Delayed'),
    run: Type.String(),
    reason: OneOf('memory', 'concurrency', 'memory_critical'),
    position: U32,
    need: U64,
    // null before the executor's first memory reading.
    available: Nullable(U64),
  }),
  RunStarted: Type.Object({
    kind: Type.Literal('RunStarted'),
    run: Type.String(),
    pid: U32,
    start_time: DecimalU64,
    boot_id: Type.String(),
    // Feature environment, for a job with an environment_probe. Absent from older executors.
    environment: Type.Optional(EnvironmentReading),
  }),
  StepStarted: Type.Object({ kind: Type.Literal('StepStarted'), run: Type.String(), step: U32, name: Type.String() }),
  StepFinished: Type.Object({
    kind: Type.Literal('StepFinished'),
    run: Type.String(),
    step: U32,
    outcome: OneOf('finished', 'failed'),
  }),
  LogSegment: Type.Object({
    kind: Type.Literal('LogSegment'),
    run: Type.String(),
    first_seq: U64,
    last_seq: U64,
    records: U32,
    zstd_base64: Type.String(),
  }),
  RunFinished: Type.Object({
    kind: Type.Literal('RunFinished'),
    run: Type.String(),
    reason: OneOf('exited', 'stopped', 'timeout', 'spawn_failed', 'infra', 'stalled'),
    exit_code: Nullable(I64),
    peak: U64,
    p95: U64,
    p50: U64,
    cpu_seconds: Type.Number({ minimum: 0 }),
    swept: U32,
    visible_windows: U32,
    tail: Type.Array(Type.String()),
    summary: Nullable(Type.String()),
    // Feature run-result: the parsed out/result.json of a run that exited 0 and expected one (at most 64 KiB).
    result: Type.Optional(Type.Unknown()),
    // Feature capture: the patch the job's capture commands printed, redacted by the executor (at most 5 MiB).
    capture: Type.Optional(Type.String()),
  }),
  Orphans: Type.Object({
    kind: Type.Literal('Orphans'),
    runs: Type.Array(Type.Object({ run: Type.String(), alive: Type.Boolean() })),
  }),
}

const RunEvent = Type.Union(Object.values(RUN_EVENTS))
export type RunEvent = Static<typeof RunEvent>

const eventFields = { type: Type.Literal('Event'), seq: U64, at: RFC3339_UTC }

export const EXECUTOR_MESSAGES = {
  Hello: Type.Object({
    type: Type.Literal('Hello'),
    protocol: U32,
    version: Type.String(),
    features: Type.Array(Type.String()),
    boot_id: Type.String(),
    // Feature acked-through: every seq up to this one was acked by some control plane. Absent from older executors.
    acked_through: Type.Optional(U64),
    // Feature adopt: runs this executor process took over from the one it replaced on an upgrade, still running.
    adopted: Type.Optional(Type.Array(Type.String())),
    // Feature isolation: what the machine can do, stored in machines.capabilities for claim_run.
    capabilities: Type.Optional(MachineCapabilities),
  }),
  MachineReport: Type.Object({
    type: Type.Literal('MachineReport'),
    total_memory: U64,
    available_memory: U64,
    commit_total: U64,
    commit_limit: U64,
    // Busy share of all CPUs, nominally 0-100. No maximum: Rust sends any f64, and a reading that rounds just past 100
    // must not reject the whole report.
    cpu_percent: Type.Number({ minimum: 0 }),
    memory_pressure: OneOf('normal', 'warn', 'critical'),
    running: U32,
    executor_private_bytes: U64,
    // Feature memory-categories: every process's private working set (Task Manager's Memory column) by category.
    // Absent from older executors and when the executor could not read the process table.
    memory: Type.Optional(MemoryReading),
    // Feature run-jobs: each running run's job at its latest sample, so a run's own children (the hub's browsers) are
    // measured from the Job, never by walking process names. Absent from older executors.
    jobs: Type.Optional(Type.Array(RunJob)),
    // Feature disk-scan: sent once per new scan and once per session; recordReport keeps the last one across the
    // reports without it. Absent from older executors.
    disk: Type.Optional(DiskReading),
    // Logical processors the executor may use. Absent from older executors.
    cpu_count: Type.Optional(U32),
    // Feature docker: the latest engine and broker reading, on every report. Absent from older executors.
    docker: Type.Optional(DockerReading),
    // Feature installed-binary: whether the scheduled task's copy of the executor is the binary running; an upgrade
    // that could not replace it leaves the next logon on the old build (F-0069). Absent from older executors.
    binary: Type.Optional(BinaryReading),
  }),
  // Feature machine-commands / reclaim: the answer to the Restart, Rescan or Reclaim of the same id; `error` says why
  // it was refused. Not sequenced, never acked.
  CommandDone: Type.Object({
    type: Type.Literal('CommandDone'),
    id: Type.String(),
    error: Type.Optional(Type.String()),
    reclaim: Type.Optional(Type.Object({ killed: Type.Array(U32), skipped: Type.Array(U32), freed_bytes: U64 })),
    // Feature pool-host: the containers a PoolProvision started or a PoolList found.
    pool: Type.Optional(Type.Array(PoolInstance)),
  }),
  // Live output only: no seq, never acked; the durable copy arrives as LogSegment events.
  LogChunk: Type.Object({
    type: Type.Literal('LogChunk'),
    run: Type.String(),
    stream: OneOf('stdout', 'stderr'),
    text: Type.String(),
  }),
  Event: Type.Object({ ...eventFields, event: RunEvent }),
  // Feature pty: terminal output after a PtyOpen, redacted, base64; never acked. The first one after each PtyOpen is the
  // snapshot of what the host still holds (a viewer resets its screen); `offset` counts the relay's bytes from there,
  // so a gap shows a lost chunk.
  PtyOutput: Type.Object({
    type: Type.Literal('PtyOutput'),
    run: Type.String(),
    offset: U64,
    data: Type.String(),
    snapshot: Type.Optional(Type.Boolean()),
  }),
  // Feature pty: the executor relays this run's terminal no more; `error` DR355 (no terminal) or DR559 (host failed).
  PtyClosed: Type.Object({ type: Type.Literal('PtyClosed'), run: Type.String(), error: Type.Optional(Type.String()) }),
}

// Parsing checks the envelope first so an unknown kind can still be read as an ignorable event.
const EventEnvelope = Type.Object({ ...eventFields, event: Type.Object({ kind: Type.String() }) })

export const CONTROL_PLANE_MESSAGES = {
  HelloAck: Type.Object({
    type: Type.Literal('HelloAck'),
    protocol: U32,
    features: Type.Array(Type.String()),
    machine_id: Type.String(),
    last_seq: U64,
    // Feature withdraw: runs offered to this machine and withdrawn in the last 7 days (expired, or stopped while the
    // machine was offline); the executor drops any it has not spawned. Empty without the feature.
    withdrawn: Type.Array(Type.String()),
  }),
  Offer: Type.Object({
    type: Type.Literal('Offer'),
    run: Type.String(),
    job: JobSpec,
    memory_need: U64,
    trace_parent: Nullable(Type.String()),
    // Feature secret-env: vault values the run gets as environment variables, sent only on a session that negotiated
    // it and only to the run's executor; it applies them at spawn and never stores them (P4 design §2.A 6). `name` is
    // the variable, `secret` the vault name, which the executor's redaction marker shows, as the control plane's does.
    secret_env: Type.Optional(
      Type.Array(Type.Object({ name: Type.String(), secret: Type.String(), value: Type.String() })),
    ),
  }),
  Stop: Type.Object({ type: Type.Literal('Stop'), run: Type.String(), reason: OneOf('cancel', 'orphan_policy') }),
  Ack: Type.Object({ type: Type.Literal('Ack'), seq: U64 }),
  Resync: Type.Object({ type: Type.Literal('Resync'), from_seq: U64 }),
  // Feature pty: relay this run's terminal to this session (sent again after every HelloAck while viewers watch).
  PtyOpen: Type.Object({ type: Type.Literal('PtyOpen'), run: Type.String(), cols: U16, rows: U16 }),
  PtyInput: Type.Object({ type: Type.Literal('PtyInput'), run: Type.String(), data: Type.String() }),
  PtyResize: Type.Object({ type: Type.Literal('PtyResize'), run: Type.String(), cols: U16, rows: U16 }),
  PtyClose: Type.Object({ type: Type.Literal('PtyClose'), run: Type.String() }),
  // Feature notify: show this member notification as a system toast on the machine (notifications/toast.ts). Best
  // effort and never acked: the executor logs a toast it could not show. `url` is the web's absolute address of the item.
  Notify: Type.Object({
    type: Type.Literal('Notify'),
    id: Type.String({ maxLength: 300 }),
    title: Type.String({ maxLength: 300 }),
    body: Type.String({ maxLength: 1000 }),
    url: Type.String({ maxLength: 2000 }),
  }),
  // Feature machine-commands: restart the executor in place as an upgrade to the image it runs, so its runs carry on.
  Restart: Type.Object({ type: Type.Literal('Restart'), id: Type.String() }),
  // Feature machine-commands: scan the disk now; the scan rides on the next report.
  Rescan: Type.Object({ type: Type.Literal('Rescan'), id: Type.String() }),
  // Feature reclaim: end the residual trees rooted at `pids`; the executor ends only roots still residual.
  Reclaim: Type.Object({ type: Type.Literal('Reclaim'), id: Type.String(), pids: Type.Array(U32) }),
  // Feature log-watch: someone watches this run's live output (executor/live-logs.ts), so its executor sends its
  // LogChunks; a session starts with none watched and hears them again after every HelloAck.
  LogWatch: Type.Object({ type: Type.Literal('LogWatch'), run: Type.String() }),
  // Feature log-watch: nobody watches this run's live output any more.
  LogUnwatch: Type.Object({ type: Type.Literal('LogUnwatch'), run: Type.String() }),
  // Feature pool-host (compute/vps-container.ts): start pool machine `name` as a rootless container running the host's
  // executor binary, which pairs with the single-use `code` and serves; no other credential goes in.
  PoolProvision: Type.Object({
    type: Type.Literal('PoolProvision'),
    id: Type.String(),
    name: Type.String(),
    pool: Type.String(),
    deployment: Type.String(),
    image: Type.String(),
    url: Type.String(),
    code: Type.String(),
    memory_mb: U32,
    cpus: U32,
  }),
  // Feature pool-host: remove pool machine `name`'s container; one already gone counts as removed.
  PoolRelease: Type.Object({ type: Type.Literal('PoolRelease'), id: Type.String(), name: Type.String() }),
  // Feature pool-host: list every pool container on the host.
  PoolList: Type.Object({ type: Type.Literal('PoolList'), id: Type.String() }),
}

export type Hello = Static<typeof EXECUTOR_MESSAGES.Hello>
export type MachineReport = Static<typeof EXECUTOR_MESSAGES.MachineReport>
type UnknownEvent = { kind: 'Unknown' }
export type EventMessage = Static<typeof EventEnvelope> & { event: RunEvent | UnknownEvent }
export type PtyOutput = Static<typeof EXECUTOR_MESSAGES.PtyOutput>
export type PtyClosed = Static<typeof EXECUTOR_MESSAGES.PtyClosed>
export type CommandDone = Static<typeof EXECUTOR_MESSAGES.CommandDone>
export type ExecutorMessage =
  | Hello
  | MachineReport
  | Static<typeof EXECUTOR_MESSAGES.LogChunk>
  | EventMessage
  | PtyOutput
  | PtyClosed
  | CommandDone
export type ControlPlaneMessage = {
  [K in keyof typeof CONTROL_PLANE_MESSAGES]: Static<(typeof CONTROL_PLANE_MESSAGES)[K]>
}[keyof typeof CONTROL_PLANE_MESSAGES]

function check<T extends TSchema>(schema: T, value: unknown, type: string, prefix = ''): Static<T> {
  const first = Value.Errors(schema, value).First()
  if (first) fail('DR150', { type, path: `${prefix}${first.path}` || '/', reason: first.message })
  return value as Static<T>
}

function known<T extends object>(table: T, key: string): key is Extract<keyof T, string> {
  return Object.hasOwn(table, key)
}

/** Parses one executor frame. Unknown types and event kinds come back as Unknown for the caller to ignore. */
export function parseExecutorMessage(text: string): ExecutorMessage | { type: 'Unknown' } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    fail('DR150', { path: '/', reason: `not JSON: ${(err as Error).message}` })
  }
  const type = (value as { type?: unknown } | null)?.type
  if (typeof type !== 'string') fail('DR150', { path: '/type', reason: 'missing or not a string' })
  if (!known(EXECUTOR_MESSAGES, type)) return { type: 'Unknown' }
  if (type !== 'Event') return check(EXECUTOR_MESSAGES[type], value, type)
  const event = check(EventEnvelope, value, type)
  const { kind } = event.event
  if (!known(RUN_EVENTS, kind)) return { ...event, event: { kind: 'Unknown' } }
  return { ...event, event: check(RUN_EVENTS[kind], event.event, type, '/event') }
}

/** The features both sides speak, in the order of `ours`. */
export function negotiate(ours: readonly string[], theirs: readonly string[]): string[] {
  return ours.filter((feature) => theirs.includes(feature))
}

/** The session's features for this Hello; DR151 when the executor speaks another protocol. */
export function checkHello(hello: Hello): string[] {
  if (hello.protocol !== PROTOCOL) fail('DR151', { got: hello.protocol, supported: PROTOCOL })
  return negotiate(FEATURES, hello.features)
}

/**
 * Orders one session's events. `new` only for lastSeq + 1, which advances; `duplicate` for anything already applied.
 * A seq past lastSeq + 1 is a gap: the first answers `gap` (send one Resync), and later ones while the same seq is
 * still missing answer `duplicate` (ignore them; the resync resends them in order).
 */
export class SeqTracker {
  lastSeq: bigint
  #gapAnsweredFor: bigint | null = null

  constructor(lastSeq: bigint = 0n) {
    this.lastSeq = lastSeq
  }

  accept(seq: number | bigint): 'new' | 'duplicate' | 'gap' {
    const next = BigInt(seq)
    const expected = this.lastSeq + 1n
    if (next === expected) {
      this.lastSeq = next
      this.#gapAnsweredFor = null
      return 'new'
    }
    if (next < expected || this.#gapAnsweredFor === expected) return 'duplicate'
    this.#gapAnsweredFor = expected
    return 'gap'
  }
}
