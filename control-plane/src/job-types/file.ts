import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { FailureClass, MaxRisk } from '../db/schema.ts'
import { agentWithDefaults, findAgentIssue } from '../engines/agent-runtime/agent-def.ts'
import { type AgentDef, AgentSchema, SESSION_PROGRAM } from '../engines/agent-runtime/contract.ts'
import { HUB_TOKEN_VAR, MACHINE_FAMILIES } from '../engines/hub/contract.ts'
import { findAgentRuntime, findHubTool, hubFamilies } from '../engines/registry.ts'
import { ENVIRONMENT_MODES, ENVIRONMENT_PROVIDERS, type JobTypeEnvironment } from '../environments/index.ts'
import { FAILURE_CLASSES, RULE_CLASSES } from '../runs/classify.ts'
import { type Issue, parseYamlFile } from '../yaml-file.ts'

// A job type file, e.g. `devrounds jobtype set check.yaml`. Omitted fields take the defaults of the job_types columns.
const Key = Type.String({ minLength: 1, maxLength: 200 })
const OneOf = <T extends string[]>(...words: [...T]) => Type.Union(words.map((word) => Type.Literal(word)))

// Limits shared by a job's args and env (jobs/batch-file.ts, POST /runs).
export const EnvName = Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]{0,199}$' })
export const EnvValues = Type.Record(EnvName, Type.String({ maxLength: 4096 }), {
  maxProperties: 50,
  additionalProperties: false,
})
export const JobArgs = Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 200 })
// The executor sets it to the run's id (executor/crates/executor/src/isolation.rs); nothing else may.
export const RUN_ID_VAR = 'DEVROUNDS_RUN_ID'
// Variables only the executor or the dispatch set: the run id, and the run's hub token (engines/hub, secret_env).
export const RESERVED_VARS = [RUN_ID_VAR, HUB_TOKEN_VAR]

// Windows compares variable names ignoring case, so every check on names does too (names are ASCII by EnvName).
export const sameEnvName = (a: string, b: string) => a.toUpperCase() === b.toUpperCase()

/**
 * The second of two names in `names` that differ only by case, or undefined. Both would reach the run as one
 * variable on Windows, with jsonb or map order picking the value (F-0089).
 */
export function caseDuplicateEnvName(names: readonly string[]): string | undefined {
  return names.find((name, i) => names.slice(0, i).some((earlier) => sameEnvName(earlier, name)))
}

// Same pattern as secrets.name and secrets.environment in migrations/0034_secrets.ts.
export const SecretName = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' })

// A vault secret the job type's runs get as the environment variable `as` (default: the name upper-cased, `-` as
// `_`). Delivered only with a grant to the job type (DR403 at dispatch); the value travels in the Offer, never here.
const JobTypeSecretSchema = Type.Object(
  { name: SecretName, as: Type.Optional(EnvName), environment: Type.Optional(SecretName) },
  { additionalProperties: false },
)
export type JobTypeSecret = { name: string; as: string; environment: string }

export const secretEnvName = (name: string) => name.toUpperCase().replaceAll('-', '_')

const Rule = Type.Object(
  {
    class: OneOf(...RULE_CLASSES),
    // Up to u32: Windows reports NTSTATUS codes such as 3221225477 as unsigned.
    exit_codes: Type.Optional(Type.Array(Type.Integer({ minimum: -2147483648, maximum: 4294967295 }), { minItems: 1 })),
    log_pattern: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
)

// The integration hub (engines/hub/contract.ts). A client job type names the tool families its runs may call, the
// highest risk (default read) and the publish-external tools a human allowed (job-types/service.ts refuses an agent
// token that adds one, DR453); `serve: true` instead makes its runs the machine's hub process (hub/server.ts). Either
// way each run gets its own hub token in DEVROUNDS_HUB_TOKEN, good only while that run is live.
const HubSchema = Type.Object(
  {
    serve: Type.Optional(Type.Boolean()),
    families: Type.Optional(
      Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }), { maxItems: 20, uniqueItems: true }),
    ),
    max_risk: Type.Optional(OneOf('read', 'write-internal')),
    allow_publish: Type.Optional(
      Type.Array(Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' }), { maxItems: 50, uniqueItems: true }),
    ),
  },
  { additionalProperties: false },
)
export type JobTypeHub = { serve: boolean; families: string[]; max_risk: MaxRisk; allow_publish: string[] }

