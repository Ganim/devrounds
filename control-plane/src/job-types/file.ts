import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { FailureClass } from '../db/schema.ts'
import { agentWithDefaults, findAgentIssue } from '../engines/agent-runtime/agent-def.ts'
import { type AgentDef, AgentSchema, SESSION_PROGRAM } from '../engines/agent-runtime/contract.ts'
import { findAgentRuntime } from '../engines/registry.ts'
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

// Windows compares variable names ignoring case, so every check on names does too (names are ASCII by EnvName).
export const sameEnvName = (a: string, b: string) => a.toUpperCase() === b.toUpperCase()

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

const Environment = Type.Object(
  { provider: Type.String({ minLength: 1, maxLength: 100 }), mode: OneOf(...ENVIRONMENT_MODES) },
  { additionalProperties: false },
)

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
    // Names of the machine's environment variables the run may see; values never leave the machine.
    env: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    // A job may append arguments to command.args (its `args`).
    args_from_job: Type.Optional(Type.Boolean()),
    // Names a job may give values (its `env`), and values every run gets. Both are stored and sent to the machine, so
    // they carry names and flags, never secrets; a secret comes from the vault (`secrets`).
    job_env: Type.Optional(Type.Array(EnvName, { maxItems: 50 })),
    env_set: Type.Optional(EnvValues),
    secrets: Type.Optional(Type.Array(JobTypeSecretSchema, { maxItems: 20 })),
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
  const isRunId = (name: string) => sameEnvName(name, RUN_ID_VAR)
  const named = Object.keys(file.env_set ?? {}).find(isRunId)
  if (named !== undefined) return { path: `/env_set/${named}`, reason: 'set by the executor' }
  const listed = (file.job_env ?? []).findIndex(isRunId)
  if (listed !== -1) return { path: `/job_env/${listed}`, reason: 'set by the executor' }
  const provider = file.environment?.provider
  if (provider !== undefined && !Object.hasOwn(ENVIRONMENT_PROVIDERS, provider)) {
    const known = Object.keys(ENVIRONMENT_PROVIDERS).join(', ')
    return { path: '/environment/provider', reason: `unknown provider; one of: ${known}` }
  }
  // A secret's variable is the vault's alone: another value of the same name would read as one variable.
  const taken = [RUN_ID_VAR, ...Object.keys(file.env_set ?? {}), ...(file.job_env ?? [])]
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
    timeout_s: file.timeout_s ?? 3600,
    orphan_policy: file.orphan_policy ?? (agent ? 'let_finish' : 'kill'),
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
  }
}

/** Parses a job type file; the first problem is DR101 with its path (e.g. `/classify/0/class`). */
export function parseJobTypeFile(text: string): JobTypeDef {
  return withDefaults(parseYamlFile<JobTypeFile>(text, findJobTypeIssue))
}
