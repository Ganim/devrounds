import { type Static, type TSchema, Type } from '@sinclair/typebox'
import type { AgentSessionSpec } from '../../executor/protocol.ts'
import type { Issue } from '../../yaml-file.ts'
import type { ProviderManifest } from '../manifest.ts'

// The agent-runtime engine (P4 design §2.C): a job type with an `agent` block runs a headless agent session as one
// process. The engine owns the job type block, the prompt template, the session id, results, usage, budgets and the
// failure classes. A provider has one of two modes: `cli`, a vendor CLI that runs the loop and its tools itself, where
// the provider turns a launch into argv and env and its output lines into AgentEvents; or `session`, where the
// executor drives the loop turn by turn with DevRounds' tools and writes AgentEvents itself, and the provider only
// names the model. Nothing here names a runtime: a second one is a second provider.

export const AGENT_RUNTIME_ENGINE = 'agent-runtime'
export const AGENT_RUNTIME_CONTRACT = 1

const Label = Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' })
const OneOf = <T extends string[]>(...words: [...T]) => Type.Union(words.map((word) => Type.Literal(word)))

// The tools the executor implements for a session (executor/crates/agent-session/src/tools.rs catalog).
export const SESSION_TOOLS = ['shell', 'read_file', 'write_file', 'list_files'] as const
export const DEFAULT_MAX_TURNS = 50
export const DEFAULT_TOOL_TIMEOUT_S = 300
// A rendered prompt travels in the command line, which Windows caps at 32767 characters with everything else.
export const PROMPT_MAX = 16384

/** The job type file's `agent` block. */
export const AgentSchema = Type.Object(
  {
    // A registered agent-runtime provider (engines/registry.ts).
    runtime: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
    // {{job.args.N}} and {{input.<key>}} are the only placeholders (engine.ts renderPrompt).
    prompt: Type.String({ minLength: 1, maxLength: PROMPT_MAX }),
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    // Checked by the provider: each runtime has its own set.
    permission_mode: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    // The per-run cap the runtime enforces; a budget's usd_per_run lowers it (budgets.ts).
    max_budget_usd: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100000 })),
    system_prompt_append: Type.Optional(Type.String({ minLength: 1, maxLength: PROMPT_MAX })),
    result: Type.Object(
      {
        // reported: the agent calls `devrounds run result`; text: the runtime's final answer; json: that answer as
        // JSON, with `schema` handed to the runtime when it can enforce one.
        kind: Type.Union([Type.Literal('reported'), Type.Literal('text'), Type.Literal('json')]),
        schema: Type.Optional(Type.Object({}, { additionalProperties: true })),
        // Labels a reported result ends the run finished with; any other label fails it, `park` ones as parked.
        done: Type.Optional(Type.Array(Label, { maxItems: 20, uniqueItems: true })),
        park: Type.Optional(Type.Array(Label, { maxItems: 20, uniqueItems: true })),
      },
      { additionalProperties: false },
    ),
    // A retry of a run that left a session resumes it, at most `max` times per job (0: never).
    resume: Type.Optional(
      Type.Object({ max: Type.Integer({ minimum: 0, maximum: 5 }) }, { additionalProperties: false }),
    ),
    // A session runtime only (findAgentIssue): the DevRounds tools the session may call, its turn cap and the time one
    // tool call may take. A CLI runtime brings its own tools and limits.
    tools: Type.Optional(Type.Array(OneOf(...SESSION_TOOLS), { uniqueItems: true })),
    max_turns: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    tool_timeout_s: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
    // A runtime with capability `model-batch` only: the runs go to the provider's asynchronous batch API, many runs
    // in one request, from the control plane (batches.ts), never to an executor. One model reply per run, so no
    // tools, and the answer is the result (text or json). Cheaper and slower: an answer can take up to a day.
    model_batch: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export type AgentFile = Static<typeof AgentSchema>

/** A job's `input`: the values a prompt reads as {{input.<key>}}. */
export const JobInput = Type.Record(
  Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_-]{0,63}$' }),
  Type.String({ maxLength: PROMPT_MAX }),
  { maxProperties: 50, additionalProperties: false },
)