// A terminal session job type (P4-T08, sessions/service.ts): its runs start the agent's CLI interactively in a pseudo
// console of cols x rows (protocol feature pty) instead of headless, so members can watch and type into it and the
// agent reports through its hooks. A session waiting for input longer than park_after_s is parked: its run stops and a
// later instruction resumes the agent's session in a new run. `children`: how many child sessions a session may keep
// open at once, and of which job types (none by default).
const TerminalSchema = Type.Object(
  {
    cols: Type.Optional(Type.Integer({ minimum: 20, maximum: 1000 })),
    rows: Type.Optional(Type.Integer({ minimum: 5, maximum: 500 })),
    park_after_s: Type.Optional(Type.Integer({ minimum: 60, maximum: 604800 })),
    children: Type.Optional(
      Type.Object(
        {
          max: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
          job_types: Type.Optional(Type.Array(Key, { maxItems: 20, uniqueItems: true })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)
export type JobTypeTerminal = {
  cols: number
  rows: number
  park_after_s: number
  children: { max: number; job_types: string[] }
}

// Run capture (P7 design §2.C 21, feature capture): the executor runs `before` in the run's cwd before the run and
// `after` once it ended; the stdout of the last `after` command is the run's patch, stored as a private, redacted
// `patch` artifact. An `after` argument `{before.N}` is the trimmed stdout of the N-th `before` command (the commit a
// diff starts from). Best effort: a failing command means no patch and never changes the run's outcome.
const CaptureCommand = Type.Object(
  { program: Type.String({ minLength: 1 }), args: Type.Optional(Type.Array(Type.String())) },
  { additionalProperties: false },
)
const CaptureSchema = Type.Object(
  {
    before: Type.Optional(Type.Array(CaptureCommand, { maxItems: 8 })),
    after: Type.Array(CaptureCommand, { minItems: 1, maxItems: 8 }),
  },
  { additionalProperties: false },
)
export type JobTypeCapture = {
  before: { program: string; args: string[] }[]
  after: { program: string; args: string[] }[]
}

// A service job type (P4 design §2.B 9, scheduler/services.ts): `run start --machine` turns it on for that machine,
// and the control plane then keeps one live run of it there, starting a new run whenever one ends, until a person
// stops a run of it. `always` restarts after any end, `on-failure` not after a clean exit. A run that ends within
// SERVICE_HEALTHY_S of its start counts toward a crash loop: the next start waits backoff_s × 2^(n − 1) s, and past
// max_restarts such starts in a row the service turns off and opens a finding instead of looping.
const ServiceSchema = Type.Object(
  {
    restart: Type.Optional(OneOf('always', 'on-failure')),
    backoff_s: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
    max_restarts: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
)
export type JobTypeService = { restart: 'always' | 'on-failure'; backoff_s: number; max_restarts: number }

const Environment = Type.Object(
  { provider: Type.String({ minLength: 1, maxLength: 100 }), mode: OneOf(...ENVIRONMENT_MODES) },
  { additionalProperties: false },
)

// Isolation (P6 design §2.E 19-22, feature isolation): `container` runs the command, or an agent session's shell and
// file tools, in a rootless Podman container the executor starts as the run's child, so the container's processes are
// the run's (peak, learned need, stop). Only machines whose Hello lists the mode take such a run (claim_run, wait
// reason `isolation`). `image` is pinned by digest (DR107); `from_devcontainer` takes it from the checkout's
// `.devcontainer/devcontainer.json` instead, checked the same way by the executor. Network `none` unless `egress`.
const IsolationSchema = Type.Object(
  {
    mode: OneOf('none', 'container'),
    // null in a JobTypeDef read back as a file, as for need_mb.
    image: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 500 }), Type.Null()])),
    network: Type.Optional(OneOf('none', 'egress')),
    memory_mb: Type.Optional(Type.Union([Type.Integer({ minimum: 64, maximum: 1048576 }), Type.Null()])),
    read_only: Type.Optional(Type.Boolean()),
    from_devcontainer: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)
export type JobTypeIsolation = {
  mode: 'container'
  image: string | null
  network: 'none' | 'egress'
  memory_mb: number | null
  read_only: boolean
  from_devcontainer: boolean
}

// `name@sha256:<64 hex>`: a tag can move between two runs of one job type, a digest cannot.
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/

/** Whether `image` names its bytes by digest, the only form a job type may give (DR107). */
export function isPinnedImage(image: string): boolean {
  return PINNED_IMAGE.test(image)
}

export const JobTypeFileSchema = Type.Object(
  {
    key: Key,
    // Optional only with `agent`: the runtime's provider names the program, and `command` then replaces it (a wrapper,
    // a fake runtime in tests) with its args before the provider's.
    command: Type.Optional(
      Type.Object(
        { program: Type.String({ minLength: 1 }), args: Type.Optional(Type.Array(Type.String())) },
        { additionalProperties: false },
      ),
    ),
    // An agent run (engines/agent-runtime): the provider builds the command from this at dispatch. Job args then
    // only fill the prompt ({{job.args.N}}); they are never appended to the command.
    agent: Type.Optional(Type.Union([AgentSchema, Type.Null()])),
    // Seconds without output growth and CPU after which the executor stops the run, class stalled (feature stall).
    stall_s: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 604800 }), Type.Null()])),
    // The run leaves its result in `out/result.json` of its run directory (`DEVROUNDS_RUN_DIR`), at most 64 KiB of
    // JSON; the executor returns it (feature run-result) and a run that exits 0 without a valid one fails.
    expect_result: Type.Optional(Type.Boolean()),
    capture: Type.Optional(Type.Union([CaptureSchema, Type.Null()])),
    isolation: Type.Optional(Type.Union([IsolationSchema, Type.Null()])),
    // Names of the machine's environment variables the run may see; values never leave the machine.
    env: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    // A job may append arguments to command.args (its `args`).
    args_from_job: Type.Optional(Type.Boolean()),
    // Names a job may give values (its `env`), and values every run gets. Both are stored and sent to the machine, so
    // they carry names and flags, never secrets; a secret comes from the vault (`secrets`).
    job_env: Type.Optional(Type.Array(EnvName, { maxItems: 50 })),
    env_set: Type.Optional(EnvValues),
    secrets: Type.Optional(Type.Array(JobTypeSecretSchema, { maxItems: 20 })),
    hub: Type.Optional(Type.Union([HubSchema, Type.Null()])),
    terminal: Type.Optional(Type.Union([TerminalSchema, Type.Null()])),
    service: Type.Optional(Type.Union([ServiceSchema, Type.Null()])),
    // MiB the job type is assumed to need until its key has 3 samples; the learned need takes over after that.
    // null is a def without one (a JobTypeDef is accepted back as a file).
    need_mb: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 1048576 }), Type.Null()])),
    timeout_s: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
    // The cwd's environment the runs use (environments/): mode `with` runs the command inside it, `status` only reads
    // it into the run. null is a def without one.
    environment: Type.Optional(Type.Union([Environment, Type.Null()])),
    orphan_policy: Type.Optional(OneOf('kill', 'let_finish')),
    classify: Type.Optional(Type.Array(Rule)),
    retry: Type.Optional(
      Type.Object(
        {
          max_attempts: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
          backoff_s: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647 })),
          on: Type.Optional(Type.Array(OneOf(...FAILURE_CLASSES))),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

