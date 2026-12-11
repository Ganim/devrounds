import { Value } from '@sinclair/typebox/value'
import type { Kysely } from 'kysely'
import type { Database, HubCallOutcome } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx } from '../../planning/resolve.ts'
import { toolRefusal } from '../../policy/hub.ts'
import { requireRunId } from '../../runs/view.ts'
import { NO_REDACTION, type Redactor, type Resolved, redactor } from '../../secrets/redact.ts'
import { resolveProviderSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { ARTIFACT_BROWSER_TOOLS, BROWSER_TOOLS } from '../browser/contract.ts'
import { CODE_RUN_TOOL } from '../code/contract.ts'
import { findHubTool, listHubProviders } from '../registry.ts'
import { ARTIFACT_PUBLISH_TOOL, ARTIFACT_TOOL } from '../storage/tool.ts'
import { familyOf, type HubIo, type ProviderRequest, type ToolView } from './contract.ts'
import { type ArgDigest, argsDigest } from './digest.ts'
import { httpFor } from './http.ts'
import { providerSettings } from './settings.ts'
import type { HubCaller } from './tokens.ts'

// One hub tool call, from the caller the hub's tokens resolved to (tokens.ts) to the audit row. Order matters: the
// policy (policy/hub.ts), the arguments and the provider's settings are checked before any secret is read, and no
// transaction is open while the provider talks to its service. Every call that reached a tenant leaves one hub_calls
// row, refused and failed ones included; the values it read from the vault are redacted from what it answers and from
// what it stores.

// An answer an agent can still read whole; providers shape theirs far below it.
export const MAX_RESULT_BYTES = 256 * 1024

/** A tool as MCP tools/list shows it to one run. */
export type ListedTool = ToolView & { inputSchema: unknown }

/** The tools `caller` may call: those of every provider its job type's hub block allows, nothing else. */
export function listToolsFor(caller: HubCaller): ListedTool[] {
  const listed: ListedTool[] = []
  for (const provider of listHubProviders()) {
    for (const tool of provider.tools) {
      if (toolRefusal(caller.scope, tool) !== null) continue
      // Through JSON: a TypeBox schema carries symbol keys that are not part of the JSON Schema.
      const inputSchema = JSON.parse(JSON.stringify(tool.input))
      listed.push({ name: tool.name, risk: tool.risk, description: tool.description, inputSchema })
    }
  }
  // The machine tool the hub serves itself (hub/server.ts); listed here so the job type's policy decides both.
  // The `unlisted` choice only when a human allowed this job type to publish it.
  if (caller.runId !== null && toolRefusal(caller.scope, ARTIFACT_TOOL) === null) {
    const shown = toolRefusal(caller.scope, ARTIFACT_PUBLISH_TOOL) === null ? ARTIFACT_PUBLISH_TOOL : ARTIFACT_TOOL
    const { name, risk, description, input } = shown
    listed.push({ name, risk, description, inputSchema: JSON.parse(JSON.stringify(input)) })
  }
  // The browser tools the hub serves (engines/browser), authorized per call by engines/hub/machine.ts; a tool whose
  // answer is an artifact only when the run may also upload one.
  if (caller.runId !== null) {
    const artifacts = toolRefusal(caller.scope, ARTIFACT_TOOL) === null
    for (const tool of BROWSER_TOOLS) {
      if (toolRefusal(caller.scope, tool) !== null) continue
      if (ARTIFACT_BROWSER_TOOLS.includes(tool.name) && !artifacts) continue
      const { name, risk, description, input } = tool
      listed.push({ name, risk, description, inputSchema: JSON.parse(JSON.stringify(input)) })
    }
  }
  // A snippet in a container (engines/code/tool.ts), served by the control plane for a run only.
  if (caller.runId !== null && toolRefusal(caller.scope, CODE_RUN_TOOL) === null) {
    const { name, risk, description, input } = CODE_RUN_TOOL
    listed.push({ name, risk, description, inputSchema: JSON.parse(JSON.stringify(input)) })
  }
  return listed
}

/**
 * The caller of a human member's read from the web (POST /api/hub/reads): the issue-tracker page. Human only (DR453):
 * an agent's tool calls go through its run's hub token and job type policy, never around them. The scope names every
 * family at max risk read, and callTool refuses any non-read tool to a caller without a run (DR404), so the page can
 * read what the tenant's providers reach but never write through them. `project` picks the project's secret over the
 * tenant-wide one, as a run of that project would; without it only tenant-wide secrets resolve.
 */
export async function memberReadCaller(ctx: Ctx, project: string | undefined): Promise<HubCaller> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'read a provider from the web' })
  return run(ctx, async (trx) => ({
    tenantId: ctx.tenantId,
    runId: null,
    projectId: project === undefined ? null : (await findProject(trx, project)).id,
    taskId: null,
    memberId: ctx.actor.id,
    machineId: null,
    scope: { families: listHubProviders().map((p) => p.manifest.id), maxRisk: 'read', allowPublish: [] },
  }))
}