/** The `agent` block with its defaults, as stored in job_types.agent. */
export type AgentDef = Omit<AgentFile, 'resume' | 'result'> & {
  result: { kind: 'reported' | 'text' | 'json'; schema?: Record<string, unknown>; done: string[]; park: string[] }
  resume: { max: number }
}

export const DEFAULT_RESUME_MAX = 2

/** What a provider gets to build one run's command. */
export type AgentLaunch = {
  prompt: string
  // The run's working directory as the job gives it (absolute).
  cwd: string
  // A fresh session gets this id; a resume continues the session with it.
  session: { id: string; resume: boolean }
  model?: string
  permissionMode?: string
  maxBudgetUsd?: number
  systemPromptAppend?: string
  resultSchema?: Record<string, unknown>
  // The machine's hub (engines/hub) when the job type has a client hub block: its MCP URL and the variable that holds
  // the run's token. The runtime reads the token from its environment; it is never written into argv or a file.
  hub?: { url: string; tokenVar: string }
  // A terminal session (the job type's `terminal` block, sessions/service.ts): the runtime starts interactively in the
  // run's pseudo console, `prompt` as its first message (none on a resume without a waiting instruction), and runs
  // `${hook} <event>` on its lifecycle events so the session reports its state. Nobody answers what the runtime asks
  // before its first hook (the session then shows `stalled`), so the provider has it start unattended, with the args or
  // a `jsonSet`. Only a runtime with the `terminal` capability gets it.
  terminal?: { hook: string }
}

/**
 * A value the executor merges into a JSON file of the machine before the run starts (protocol feature json-set):
 * `value` at `path` (object keys from the root) in `file` of the directory named by the first of `dir_env` the run's
 * environment sets. For state a runtime keeps outside its arguments, such as which directories it trusts; the
 * executor merges it into what the file holds then, so the runtime's other keys stay.
 */
export type JsonSet = { dir_env: string[]; file: string; path: string[]; value: unknown }

/**
 * Arguments after the job type's own command args, values the run gets over the job type's env_set, and JSON values
 * the machine needs before the runtime starts (none when absent).
 */
export type AgentCommand = { args: string[]; env: Record<string, string>; jsonSet?: JsonSet[] }

const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const TokensSchema = Type.Object({ tokensIn: Count, tokensOut: Count, cacheRead: Count, cacheWrite: Count })
export type Tokens = Static<typeof TokensSchema>
const Id = Type.String({ minLength: 1, maxLength: 200 })
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()])

/**
 * What a provider reads from one output line, and what a session-mode run writes as one (parseSessionLine). Never a
 * tool's input or output, never message text: an event says that something happened, which tool, how it went and
 * what it cost. `call` and `message` are the runtime's opaque ids, used only to pair a tool result with its call and
 * to count a message's usage once.
 */
export const AgentEventSchema = Type.Union([
  Type.Object({ kind: Type.Literal('message'), role: OneOf('assistant', 'user', 'system'), chars: Count }),
  Type.Object({ kind: Type.Literal('tool_call'), call: Id, name: Id }),
  Type.Object({ kind: Type.Literal('tool_result'), call: Id, status: OneOf('ok', 'error') }),
  Type.Object({ kind: Type.Literal('permission_request'), tool: Id, decision: OneOf('denied', 'asked') }),
  Type.Object({ kind: Type.Literal('usage'), message: Nullable(Id), ...TokensSchema.properties }),
  Type.Object({
    kind: Type.Literal('result'),
    // limit: the runtime stopped at its own budget or turn limit.
    outcome: OneOf('success', 'error', 'limit'),
    sessionId: Nullable(Id),
    costUsd: Nullable(Type.Number({ minimum: 0 })),
    usage: Nullable(TokensSchema),
    // The final answer, for result kinds text and json; cut by the engine.
    text: Nullable(Type.String()),
    // A runtime that enforced the json schema itself hands the value here.
    structured: Type.Unknown(),
  }),
])
export type AgentEvent = Static<typeof AgentEventSchema>

type ProviderBase = {
  manifest: ProviderManifest
  // What only the runtime knows is wrong with a job type's agent block (a permission mode it lacks), at `/agent/...`.
  checkAgent(agent: AgentDef): Issue | null
}