export type JobTypeFile = Static<typeof JobTypeFileSchema>

/** A job type with every default filled in. */
export type JobTypeDef = {
  key: string
  command: { program: string; args: string[] }
  env: string[]
  timeout_s: number
  orphan_policy: 'kill' | 'let_finish'
  classify: Static<typeof Rule>[]
  retry: { max_attempts: number; backoff_s: number; on: FailureClass[] }
  args_from_job: boolean
  job_env: string[]
  env_set: Record<string, string>
  secrets: JobTypeSecret[]
  need_mb: number | null
  environment: JobTypeEnvironment | null
  agent: AgentDef | null
  stall_s: number | null
  expect_result: boolean
  capture: JobTypeCapture | null
  // null: mode none, the run is a native process of the machine.
  isolation: JobTypeIsolation | null
  hub: JobTypeHub | null
  terminal: JobTypeTerminal | null
  service: JobTypeService | null
}

// What a schema cannot say about a hub block: client or server, families that exist, and allow_publish naming
// publish-external tools of its own families.
function findHubIssue(hub: Static<typeof HubSchema>): Issue | null {
  if (hub.serve === true) {
    // Empty lists and `read` are what withDefaults stores, so a stored definition checks again as it was written.
    const extra = [
      (hub.families ?? []).length > 0 && 'families',
      (hub.max_risk ?? 'read') !== 'read' && 'max_risk',
      (hub.allow_publish ?? []).length > 0 && 'allow_publish',
    ].find((field) => field !== false)
    return extra === undefined ? null : { path: `/hub/${extra}`, reason: 'a serving hub calls no tools of its own' }
  }
  const families = hub.families ?? []
  if (families.length === 0) return { path: '/hub/families', reason: 'name the tool families its runs may call' }
  const known = hubFamilies()
  const unknown = families.findIndex((family) => !known.includes(family))
  if (unknown !== -1) return { path: `/hub/families/${unknown}`, reason: `unknown family; one of: ${known.join(', ')}` }
  for (const [i, name] of (hub.allow_publish ?? []).entries()) {
    const family = families.find((listed) => name.startsWith(`${listed}_`))
    if (family === undefined) return { path: `/hub/allow_publish/${i}`, reason: 'not a tool of a listed family' }
    // A machine family has no provider in this build yet, so its tool names cannot be checked here.
    if ((MACHINE_FAMILIES as readonly string[]).includes(family)) continue
    const found = findHubTool(name)
    if (found?.tool.risk !== 'publish-external') {
      return { path: `/hub/allow_publish/${i}`, reason: found ? 'not a publish-external tool' : 'unknown tool' }
    }
  }
  return null
}