/**
 * The caller of one human action from the web that publishes through a provider (P5-T31: merging a pull request from
 * its merge box): its provider's family, read tools, and the one publish tool `toolName`. Human only (DR453). The
 * service that builds it owns the action's own checks; callTool audits it as a member's call with no run. `actsAs`
 * names the person's login secret the tool goes out with: its read is refused (DR459) unless it is this member's.
 */
export function memberActionCaller(
  ctx: Ctx,
  toolName: string,
  where: { projectId: string; taskId: string | null; actsAs: string },
): HubCaller {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: `call ${toolName} from the web` })
  return {
    tenantId: ctx.tenantId,
    runId: null,
    projectId: where.projectId,
    taskId: where.taskId,
    memberId: ctx.actor.id,
    machineId: null,
    scope: { families: [familyOf(toolName)], maxRisk: 'read', allowPublish: [toolName] },
    actsAs: where.actsAs,
  }
}

/**
 * The caller of a human member's write to an issue tracker from the web (POST /api/hub/writes, P5-T35): the issues
 * page's new issue, field edits and comments. Only a write-internal tool of an issue-tracking provider (DR460 for any
 * other, reads included: they go through POST /api/hub/reads), so the route never turns the web into a general write
 * path; a code host's or a chat's write stays a run's, or a service's one human action (memberActionCaller). Human
 * only (DR453): the tracker credential is a person's, and an agent writes only through a job type a human allowed.
 * The write goes out under the credential's person, as the messaging screen's do; the audit row names the member that
 * clicked. `project` picks the secret as in memberReadCaller.
 */
export async function memberTrackerWriteCaller(
  ctx: Ctx,
  toolName: string,
  project: string | undefined,
): Promise<HubCaller> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'write to an issue tracker from the web' })
  const found = findHubTool(toolName) ?? fail('DR201', { kind: 'hub tool', key: toolName })
  if (found.provider.manifest.engine !== 'issue-tracking') {
    fail('DR460', { tool: toolName, reason: `provider ${found.provider.manifest.id} is not an issue tracker` })
  }
  if (found.tool.risk !== 'write-internal') {
    fail('DR460', { tool: toolName, reason: `its risk is ${found.tool.risk}, not write-internal` })
  }
  return run(ctx, async (trx) => ({
    tenantId: ctx.tenantId,
    runId: null,
    projectId: project === undefined ? null : (await findProject(trx, project)).id,
    taskId: null,
    memberId: ctx.actor.id,
    machineId: null,
    // allowPublish names the one non-read tool callTool lets this runless caller use (see its DR404 check).
    scope: { families: [familyOf(toolName)], maxRisk: 'write-internal', allowPublish: [toolName] },
  }))
}

function redactJson<T>(value: T, redact: Redactor): T {
  if (redact === NO_REDACTION) return value
  return JSON.parse(redact(JSON.stringify(value) ?? 'null')) as T
}

type Attempt = { result?: unknown; error?: DevRoundsError; raw?: unknown }

/**
 * Calls hub tool `toolName` with `args` for `caller`. Answers the tool's result, redacted; throws the DevRoundsError
 * the call ended with (its data redacted). DR201 kind `hub tool` for a name no provider serves, DR455 when the run's
 * hub block does not allow it, DR101 for arguments its schema refuses, DR315 for a disabled or unready provider,
 * DR201/DR403 for its secret (missing, ungranted), DR506 when its service fails.
 */