/**
 * What the composer of a terminal session offers (P5-T16, sessions/service.ts sessionJobTypes): the runtime's own
 * slash commands and the models its model command takes. Only what the runtime itself brings: the commands a checkout
 * or the machine's user adds live on the machine, which the control plane does not read.
 */
export type TerminalCatalog = {
  commands: { name: string; description: string }[]
  models: { id: string; name: string }[]
  // The command that switches the model of a running session, followed by the model id (`model`).
  modelCommand: string | null
  // The permission mode in which the runtime asks for nothing (a project's skip-permissions box, sessions/defaults.ts);
  // null: the runtime has none, and the box is refused.
  skipPermissionsMode: string | null
}

/** A vendor CLI that runs the whole loop and its tools itself; the provider reads its output lines. */
export type CliRuntimeProvider = ProviderBase & {
  mode: 'cli'
  // With capability `terminal`: what a member can send its sessions besides plain text.
  terminalCatalog?: TerminalCatalog
  // The program a job type without its own `command` runs.
  program: string
  command(launch: AgentLaunch): AgentCommand
  // Every event one output line holds, in order; a line that is not the runtime's (a stray print) holds none.
  parseLine(text: string): AgentEvent[]
}

/**
 * A runtime the executor drives turn by turn (`agent_session` in the Offer, protocol feature `agent-session`): the
 * loop, the model calls and the transcript stay in the executor's session process, tools run through its tool
 * executor, and the run's output is AgentEvent lines the engine reads itself. The provider's id is the executor's
 * model client id.
 */
export type SessionRuntimeProvider = ProviderBase & {
  mode: 'session'
  // One of the manifest's `secrets[].as` (checked at registry load): the run variable the vault delivers the model
  // credential in (P4-T01 secret_env). The executor's session reads it and keeps it from every tool process.
  credentialEnv?: string
  // The model the client calls for this launch, when the job type names none or the provider maps its name.
  model(launch: AgentLaunch): string | undefined
  // With capability `model-batch`: the client of the provider's batch API, holding the model credential. `baseUrl`
  // replaces the provider's endpoint (tests).
  batches?(o: { credential: string; baseUrl?: string }): ModelBatchClient
}

/** One request of a model batch: the run it answers and what a session of it would get. */
export type BatchRequest = { runId: string; spec: AgentSessionSpec }

/** How the model's one reply ended: its answer, its own cap (max tokens, context), a refusal or anything else. */
export type BatchStop = 'end' | 'limit' | 'refused' | 'other'

/** What a model batch gave one of its runs. `runId` is the request's; the batch's own order means nothing. */
export type BatchAnswer = { runId: string } & (
  | {
      kind: 'answer'
      stop: BatchStop
      // The reply's text blocks, joined.
      text: string
      // The refusal category, or the provider's stop word for `other`.
      detail: string | null
      tokens: Tokens
      // Null for a model the provider has no price for.
      costUsd: number | null
    }
  // The provider could not answer it; `retryable` for an overload or a server error, not for a refused request.
  | { kind: 'error'; retryable: boolean; reason: string; requestId: string | null }
  // Never sent to the model: the batch expired or was canceled first. Nothing is billed.
  | { kind: 'expired' }
  | { kind: 'canceled' }
)

/**
 * A provider's batch API. Calls that fail throw DR556 with `status` (the HTTP status, null without a response) in
 * its data; the provider already retried what it retries.
 */
export type ModelBatchClient = {
  // Why the request cannot go in a batch (a per-run cap the provider cannot bound for its model), or null.
  refusal(request: BatchRequest): string | null
  submit(requests: BatchRequest[]): Promise<{ id: string; expiresAt: Date | null }>
  // Whether every request of the batch has its answer.
  ended(id: string): Promise<boolean>
  answers(id: string): AsyncIterable<BatchAnswer>
}

export type AgentRuntimeProvider = CliRuntimeProvider | SessionRuntimeProvider

/** What a session-mode run shows as its program: the executor runs the session as itself. */
export const SESSION_PROGRAM = 'devrounds-executor'