// Schema first, then what a schema cannot say: a rule needs a condition (or it would swallow every failure), a
// pattern must compile, cancelled (a person stopped the run) is never retried, and the run id is the executor's.
export function findJobTypeIssue(value: unknown): Issue | null {
  // Checked alone first: the union with null would only say `Expected union value` at /environment.
  const environment = (value as { environment?: unknown } | null)?.environment
  if (typeof environment === 'object' && environment !== null) {
    const wrong = Value.Errors(Environment, environment).First()
    if (wrong) return { path: `/environment${wrong.path}`, reason: wrong.message }
  }
  const hub = (value as { hub?: unknown } | null)?.hub
  if (typeof hub === 'object' && hub !== null) {
    const wrong = Value.Errors(HubSchema, hub).First()
    if (wrong) return { path: `/hub${wrong.path}`, reason: wrong.message }
  }
  const terminal = (value as { terminal?: unknown } | null)?.terminal
  if (typeof terminal === 'object' && terminal !== null) {
    const wrong = Value.Errors(TerminalSchema, terminal).First()
    if (wrong) return { path: `/terminal${wrong.path}`, reason: wrong.message }
  }
  const service = (value as { service?: unknown } | null)?.service
  if (typeof service === 'object' && service !== null) {
    const wrong = Value.Errors(ServiceSchema, service).First()
    if (wrong) return { path: `/service${wrong.path}`, reason: wrong.message }
  }
  const isolation = (value as { isolation?: unknown } | null)?.isolation
  if (typeof isolation === 'object' && isolation !== null) {
    const wrong = Value.Errors(IsolationSchema, isolation).First()
    if (wrong) return { path: `/isolation${wrong.path}`, reason: wrong.message }
  }
  const first = Value.Errors(JobTypeFileSchema, value).First()
  if (first) return { path: first.path || '/', reason: first.message }
  const file = value as JobTypeFile
  if (file.command === undefined && file.agent === undefined) {
    return { path: '/command', reason: 'give a command, or an agent block' }
  }
  if (file.agent) {
    const issue = findAgentIssue(file.agent)
    if (issue) return issue
    // The executor runs a session as itself, in the job's directory: there is no command to give or to wrap.
    if (findAgentRuntime(file.agent.runtime)?.mode === 'session') {
      if (file.command !== undefined) return { path: '/command', reason: 'a session runtime runs in the executor' }
      if (file.environment != null) {
        return { path: '/environment', reason: 'a session runtime cannot run inside an environment yet' }
      }
    }
  }
  for (const [i, rule] of ((value as JobTypeFile).classify ?? []).entries()) {
    if (rule.exit_codes === undefined && rule.log_pattern === undefined) {
      return { path: `/classify/${i}`, reason: 'give exit_codes, log_pattern or both' }
    }
    if (rule.log_pattern !== undefined) {
      try {
        new RegExp(rule.log_pattern)
      } catch (err) {
        return { path: `/classify/${i}/log_pattern`, reason: (err as Error).message }
      }
    }
  }
  const isReserved = (name: string) => RESERVED_VARS.some((reserved) => sameEnvName(name, reserved))
  const named = Object.keys(file.env_set ?? {}).find(isReserved)
  if (named !== undefined) return { path: `/env_set/${named}`, reason: 'set by the executor' }
  const twice = caseDuplicateEnvName(Object.keys(file.env_set ?? {}))
  if (twice !== undefined) return { path: `/env_set/${twice}`, reason: 'set twice, names differing only by case' }
  const listed = (file.job_env ?? []).findIndex(isReserved)
  if (listed !== -1) return { path: `/job_env/${listed}`, reason: 'set by the executor' }
  if (file.hub) {
    const issue = findHubIssue(file.hub)
    if (issue) return issue
  }
  if (file.terminal) {
    // The terminal runs the agent's CLI: a plain command or a session runtime has no interactive mode to start.
    const runtime = file.agent ? findAgentRuntime(file.agent.runtime) : undefined
    if (runtime?.mode !== 'cli' || !runtime.manifest.capabilities.includes('terminal')) {
      return { path: '/terminal', reason: 'needs an agent block whose runtime has a terminal mode (claude-code)' }
    }
    if (file.environment != null) {
      return { path: '/environment', reason: 'a terminal session cannot run inside an environment yet' }
    }
  }
  if (file.service) {
    // An orphan left to finish keeps running unsupervised (its hub token dead, its port held) while the restart
    // starts another: two live runs of one service on the machine.
    if (file.orphan_policy === 'let_finish') {
      return { path: '/orphan_policy', reason: 'a service restarts its runs, so an orphan is killed' }
    }
    // A session parks and resumes by itself (sessions/), which a restart would fight.
    if (file.terminal) return { path: '/service', reason: 'a terminal session cannot be a service' }
  }
  if (file.isolation?.mode === 'container') {
    const { image, from_devcontainer } = file.isolation
    if ((image == null) === (from_devcontainer !== true)) {
      return { path: '/isolation', reason: 'give an image or from_devcontainer: true, not both' }
    }
    // The container replaces what these wrap: an environment's shell, the PTY host, a vendor CLI running its own tools.
    if (file.environment != null) return { path: '/environment', reason: 'a container run has no environment' }
    if (file.terminal) return { path: '/terminal', reason: 'a terminal session cannot run in a container yet' }
    if (file.agent && findAgentRuntime(file.agent.runtime)?.mode !== 'session') {
      return { path: '/isolation', reason: 'only a session runtime routes its tool calls into the container' }
    }
  }
  const provider = file.environment?.provider
  if (provider !== undefined && !Object.hasOwn(ENVIRONMENT_PROVIDERS, provider)) {
    const known = Object.keys(ENVIRONMENT_PROVIDERS).join(', ')
    return { path: '/environment/provider', reason: `unknown provider; one of: ${known}` }
  }
  // A secret's variable is the vault's alone: another value of the same name would read as one variable.
  const taken = [...RESERVED_VARS, ...Object.keys(file.env_set ?? {}), ...(file.job_env ?? [])]
  for (const [i, secret] of (file.secrets ?? []).entries()) {
    const as = secret.as ?? secretEnvName(secret.name)
    if (taken.some((name) => sameEnvName(name, as))) {
      return { path: `/secrets/${i}`, reason: `${as} is also set by env_set, job_env, another secret or the executor` }
    }
    taken.push(as)
  }
  const on = file.retry?.on ?? []
  const cancelled = on.indexOf('cancelled')
  if (cancelled !== -1) return { path: `/retry/on/${cancelled}`, reason: 'cancelled is never retried' }
  return null
}