export async function callTool(
  db: Kysely<Database>,
  vault: Vault,
  caller: HubCaller,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const started = performance.now()
  const found = findHubTool(toolName)
  const requests: ProviderRequest[] = []
  const resolved: Resolved[] = []
  const attempt: Attempt = {}
  try {
    if (!found) fail('DR201', { kind: 'hub tool', key: toolName })
    const { provider, tool } = found
    const id = provider.manifest.id
    // A member's read from the web (no run): read tools only, unless a service built the scope for one human action
    // and named that tool in it (memberActionCaller, memberTrackerWriteCaller), so no route turns the web into a
    // general write path.
    if (caller.runId === null && tool.risk !== 'read' && !caller.scope.allowPublish.includes(toolName)) {
      fail('DR404', { tool: toolName, risk: tool.risk })
    }
    const refusal = toolRefusal(caller.scope, tool)
    if (refusal !== null) fail('DR455', { tool: toolName, reason: refusal })
    const wrong = Value.Errors(tool.input, args).First()
    if (wrong) fail('DR101', { path: `/args${wrong.path}`, reason: wrong.message })
    const settings = await withTenant(db, caller.tenantId, (trx) => providerSettings(trx, provider))
    if (!settings.enabled) fail('DR315', { provider: id, reason: 'it is disabled' })
    const notReady = provider.notReady?.(settings.config) ?? null
    if (notReady !== null) fail('DR315', { provider: id, reason: notReady })
    const failure = (reason: string): never => fail('DR506', { provider: id, tool: toolName, reason })
    const io: HubIo = {
      config: settings.config,
      secret: async (name) => {
        // A provider reads only what its manifest declares, so the integrations page shows every secret it uses.
        if (!provider.manifest.secrets.some((secret) => secret.name === name)) {
          fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
        }
        const secret = await withTenant(db, caller.tenantId, (trx) =>
          resolveProviderSecret(trx, vault, caller.tenantId, {
            name,
            provider: id,
            tool: toolName,
            runId: caller.runId,
            projectId: caller.projectId,
            taskId: caller.taskId,
            memberId: caller.memberId,
            ownedBy: caller.actsAs === name ? caller.memberId : undefined,
          }),
        )
        resolved.push(secret)
        return secret.value
      },
      http: httpFor(requests, failure),
      failure,
    }
    // An experiment arm (tokens.ts HubCaller.experiment) gets a recorded answer for a publish-external tool: the call is
    // audited like any other (ok, no requests), so the experiment can count it, and nothing reaches the provider.
    const answer =
      caller.experiment === true && tool.risk === 'publish-external'
        ? { experiment_stub: true, tool: toolName }
        : await tool.call(args as never, io)
    const result = redactJson(answer ?? null, redactor(resolved))
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES) failure(`answer over ${MAX_RESULT_BYTES} bytes`)
    attempt.result = result
  } catch (err) {
    if (err instanceof DevRoundsError) {
      attempt.error = new DevRoundsError(err.code, redactJson(err.data, redactor(resolved)))
    } else {
      // A provider bug: the caller gets DR501 from the route's error handler, which logs the cause.
      attempt.raw = err
      attempt.error = new DevRoundsError('DR501')
    }
  }
  await audit(db, caller, {
    provider: found?.provider.manifest.id ?? null,
    tool: toolName,
    risk: found?.tool.risk ?? null,
    error: attempt.error ?? null,
    durationMs: Math.round(performance.now() - started),
    argsDigest: argsDigest(args),
    requests,
  })
  if (attempt.raw !== undefined) throw attempt.raw
  if (attempt.error) throw attempt.error
  return attempt.result
}

export type AuditRow = {
  provider: string | null
  tool: string
  risk: Database['hub_calls']['risk']
  error: DevRoundsError | null
  durationMs: number
  argsDigest: Record<string, ArgDigest>
  requests: ProviderRequest[]
}

