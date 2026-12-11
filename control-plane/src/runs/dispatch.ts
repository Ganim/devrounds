import { EventEmitter } from 'node:events'
import { sql } from 'kysely'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { type AgentDispatch, agentCommand } from '../engines/agent-runtime/engine.ts'
import { RUN_AGENT } from '../engines/agent-runtime/run-agent.ts'
import { HUB_TOKEN_VAR } from '../engines/hub/contract.ts'
import { LIVE_RUN_STATES, mintHubToken } from '../engines/hub/tokens.ts'
import type { ProviderManifest } from '../engines/manifest.ts'
import { findAgentRuntime } from '../engines/registry.ts'
import { environmentOffer, type JobTypeEnvironment } from '../environments/index.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { AgentSessionSpec, ControlPlaneMessage } from '../executor/protocol.ts'
import { type CodeJob, codeSecretWants } from '../flows/code-node.ts'
import {
  type JobTypeCapture,
  type JobTypeHub,
  type JobTypeIsolation,
  type JobTypeSecret,
  type JobTypeTerminal,
  RESERVED_VARS,
  sameEnvName,
  secretEnvName,
} from '../job-types/file.ts'
import { loadJobFiles, type RunFileInput } from '../jobs/files.ts'
import { settledRuns, settleJob } from '../jobs/outcome.ts'
import { run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { LoginConflictError, type RunSecretWant, resolveRunSecrets, type SecretEnv } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { parseTraceParent, type Telemetry } from '../telemetry/otel.ts'
import { type WorkspaceSpec, workspaceOffer } from '../workspaces/checkout.ts'
import { learnedNeed } from './learned-need.ts'
import { failRevokedRuns, runTraceParent } from './record.ts'
import { nextRunState, TERMINAL } from './states.ts'
import { loadRunView, type RunView, requireRunId, runView } from './view.ts'

/** Emits `'changed'` with the run id after the gateway applied an event of that run. */
export const runEvents = new EventEmitter()
// One listener per `GET /runs/:id?wait` in flight; Node's default of 10 would warn under normal load.
runEvents.setMaxListeners(0)

type Offer = Extract<ControlPlaneMessage, { type: 'Offer' }>

// What an Offer of a run carries, from its run, job and job type.
function offerRows(trx: Trx) {
  return trx
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.id', 'runs.job_id')
    .innerJoin('job_types', 'job_types.id', 'runs.job_type_id')
    .select([
      'runs.id',
      'runs.project_id',
      'runs.memory_need',
      'runs.trace_id',
      'runs.trace_span_id',
      'runs.agent_session_id',
      'runs.resumed_from_run_id',
      'runs.machine_id',
      'jobs.id as job_id',
      'jobs.cwd',
      'jobs.args as job_args',
      'jobs.env as job_env',
      'jobs.input',
      'jobs.permission_mode',
      'jobs.task_id',
      'jobs.created_by',
      'jobs.code_node',
      'jobs.experiment',
      'jobs.workspace',
      'job_types.id as job_type_id',
      'job_types.key',
      'job_types.program',
      'job_types.args',
      'job_types.env_allow',
      'job_types.timeout_s',
      'job_types.env_set',
      'job_types.environment',
      RUN_AGENT.as('agent'),
      'job_types.stall_s',
      'job_types.expect_result',
      'job_types.capture',
      'job_types.isolation',
      'job_types.secrets',
      'job_types.hub',
      'job_types.terminal',
    ])
}

type OfferRow = Awaited<ReturnType<ReturnType<typeof offerRows>['executeTakeFirstOrThrow']>>

// The job type's values, then the job's over them. A job name replaces a job type name spelled in another case, as
// Windows would see them as one variable and the executor keeps only one (isolation.rs).
function envSet(jobType: Record<string, string>, job: Record<string, string>): Record<string, string> {
  const merged = { ...jobType }
  for (const [name, value] of Object.entries(job)) {
    for (const key of Object.keys(merged)) if (sameEnvName(key, name)) delete merged[key]
    merged[name] = value
  }
  return merged
}

/** The variables the Offer sets: the job type's, the job's over them, then an agent runtime's over both. */
function explicitEnv(row: OfferRow, agent: AgentDispatch | null): Record<string, string> {
  const env = envSet(row.env_set as Record<string, string>, row.job_env as Record<string, string>)
  return agent ? envSet(env, agent.env) : env
}

// A run through the agent gateway outlives the gateway's slow answers: without a long timeout and many retries a 524
// from it ends the job. The same values as the Claude Code settings of the machine that used the gateway first. The
// job type's own env, set after these, wins.
export function gatewayEnv(secretEnv: readonly SecretEnv[]): Record<string, string> {
  return secretEnv.some((secret) => sameEnvName(secret.name, 'ANTHROPIC_BASE_URL'))
    ? { API_TIMEOUT_MS: '600000', CLAUDE_CODE_MAX_RETRIES: '20' }
    : {}
}

// An agent run's args are the job type's then the provider's: the job's args feed the prompt (agentCommand), not argv.
// `agent` is agentCommand's for this row, computed once, since the secrets checked its variables first.
function offerOf(
  row: OfferRow,
  memoryNeed: bigint,
  traceParent: string | null,
  agent: AgentDispatch | null,
  secretEnv: SecretEnv[],
  files: RunFileInput[],
  workspace: WorkspaceSpec | null = null,
): Offer {
  const terminal = row.terminal as JobTypeTerminal | null
  const code = row.code_node as CodeJob | null
  // Wrapped after the job's (or the provider's) args are appended, so they reach the run's own command.
  const { command, probe } = environmentOffer(row.environment as JobTypeEnvironment | null, {
    program: row.program,
    args: [...(row.args as string[]), ...(agent ? agent.args : (row.job_args as string[]))],
  })
  return {
    type: 'Offer',
    run: row.id,
    job: {
      job_type: row.key,
      program: command.program,
      args: command.args,
      cwd: row.cwd,
      env_allow: row.env_allow,
      timeout_s: code?.timeout_s ?? row.timeout_s,
      env_set: { ...gatewayEnv(secretEnv), ...explicitEnv(row, agent) },
      ...(probe ? { environment_probe: probe } : {}),
      // A terminal session waits for input as long as it likes; parking (sessions/park.ts) ends an idle one instead.
      ...(row.stall_s === null || terminal ? {} : { stall_s: row.stall_s }),
      ...(terminal ? { pty: { cols: terminal.cols, rows: terminal.rows } } : {}),
      ...(agent?.session ? { agent_session: agent.session } : {}),
      ...(agent?.jsonSet?.length ? { json_set: agent.jsonSet } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(row.expect_result ? { expect_result: true } : {}),
      ...(row.capture ? { capture: row.capture as JobTypeCapture } : {}),
      ...(row.isolation ? { isolation: isolationSpec(row.isolation as JobTypeIsolation, code) } : {}),
      ...(workspace ? { workspace } : {}),
    },
    // A need is a byte count well under 2^53, so the wire carries it as a JSON number.
    memory_need: Number(memoryNeed),
    trace_parent: traceParent,
    // Only when there is one: an executor without the feature never gets a run that has secrets (secretEnvOf).
    ...(secretEnv.length > 0 ? { secret_env: secretEnv } : {}),
  }
}

/**
 * What a dispatch needs beyond the run: the vault, the features the machine's session negotiated, and whether that
 * session's link is encrypted (executor/gateway.ts `secure`; secrets go only over one, DR373).
 */
export type DispatchContext = { vault: Vault; features: readonly string[]; secure: boolean }

// Why the run cannot be offered, as the failure it ends with; never a value.
export type Refusal = { failureClass: 'environment' | 'infra'; summary: string }

const NO_SECRET_ENV = 'its executor does not speak secret-env; update the executor on this machine'

/**
 * The secrets a run asks for: its job type's, then (for an agent run) those its runtime's manifest names, each with
 * the provider, so its grant is the provider's. Precedence: the executor sets secret variables last, over the machine
 * allowlist only (P4 design §2.A 6). A secret never replaces a variable the Offer sets itself (`explicit`: job type,
 * job, agent runtime, the executor's DEVROUNDS_RUN_ID, the run's hub token), and two secrets never share one: either is a refusal, so a
 * run never gets a value in place of the one its configuration names. putJobType already refuses the job type's own
 * clashes; the runtime's variables are only known here.
 */
export function runSecretWants(
  jobType: readonly RunSecretWant[],
  provider: { id: string; secrets: ProviderManifest['secrets'] } | null,
  explicit: readonly string[],
): RunSecretWant[] | Refusal {
  const wants: RunSecretWant[] = [
    ...jobType,
    ...(provider?.secrets ?? []).map((secret) => ({
      name: secret.name,
      as: secret.as ?? secretEnvName(secret.name),
      environment: 'default',
      provider: provider?.id,
      ...(secret.optional ? { optional: true } : {}),
    })),
  ]
  const taken = [...RESERVED_VARS, ...explicit]
  for (const want of wants) {
    if (taken.some((name) => sameEnvName(name, want.as))) {
      return { failureClass: 'environment', summary: `secret variable ${want.as} is already set for this run` }
    }
    taken.push(want.as)
  }
  return wants
}

/**
 * The secret values the run gets, or why it cannot get them. Resolution writes the secret_uses rows, in the claim's
 * transaction, so a refused or rolled back dispatch records no use.
 */
async function secretEnvOf(
  trx: Trx,
  tenantId: string,
  row: OfferRow,
  agent: AgentDispatch | null,
  dispatch: DispatchContext,
): Promise<{ env: SecretEnv[] } | Refusal> {
  const runtime = agent === null ? undefined : findAgentRuntime((row.agent as AgentDef).runtime)
  const provider = runtime ? { id: runtime.manifest.id, secrets: runtime.manifest.secrets } : null
  // A code node's secrets are its node's, each checked against a grant to that node (kind flow_node), never the
  // engine job type's, which every code node of the tenant runs as.
  const code = row.code_node as CodeJob | null
  // An experiment arm (jobs.experiment) gets none of its job type's secrets: it runs a candidate block on a scratch
  // checkout, and only its runtime's model login, so nothing it does can reach the job type's real accounts.
  const own = row.experiment !== null ? [] : code === null ? (row.secrets as JobTypeSecret[]) : codeSecretWants(code)
  const wanted = runSecretWants(own, provider, Object.keys(explicitEnv(row, agent)))
  if ('summary' in wanted) return wanted
  const carriesSecrets = dispatch.features.includes('secret-env')
  // Optional wants (the runtime's alternative logins) never make an older executor unfit: it keeps the machine login.
  if (wanted.length === 0 || (!carriesSecrets && wanted.every((want) => want.optional))) {
    // Remembered empty, so the gateway does not look up uses for each of its log segments.
    dispatch.vault.remember(row.id, [])
    return { env: [] }
  }
  if (!carriesSecrets) return { failureClass: 'environment', summary: NO_SECRET_ENV }
  if (!dispatch.secure) return insecureLink(trx, row)
  try {
    const { env } = await resolveRunSecrets(trx, dispatch.vault, tenantId, {
      runId: row.id,
      projectId: row.project_id,
      jobTypeId: row.job_type_id,
      jobTypeKey: row.key,
      taskId: row.task_id,
      memberId: row.created_by,
      wanted,
    })
    return { env }
  } catch (err) {
    if (err instanceof LoginConflictError) return { failureClass: 'environment', summary: err.message }
    if (!(err instanceof DevRoundsError) || !['DR201', 'DR320', 'DR403', 'DR458', 'DR505'].includes(err.code)) throw err
    const failureClass = err.code === 'DR505' ? 'infra' : 'environment'
    return { failureClass, summary: `${err.code} ${explain(err.code, err.data).text}` }
  }
}

/**
 * DR373 for a run whose secrets or hub token would cross a link that is not encrypted (P6 design §2.A 7). Checked
 * before anything resolves, so a refused run leaves no secret_uses row and mints no token. The design's wait reason
 * `insecure_link` (leave an unpinned run queued for a secure machine) is not built: placement does not know a run's
 * secrets, so the run fails here like the other dispatch refusals, and its job's retry policy may place it elsewhere.
 */
async function insecureLink(trx: Trx, row: OfferRow): Promise<Refusal> {
  const machine =
    row.machine_id === null
      ? undefined
      : await trx.selectFrom('machines').select('name').where('id', '=', row.machine_id).executeTakeFirst()
  const err = new DevRoundsError('DR373', { run: row.id, machine: machine?.name ?? 'unknown' })
  const { text, hint } = explain(err.code, err.data)
  return { failureClass: 'environment', summary: `${err.code} ${text} ${hint}` }
}

/**
 * Ends an offered run that cannot be given its secrets, before any process exists: failed with the refusal's class
 * and summary, withdrawn (an executor that holds an earlier Offer of it drops it at the next HelloAck) and its job
 * settled. Returns every run changed.
 */
async function refuseRun(trx: Trx, tenantId: string, runId: string, refusal: Refusal): Promise<string[]> {
  const { state } = await trx
    .selectFrom('runs')
    .select('state')
    .where('id', '=', runId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
  const next = nextRunState(state, 'fail', runId)
  await trx
    .updateTable('runs')
    .set({
      state: next.state,
      finished_at: sql<Date>`greatest(now(), offered_at)`,
      failure_class: refusal.failureClass,
      failure_summary: refusal.summary,
      withdrawn_at: sql<Date>`now()`,
    })
    .where('id', '=', runId)
    .execute()
  return [runId, ...settledRuns(await settleJob(trx, tenantId, runId))]
}

export const NO_AGENT_SESSION_SUMMARY =
  "the machine's executor predates session-mode agent runs (protocol feature agent-session); update it"

/**
 * Why a session-mode agent run cannot go to this executor, checked before any secret is resolved. One without the
 * feature would ignore `agent_session` and run the job's `program`; placement does not know a run's needs in
 * features, so the dispatch is what finds out, and the job's retry policy may place it elsewhere.
 */
function sessionRefusal(agent: AgentDispatch | null, dispatch: DispatchContext): Refusal | null {
  if (!agent?.session || dispatch.features.includes('agent-session')) return null
  return { failureClass: 'environment', summary: NO_AGENT_SESSION_SUMMARY }
}

export const NO_PTY_SUMMARY = "the machine's executor predates terminal sessions (protocol feature pty); update it"

/** A terminal run on an executor without the feature would run its agent headless with no console to attach to. */
function terminalRefusal(row: OfferRow, dispatch: DispatchContext): Refusal | null {
  if (row.terminal === null || dispatch.features.includes('pty')) return null
  return { failureClass: 'environment', summary: NO_PTY_SUMMARY }
}

const NO_JSON_SET_SUMMARY =
  "the machine's executor predates runtime state set before the run (protocol feature json-set); update it"

/** An executor without the feature would start the runtime without the state its provider set up for it. */
function jsonSetRefusal(agent: AgentDispatch | null, dispatch: DispatchContext): Refusal | null {
  if (!agent?.jsonSet?.length || dispatch.features.includes('json-set')) return null
  return { failureClass: 'environment', summary: NO_JSON_SET_SUMMARY }
}

// A terminal session's hooks report with the run's hub token (sessions/service.ts), so a terminal job type without a
// hub block still gets one, good for no tool family.
const TERMINAL_HUB: JobTypeHub = { serve: false, families: [], max_risk: 'read', allow_publish: [] }

/**
 * A session's model credential reaches it only as one of the run's secret_env variables (P4-T01), which the executor
 * redacts from the run's output like any secret. registerAgentRuntime ties `credentialEnv` to a manifest secret and
 * secretEnvOf asks for every manifest secret, so this only guards that invariant.
 */
function credentialRefusal(agent: AgentDispatch | null, env: readonly SecretEnv[]): Refusal | null {
  const name = agent?.session?.credential_env
  if (name === undefined || env.some((secret) => sameEnvName(secret.name, name))) return null
  return { failureClass: 'environment', summary: `the model credential ${name} is not one of the run's secrets` }
}

// The marker a hub token shows as where redaction finds it in a run's output.
const HUB_TOKEN_MARKER = 'hub-token'

/**
 * The run's hub token as one more secret_env entry, for a job type with a `hub` block (engines/hub/tokens.ts). Minted
 * per Offer: a re-sent Offer carries a new one, while the one an executor may already hold stays good for the run.
 * It travels like a vault value (feature secret-env, never stored by the executor, redacted from the run's output by
 * both fences), so a run on an executor without the feature is refused instead of running without its hub.
 */
async function hubTokenEnv(
  trx: Trx,
  tenantId: string,
  row: OfferRow,
  dispatch: DispatchContext,
): Promise<SecretEnv[] | Refusal> {
  const hub = (row.hub as JobTypeHub | null) ?? (row.terminal === null ? null : TERMINAL_HUB)
  if (hub === null) return []
  if (!dispatch.features.includes('secret-env')) return { failureClass: 'environment', summary: NO_SECRET_ENV }
  if (!dispatch.secure) return insecureLink(trx, row)
  const missing = await missingHub(trx, row, hub)
  if (missing) return missing
  const value = await mintHubToken(trx, tenantId, row.id, hub, row.timeout_s)
  dispatch.vault.rememberMinted(row.id, { name: HUB_TOKEN_MARKER, value })
  return [{ name: HUB_TOKEN_VAR, secret: HUB_TOKEN_MARKER, value }]
}

/**
 * DR354 for a hub client run (`serve: false`) whose machine has no live serving hub run in this tenant (F-0018): its
 * hub calls would fail with ECONNREFUSED mid-session, after the model has already cost money, so it fails at the
 * Offer instead, with the fix in its summary. Live is resolveHubCaller's rule (LIVE_RUN_STATES, same machine).
 */
async function missingHub(trx: Trx, row: OfferRow, hub: JobTypeHub): Promise<Refusal | null> {
  if (hub.serve || row.machine_id === null) return null
  const live = await trx
    .selectFrom('runs')
    .innerJoin('job_types', 'job_types.id', 'runs.job_type_id')
    .select('runs.id')
    .where('runs.machine_id', '=', row.machine_id)
    .where('runs.state', 'in', LIVE_RUN_STATES)
    .where(sql<boolean>`(job_types.hub->>'serve')::boolean`)
    .limit(1)
    .executeTakeFirst()
  if (live) return null
  const machine = await trx
    .selectFrom('machines')
    .select('name')
    .where('id', '=', row.machine_id)
    .executeTakeFirstOrThrow()
  const err = new DevRoundsError('DR354', { machine: machine.name, jobType: row.key })
  const { text, hint } = explain(err.code, err.data)
  return { failureClass: 'environment', summary: `${err.code} ${text} ${hint}` }
}

const NO_RUN_FILES_SUMMARY = "the machine's executor predates run files (protocol feature run-files); update it"
const NO_RUN_RESULT_SUMMARY = "the machine's executor predates the run result (protocol feature run-result); update it"

const NO_CAPTURE_SUMMARY = "the machine's executor predates run capture (protocol feature capture); update it"

const NO_CHECKOUT_RO_SUMMARY =
  "the machine's executor predates read-only checkouts (protocol feature checkout-ro); update it"

/** The wire form of a job type's isolation: nulls left out. claim_run already matched the mode to the machine. */
// A code node's job (jobs.code_node) runs the engine job type with its own node's network and memory, and gets the
// checkout read-only: its source is checked at save, but what it does at run time is only bounded by the container.
function isolationSpec(isolation: JobTypeIsolation, code: CodeJob | null = null) {
  const memoryMb = code?.memory_mb ?? isolation.memory_mb
  return {
    mode: isolation.mode,
    ...(isolation.image === null ? {} : { image: isolation.image }),
    network: code?.network ?? isolation.network,
    ...(memoryMb === null ? {} : { memory_mb: memoryMb }),
    read_only: isolation.read_only,
    from_devcontainer: isolation.from_devcontainer,
    ...(code ? { checkout_read_only: true } : {}),
  }
}

/**
 * The files the run starts with, or why this executor cannot take the run. One without the features would run the job
 * with no `in/` files, or drop the result its job type expects, and the run would end wrong with no sign of why.
 */
async function runFilesOf(trx: Trx, row: OfferRow, dispatch: DispatchContext): Promise<RunFileInput[] | Refusal> {
  if (row.expect_result && !dispatch.features.includes('run-result')) {
    return { failureClass: 'environment', summary: NO_RUN_RESULT_SUMMARY }
  }
  if (row.capture && !dispatch.features.includes('capture')) {
    return { failureClass: 'environment', summary: NO_CAPTURE_SUMMARY }
  }
  // An older executor ignores checkout_read_only and would mount the checkout read-write.
  if (row.code_node && !dispatch.features.includes('checkout-ro')) {
    return { failureClass: 'environment', summary: NO_CHECKOUT_RO_SUMMARY }
  }
  const files = await loadJobFiles(trx, row.job_id)
  if (files.length > 0 && !dispatch.features.includes('run-files')) {
    return { failureClass: 'environment', summary: NO_RUN_FILES_SUMMARY }
  }
  return files
}

/**
 * The run's secrets and hub token, or why it cannot go to this executor (sessionRefusal, secretEnvOf,
 * credentialRefusal, hubTokenEnv).
 */
async function dispatchSecrets(
  trx: Trx,
  tenantId: string,
  row: OfferRow,
  agent: AgentDispatch | null,
  dispatch: DispatchContext,
): Promise<{ env: SecretEnv[]; workspace: WorkspaceSpec | null } | Refusal> {
  const secrets =
    sessionRefusal(agent, dispatch) ??
    terminalRefusal(row, dispatch) ??
    jsonSetRefusal(agent, dispatch) ??
    (await secretEnvOf(trx, tenantId, row, agent, dispatch))
  if ('summary' in secrets) return secrets
  const credential = credentialRefusal(agent, secrets.env)
  if (credential) return credential
  const hub = await hubTokenEnv(trx, tenantId, row, dispatch)
  if ('summary' in hub) return hub
  const workspace = await workspaceOf(trx, tenantId, row, dispatch)
  if (workspace !== null && 'summary' in workspace) return workspace
  return { env: [...secrets.env, ...hub, ...(workspace?.secrets ?? [])], workspace: workspace?.spec ?? null }
}

/**
 * The run's workspace (workspaces/checkout.ts), last, so a run refused for another reason mints no checkout
 * credential. A devcontainer image is read from the checkout at prepare, before the executor makes it, so the two
 * cannot meet.
 */
async function workspaceOf(trx: Trx, tenantId: string, row: OfferRow, dispatch: DispatchContext) {
  if (row.workspace !== null && (row.isolation as JobTypeIsolation | null)?.from_devcontainer) {
    return {
      failureClass: 'environment' as const,
      summary: 'a workspace job cannot take its container image from the checkout (from_devcontainer)',
    }
  }
  return workspaceOffer(trx, dispatch.vault, tenantId, row, dispatch)
}

/** What a model batch sends for one run: its session as an Offer would carry it, and the model credential's value. */
export type BatchLaunch = { provider: string; spec: AgentSessionSpec; credential: string }

/**
 * The launch of queued run `runId` of a `model_batch` job type (engines/agent-runtime/batches.ts), inside the
 * transaction that puts it in a batch, or why it cannot go. The control plane holds the credential itself, so the
 * secrets resolve as for an executor that speaks secret-env: the same grants, the same secret_uses rows, which also
 * make the run's redactor (runRedactor) for its answer.
 */
export async function batchLaunch(
  trx: Trx,
  tenantId: string,
  runId: string,
  vault: Vault,
): Promise<BatchLaunch | Refusal> {
  const row = await offerRows(trx).where('runs.id', '=', runId).executeTakeFirstOrThrow()
  const agent = await agentCommand(trx, row)
  const session = agent?.session
  if (!session?.credential_env) {
    return {
      failureClass: 'environment',
      summary: "the job type's agent runtime has no model credential to batch with",
    }
  }
  // secure: the values stay in this process; the batch call to the provider is https.
  const secrets = await secretEnvOf(trx, tenantId, row, agent, { vault, features: ['secret-env'], secure: true })
  if ('summary' in secrets) return secrets
  const name = session.credential_env
  const credential = secrets.env.find((secret) => sameEnvName(secret.name, name))
  if (!credential) return credentialRefusal(agent, secrets.env) as Refusal
  return { provider: session.client, spec: session, credential: credential.value }
}

/**
 * The Offer of a run the scheduler just claimed (scheduler/claim.ts), inside the claim's transaction, with the
 * memory need the claim reserved. With telemetry on, the run.dispatch span is exported here and its trace and span
 * ids go on the run, for a re-sent Offer and for run.record. The span is exported before the commit, so a rollback
 * leaves a span of a claim that did not happen; accepted, the trace id must go in this row.
 */
export async function claimedOffer(
  trx: Trx,
  tenantId: string,
  runId: string,
  memoryNeed: bigint,
  telemetry: Telemetry | null,
  dispatch: DispatchContext,
): Promise<{ offer: Offer | null; changed: string[] }> {
  const row = await offerRows(trx).where('runs.id', '=', runId).executeTakeFirstOrThrow()
  const agent = await agentCommand(trx, row)
  const files = await runFilesOf(trx, row, dispatch)
  if ('summary' in files) return { offer: null, changed: await refuseRun(trx, tenantId, runId, files) }
  const secrets = await dispatchSecrets(trx, tenantId, row, agent, dispatch)
  if ('summary' in secrets) return { offer: null, changed: await refuseRun(trx, tenantId, runId, secrets) }
  const traceParent = telemetry?.runDispatched({ id: runId, jobType: row.key }) ?? null
  const trace = parseTraceParent(traceParent)
  if (trace) {
    await trx
      .updateTable('runs')
      .set({ trace_id: trace.traceId, trace_span_id: trace.spanId })
      .where('id', '=', runId)
      .execute()
  }
  return { offer: offerOf(row, memoryNeed, traceParent, agent, secrets.env, files, secrets.workspace), changed: [] }
}

/**
 * The Offer of every run of `machineId` still offered, oldest first, for the gateway to send again after each
 * HelloAck: an Offer lost with a session that dropped between the claim's commit and the send would leave its run
 * offered for good. The executor ignores the Offer of a run it already knows.
 *
 * This is the derived outbox: there is no outbox table. Every control plane to executor command (Offer, Withdraw via
 * the HelloAck's `withdrawn`, orphan Stop) is a function of committed state, so the send after a commit may be lost
 * and is recomputed from the rows after each HelloAck. An offer that expired is requeued and its run no longer
 * qualifies here; a delivered one is deduplicated by the executor, so re-sending is harmless.
 */
export function pendingOffers(
  ctx: TenantCtx,
  machineId: string,
  dispatch: DispatchContext,
): Promise<{ offers: Offer[]; changed: string[] }> {
  // The scheduler offers only to a session that speaks job-env (scheduler/placeable.ts); an executor downgraded below
  // it since the claim would run the Offer with its env_set dropped. Its offers are left to expire and requeue
  // (scheduler/expiry.ts) instead (F-0093).
  if (!dispatch.features.includes('job-env')) return Promise.resolve({ offers: [], changed: [] })
  return run(ctx, async (trx) => {
    const rows = await offerRows(trx)
      .where('runs.machine_id', '=', machineId)
      .where('runs.state', '=', 'offered')
      .orderBy('runs.offered_at')
      .execute()
    const offers: Offer[] = []
    const changed: string[] = []
    for (const row of rows) {
      // Resolved again, so a grant revoked since the claim ends the run instead of reaching the machine.
      const agent = await agentCommand(trx, row)
      const files = await runFilesOf(trx, row, dispatch)
      if ('summary' in files) {
        changed.push(...(await refuseRun(trx, ctx.tenantId, row.id, files)))
        continue
      }
      const secrets = await dispatchSecrets(trx, ctx.tenantId, row, agent, dispatch)
      if ('summary' in secrets) {
        changed.push(...(await refuseRun(trx, ctx.tenantId, row.id, secrets)))
        continue
      }
      // A claim stores the need it reserved; a run offered before claims existed has none, so it gets the learned one.
      const need =
        row.memory_need === null
          ? await learnedNeed(trx, row.project_id, row.job_type_id, machineId)
          : BigInt(row.memory_need)
      offers.push(offerOf(row, need, runTraceParent(row), agent, secrets.env, files, secrets.workspace))
    }
    return { offers, changed }
  })
}

/**
 * The runs of `machineId` withdrawn in the last 7 days, oldest first, for HelloAck.withdrawn: the executor drops the
 * ones it still holds, so a withdrawn offer it answers late never runs. 7 days is the executor's RUN_DIR_RETENTION,
 * the longest it keeps any trace of a run.
 */
export function recentlyWithdrawn(ctx: TenantCtx, machineId: string): Promise<string[]> {
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('runs')
      .select('id')
      .where('machine_id', '=', machineId)
      .where('withdrawn_at', '>', sql<Date>`now() - interval '7 days'`)
      .orderBy('withdrawn_at')
      .execute()
    return rows.map((row) => row.id)
  })
}

export const QUEUED_STOP_SUMMARY = 'stopped while queued; no machine ran it'
export const OFFLINE_OFFER_STOP_SUMMARY = 'stopped while offered to an offline machine; withdrawn before it ran'
export const REVOKED_OFFER_STOP_SUMMARY = 'stopped before it started on a revoked machine; withdrawn'
export const UNANSWERED_OFFER_STOP_SUMMARY = 'stopped while offered, before its executor answered; withdrawn'
export const MODEL_BATCH_STOP_SUMMARY = 'stopped while in a model batch; its answer, if one comes, is not used'

/**
 * `changed`: every run the stop changed, the stopped one first, for the caller to wake their waiters. `sendTo`: the
 * machine that may still hold an ended run's offer, to send Stop cancel to after the commit; a Stop lost there is
 * harmless, as the run is withdrawn.
 */
export type PreparedStop =
  | { view: RunView; ended: true; changed: string[]; sendTo?: string }
  | { view: RunView; ended: false; machineId: string; machine: string }

/**
 * Checks a stop is possible and returns the Stop to send; nothing changes until the executor reports the end. A run
 * still queued is on no executor: it stops here at once, class cancelled, and its job is settled (`ended`). An offered
 * run its executor has not answered, or on a machine with no live session, stops the same way and is withdrawn: its
 * executor drops it at the next HelloAck, so it never runs, and an answer that arrives before that is refused like any
 * to an ended run. With a live session it still gets the Stop (`sendTo`). Ended in the database, it is no longer an
 * offer the expiry (scheduler/expiry.ts) would requeue, so a lost Offer or a wedged executor cannot undo the stop. On a
 * revoked machine, whose executor never reports again, an offered or admitted run stops the same way, and a running
 * one fails with class infra here instead (failRevokedRuns; `ended`). An admitted or running run on an offline
 * machine answers DR350: its process may be alive, only its executor can stop it. An ended run has no Stop to send. A
 * run in a model batch has no machine and stops at once too.
 */
export async function prepareStop(
  ctx: TenantCtx,
  sessions: Sessions,
  runId: string,
  projectKey?: string,
): Promise<PreparedStop> {
  requireRunId(runId)
  return run(ctx, async (trx) => {
    await loadRunView(trx, runId, projectKey)
    // Locked before the state is read, so a claim (which skips locked rows) or an executor event cannot move the run
    // while it is being stopped.
    const { state, offer_accepted_at, model_batch_id } = await trx
      .selectFrom('runs')
      .select(['state', 'offer_accepted_at', 'model_batch_id'])
      .where('id', '=', runId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
    if (TERMINAL.includes(state)) fail('DR351', { run: runId, state })
    const cancel = async (summary: string, withdraw: boolean) => {
      const next = nextRunState(state, 'stop', runId)
      await trx
        .updateTable('runs')
        .set({
          state: next.state,
          finished_at: sql<Date>`greatest(now(), offered_at)`,
          failure_class: 'cancelled',
          failure_summary: summary,
          ...(withdraw ? { withdrawn_at: sql<Date>`now()` } : {}),
        })
        .where('id', '=', runId)
        .execute()
      const changed = [runId, ...settledRuns(await settleJob(trx, ctx.tenantId, runId))]
      return { view: await loadRunView(trx, runId), ended: true as const, changed }
    }
    if (state === 'queued') return cancel(QUEUED_STOP_SUMMARY, false)
    // No process to stop: the request stays in the provider's batch, and its answer only records what it cost.
    if (model_batch_id !== null) return cancel(MODEL_BATCH_STOP_SUMMARY, false)
    // Past queued, a claim has placed the run on a machine.
    const row = await trx
      .selectFrom('runs')
      .innerJoin('machines', 'machines.id', 'runs.machine_id')
      .select(['machines.id', 'machines.name', 'machines.revoked_at'])
      .where('runs.id', '=', runId)
      .executeTakeFirstOrThrow()
    if (row.revoked_at !== null) {
      // Never started: the person's stop ends the job, where failRevokedRuns would requeue it.
      if (state === 'offered' || state === 'admitted') return cancel(REVOKED_OFFER_STOP_SUMMARY, true)
      const changed = await failRevokedRuns(trx, row, runId)
      return { view: await loadRunView(trx, runId), ended: true, changed }
    }
    if (!sessions.get(row.id)) {
      if (state === 'offered') return cancel(OFFLINE_OFFER_STOP_SUMMARY, true)
      fail('DR350', { machine: row.name })
    }
    if (state === 'offered' && offer_accepted_at === null) {
      return { ...(await cancel(UNANSWERED_OFFER_STOP_SUMMARY, true)), sendTo: row.id }
    }
    return { view: await loadRunView(trx, runId), machineId: row.id, machine: row.name, ended: false }
  })
}

/**
 * Asks the run's executor to stop it (Stop cancel). A run that ended answers DR351, a run past offered on an offline
 * machine DR350; a queued run or an offer not answered yet stops and a run on a revoked machine fails at once (see
 * prepareStop).
 */
export async function stopRun(
  ctx: TenantCtx,
  sessions: Sessions,
  runId: string,
  projectKey?: string,
): Promise<RunView> {
  const stop = await prepareStop(ctx, sessions, runId, projectKey)
  if (stop.ended) {
    if (stop.sendTo !== undefined) sessions.send(stop.sendTo, { type: 'Stop', run: runId, reason: 'cancel' })
    for (const changed of stop.changed) runEvents.emit('changed', changed)
    return stop.view
  }
  if (!sessions.send(stop.machineId, { type: 'Stop', run: runId, reason: 'cancel' })) {
    fail('DR350', { machine: stop.machine })
  }
  return stop.view
}

/**
 * The run once it is terminal, or as it is after `waitS` seconds. An aborted `signal` (the client went away) ends the
 * wait early with the run as it is.
 */
export async function waitForRun(
  ctx: TenantCtx,
  runId: string,
  waitS: number,
  opts: { projectKey?: string; signal?: AbortSignal } = {},
): Promise<RunView> {
  requireRunId(runId)
  const { projectKey, signal } = opts
  const deadline = Date.now() + waitS * 1000
  let wake: (() => void) | undefined
  let dirty = false
  const listener = (changed: string) => {
    if (changed !== runId) return
    dirty = true
    wake?.()
  }
  const abort = () => wake?.()
  // Subscribed before the first read, so an event applied between a read and the wait is not missed.
  runEvents.on('changed', listener)
  signal?.addEventListener('abort', abort)
  try {
    for (;;) {
      dirty = false
      const view = await runView(ctx, runId, projectKey)
      const left = deadline - Date.now()
      if (TERMINAL.includes(view.state) || left <= 0 || signal?.aborted) return view
      if (dirty) continue
      let timer: NodeJS.Timeout | undefined
      await new Promise<void>((resolve) => {
        wake = resolve
        timer = setTimeout(resolve, left)
      })
      clearTimeout(timer)
      wake = undefined
    }
  } finally {
    runEvents.off('changed', listener)
    signal?.removeEventListener('abort', abort)
  }
}