/** The default timeout of a terminal session job type: 7 days. */
const TERMINAL_TIMEOUT_S = 604800

// A def without a command is an agent job type (findJobTypeIssue): its program is the runtime's. Agent runs default to
// let_finish: a session outliving a restart of the executor goes on (spec §11.5).
export function withDefaults(file: JobTypeFile): JobTypeDef {
  const agent = file.agent ? agentWithDefaults(file.agent) : null
  const provider = agent ? findAgentRuntime(agent.runtime) : undefined
  const runtimeProgram = provider?.mode === 'session' ? SESSION_PROGRAM : provider?.program
  const program = file.command?.program ?? runtimeProgram ?? ''
  return {
    key: file.key,
    command: { program, args: file.command?.args ?? [] },
    env: file.env ?? [],
    // A terminal session has no turn to time out: it lives until closed, parked or its agent exits, so its default is a
    // week instead of an hour (its hub token lives as long). A job type may still set its own.
    timeout_s: file.timeout_s ?? (file.terminal ? TERMINAL_TIMEOUT_S : 3600),
    orphan_policy: file.orphan_policy ?? (agent && !file.service ? 'let_finish' : 'kill'),
    classify: file.classify ?? [],
    retry: {
      max_attempts: file.retry?.max_attempts ?? 1,
      backoff_s: file.retry?.backoff_s ?? 30,
      on: file.retry?.on ?? ['infra'],
    },
    args_from_job: file.args_from_job ?? false,
    job_env: file.job_env ?? [],
    env_set: file.env_set ?? {},
    secrets: (file.secrets ?? []).map((secret) => ({
      name: secret.name,
      as: secret.as ?? secretEnvName(secret.name),
      environment: secret.environment ?? 'default',
    })),
    need_mb: file.need_mb ?? null,
    environment: file.environment ?? null,
    agent,
    stall_s: file.stall_s ?? null,
    expect_result: file.expect_result ?? false,
    capture: file.capture
      ? {
          before: (file.capture.before ?? []).map((c) => ({ program: c.program, args: c.args ?? [] })),
          after: file.capture.after.map((c) => ({ program: c.program, args: c.args ?? [] })),
        }
      : null,
    isolation:
      file.isolation?.mode === 'container'
        ? {
            mode: 'container',
            image: file.isolation.image ?? null,
            network: file.isolation.network ?? 'none',
            memory_mb: file.isolation.memory_mb ?? null,
            read_only: file.isolation.read_only === true,
            from_devcontainer: file.isolation.from_devcontainer === true,
          }
        : null,
    hub: file.hub
      ? {
          serve: file.hub.serve === true,
          families: file.hub.families ?? [],
          max_risk: file.hub.max_risk ?? 'read',
          allow_publish: file.hub.allow_publish ?? [],
        }
      : null,
    terminal: file.terminal
      ? {
          cols: file.terminal.cols ?? 120,
          rows: file.terminal.rows ?? 32,
          park_after_s: file.terminal.park_after_s ?? 7200,
          children: { max: file.terminal.children?.max ?? 0, job_types: file.terminal.children?.job_types ?? [] },
        }
      : null,
    service: file.service
      ? {
          restart: file.service.restart ?? 'always',
          backoff_s: file.service.backoff_s ?? 5,
          max_restarts: file.service.max_restarts ?? 5,
        }
      : null,
  }
}

/** Parses a job type file; the first problem is DR101 with its path (e.g. `/classify/0/class`). */
export function parseJobTypeFile(text: string): JobTypeDef {
  return withDefaults(readJobTypeFile(text))
}

/**
 * The file as written, checked but without defaults: what putJobType takes. Its defaults fill a session runtime's
 * program into `command`, which the file check then refuses (a session job type gives no command).
 */
export function readJobTypeFile(text: string): JobTypeFile {
  return parseYamlFile<JobTypeFile>(text, findJobTypeIssue)
}