// Refused: nothing left the control plane (no request was sent) and the cause is the caller's or the settings', not
// an internal one. Error: the provider was asked and failed, or something broke here.
// A read whose service answered 404 last is refused too: the service is up and the caller asked for an id it does not
// have (F-0055: a sentry.io issue id asked of the self-hosted Sentry), so it must not mark the provider as failing.
function outcomeOf(row: AuditRow): HubCallOutcome {
  if (row.error === null) return 'ok'
  if (row.risk === 'read' && row.error.code === 'DR506' && row.requests.at(-1)?.status === 404) return 'refused'
  return row.requests.length === 0 && !row.error.code.startsWith('DR5') ? 'refused' : 'error'
}

/**
 * Writes one hub_calls row. Also the audit of a member's write from the web outside the hub's tools (the messaging
 * engine's send, edit, react), so every write a provider makes for the tenant reads in one place.
 */
export async function audit(
  db: Kysely<Database>,
  caller: Pick<HubCaller, 'tenantId' | 'runId' | 'taskId' | 'memberId' | 'machineId'>,
  row: AuditRow,
): Promise<void> {
  await withTenant(db, caller.tenantId, (trx) =>
    trx
      .insertInto('hub_calls')
      .values({
        tenant_id: caller.tenantId,
        run_id: caller.runId,
        task_id: caller.taskId,
        member_id: caller.memberId,
        machine_id: caller.machineId,
        provider: row.provider,
        tool: row.tool,
        risk: row.risk,
        outcome: outcomeOf(row),
        duration_ms: row.durationMs,
        args_digest: JSON.stringify(row.argsDigest),
        requests: JSON.stringify(row.requests),
        error_code: row.error?.code ?? null,
        error_data: row.error ? JSON.stringify(row.error.data) : null,
      })
      .execute(),
  )
}

export type HubCallView = {
  id: string
  at: string
  // Null with machine for a member's read from the web (memberReadCaller).
  run: string | null
  task: string | null
  member: string
  machine: string | null
  provider: string | null
  tool: string
  risk: string | null
  outcome: HubCallOutcome
  durationMs: number
  argsDigest: Record<string, ArgDigest>
  requests: ProviderRequest[]
  errorCode: string | null
  errorData: Record<string, unknown> | null
}

export type HubCallFilter = { run?: string; task?: string; tool?: string; outcome?: HubCallOutcome; limit: number }

/** The tenant's hub calls, newest first, by run, task key, tool or outcome; for `devrounds hub calls` and the audit page. */
export function listHubCalls(ctx: TenantCtx, filter: HubCallFilter): Promise<HubCallView[]> {
  if (filter.run !== undefined) requireRunId(filter.run)
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('hub_calls as c')
      .innerJoin('members as m', 'm.id', 'c.member_id')
      .leftJoin('machines as h', 'h.id', 'c.machine_id')
      .leftJoin('tasks as t', 't.id', 'c.task_id')
      .select([
        'c.id',
        'c.at',
        'c.run_id',
        't.key as task',
        'm.name as member',
        'h.name as machine',
        'c.provider',
        'c.tool',
        'c.risk',
        'c.outcome',
        'c.duration_ms',
        'c.args_digest',
        'c.requests',
        'c.error_code',
        'c.error_data',
      ])
      .$if(filter.run !== undefined, (q) => q.where('c.run_id', '=', filter.run as string))
      .$if(filter.task !== undefined, (q) => q.where('t.key', '=', filter.task as string))
      .$if(filter.tool !== undefined, (q) => q.where('c.tool', '=', filter.tool as string))
      .$if(filter.outcome !== undefined, (q) => q.where('c.outcome', '=', filter.outcome as HubCallOutcome))
      .orderBy('c.at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(filter.limit)
      .execute()
    return rows.map((row) => ({
      id: row.id,
      at: new Date(row.at).toISOString(),
      run: row.run_id,
      task: row.task,
      member: row.member,
      machine: row.machine,
      provider: row.provider,
      tool: row.tool,
      risk: row.risk,
      outcome: row.outcome,
      durationMs: row.duration_ms,
      argsDigest: row.args_digest as Record<string, ArgDigest>,
      requests: row.requests as ProviderRequest[],
      errorCode: row.error_code,
      errorData: row.error_data as Record<string, unknown> | null,
    }))
  })
}
