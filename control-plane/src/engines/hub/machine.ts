import { Value } from '@sinclair/typebox/value'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { toolRefusal } from '../../policy/hub.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type BrowserToolDefinition, findBrowserTool } from '../browser/contract.ts'
import { listBrowserProviders } from '../registry.ts'
import { audit } from './calls.ts'
import { argsDigest } from './digest.ts'
import { providerSettings } from './settings.ts'
import type { HubCaller } from './tokens.ts'

// Machine tools (engines/hub/contract.ts `where: machine`): the hub process runs them, the control plane decides and
// records them. Before a call the hub asks POST /api/hub/machine/authorize, which applies the job type's policy, the
// arguments' schema and the provider's settings, and audits a refusal; after it, POST /api/hub/machine/audit writes the
// call's row with its outcome. The hub has no policy of its own, so a tool it serves never runs unless authorize said
// yes. Browser tools are the machine tools here; artifact_put keeps its own path (storage/artifacts.ts).

function machineTool(name: string): { tool: BrowserToolDefinition; provider: string } | undefined {
  const tool = findBrowserTool(name)
  const provider = listBrowserProviders()[0]
  return tool && provider ? { tool, provider: provider.manifest.id } : undefined
}

/**
 * Lets the caller's hub run machine tool `name` with `args`, answering the run and tenant the hub keys its state by.
 * DR454 without a run, DR201 kind hub tool for an unknown name, DR455 when the job type does not allow it, DR101 for
 * arguments its schema refuses, DR315 when the provider is disabled. A refusal is audited here, since no call follows.
 */
export async function authorizeMachineCall(
  db: Kysely<Database>,
  caller: HubCaller,
  name: string,
  args: Record<string, unknown>,
): Promise<{ run: string; tenant: string }> {
  const started = performance.now()
  const found = machineTool(name)
  try {
    if (caller.runId === null) return fail('DR454')
    if (!found) return fail('DR201', { kind: 'hub tool', key: name })
    const refusal = toolRefusal(caller.scope, found.tool)
    if (refusal !== null) fail('DR455', { tool: name, reason: refusal })
    const wrong = Value.Errors(found.tool.input, args).First()
    if (wrong) fail('DR101', { path: `/args${wrong.path}`, reason: wrong.message })
    const provider = listBrowserProviders()[0]
    const settings = await withTenant(db, caller.tenantId, (trx) => providerSettings(trx, provider))
    if (!settings.enabled) fail('DR315', { provider: found.provider, reason: 'it is disabled' })
    return { run: caller.runId, tenant: caller.tenantId }
  } catch (err) {
    if (err instanceof DevRoundsError && caller.runId !== null) {
      await audit(db, caller, {
        provider: found?.provider ?? null,
        tool: name,
        risk: found?.tool.risk ?? null,
        error: err,
        durationMs: Math.round(performance.now() - started),
        argsDigest: argsDigest(args),
        requests: [],
      })
    }
    throw err
  }
}

export type MachineCallReport = {
  tool: string
  args: Record<string, unknown>
  durationMs: number
  // The code and data the call ended with, null when it succeeded. The hub redacted the data.
  error: { code: string; data: Record<string, unknown> } | null
}

/** The audit row of a machine call the hub ran after authorizeMachineCall: one per call, refused ones aside. */
export async function auditMachineCall(db: Kysely<Database>, caller: HubCaller, report: MachineCallReport) {
  if (caller.runId === null) fail('DR454')
  const found = machineTool(report.tool) ?? fail('DR201', { kind: 'hub tool', key: report.tool })
  const code = report.error?.code
  const error =
    report.error === null
      ? null
      : (ERROR_CODES as readonly string[]).includes(code as string)
        ? new DevRoundsError(code as ErrorCode, report.error.data)
        : new DevRoundsError('DR501', { reason: 'the hub reported an unknown error code' })
  await audit(db, caller, {
    provider: found.provider,
    tool: report.tool,
    risk: found.tool.risk,
    error,
    durationMs: Math.max(0, Math.round(report.durationMs)),
    argsDigest: argsDigest(report.args),
    requests: [],
  })
  return { ok: true }
}
