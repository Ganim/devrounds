import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { toolRefusal } from '../../policy/hub.ts'
import { createRunSecret, grantedSecret, recordSecretUse, redactedValues } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import type { HubCaller } from '../hub/tokens.ts'
import { listBrowserProviders } from '../registry.ts'
import {
  type BrowserLogin,
  browserLoginProblem,
  findBrowserTool,
  originOf,
  type StorageState,
  stateForOrigin,
} from './contract.ts'

// Site logins for the machine's hub (P4 design §2.D 24). A login is a vault secret of kind `browser_login`. The hub
// asks for one at `browser_open {login}` and gets it only when a human granted it to the calling run's job type, or to
// the member who started the run, and it belongs to the origin being opened; each hand-over is a secret_uses row. The
// value goes to the machine, unlike an HTTP provider's (the browser that uses it runs there), and lives only in the
// hub's memory and its browser context; the hub keeps it out of every tool answer (engine.ts).
//
// `browser_save_login` stores the other way: a run's context session for one origin becomes a new secret of the
// run's project, made by the run's member with no grant, so nothing uses it until a human grants it.

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

const providerId = () => listBrowserProviders()[0]?.manifest.id ?? 'browser'

function requireTool(caller: HubCaller, name: string): { runId: string; projectId: string } {
  if (caller.runId === null || caller.projectId === null) return fail('DR454')
  const tool = findBrowserTool(name) ?? fail('DR501', { reason: `browser tool ${name} is not defined` })
  const refusal = toolRefusal(caller.scope, tool)
  if (refusal !== null) fail('DR455', { tool: name, reason: refusal })
  return { runId: caller.runId, projectId: caller.projectId }
}

/**
 * Login `name` for the caller's run to open `url`: DR455 when the run may not open pages, DR201 kind secret when
 * there is none, DR403 without a grant to the run's job type or member, DR458 when it is not a browser login or is
 * for another origin (no use row then: nothing was handed over).
 */
export async function resolveBrowserLogin(
  db: Kysely<Database>,
  vault: Vault,
  caller: HubCaller,
  input: { name: string; url: string },
): Promise<BrowserLogin> {
  const { runId, projectId } = requireTool(caller, 'browser_open')
  const origin = originOf(input.url) ?? fail('DR101', { path: '/url', reason: 'must be an http or https URL' })
  return withTenant(db, caller.tenantId, async (trx) => {
    const job = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .innerJoin('job_types as jt', 'jt.id', 'j.job_type_id')
      .select(['j.job_type_id', 'jt.key'])
      .where('r.id', '=', runId)
      .executeTakeFirstOrThrow()
    const secret = await grantedSecret(trx, vault, caller.tenantId, {
      name: input.name,
      projectId,
      subjects: [
        { kind: 'job_type', jobTypeId: job.job_type_id },
        { kind: 'member', memberId: caller.memberId },
      ],
      label: `job type ${job.key}`,
    })
    if (secret.kind !== 'browser_login') fail('DR458', { name: input.name, reason: 'it is not a browser login' })
    if (browserLoginProblem(secret.value) !== null) {
      fail('DR458', { name: input.name, reason: 'its value is not a browser login a human can have set' })
    }
    const login = JSON.parse(secret.value) as BrowserLogin
    if (login.origin !== origin) fail('DR458', { name: input.name, reason: `it is for ${login.origin}, not ${origin}` })
    await recordSecretUse(trx, caller.tenantId, secret, {
      runId,
      taskId: caller.taskId,
      memberId: caller.memberId,
      provider: providerId(),
      tool: 'browser_open',
    })
    // The run's output is redacted of it as of now, as of a job type secret (secrets/service.ts redactedValues).
    vault.rememberHandedOver(runId, redactedValues(input.name, 'browser_login', secret.value))
    // The state is cut to the origin once more: a value set by hand may carry cookies of other sites.
    return 'state' in login ? { origin, state: stateForOrigin(login.state, origin) } : login
  })
}

/** The default name of a saved login of `origin`: login-<host>, with every other character as `-`, at most 64. */
export function loginName(origin: string): string {
  const host = new URL(origin).host.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  return `login-${host}`.slice(0, 64).replace(/-+$/, '')
}

/**
 * Stores the caller's context session `state` of `origin` as new browser_login secret `name` (loginName by default)
 * of the run's project. DR455 when the run may not save logins, DR101 for a bad origin or name, DR327 when the name
 * is taken. Answers the name and the command a human runs to let a job type use it.
 */
export async function saveBrowserLogin(
  db: Kysely<Database>,
  vault: Vault,
  caller: HubCaller,
  input: { origin: string; name?: string; state: StorageState },
): Promise<{ name: string; origin: string; project: string; grant: string }> {
  const { projectId } = requireTool(caller, 'browser_save_login')
  if (originOf(input.origin) !== input.origin) {
    fail('DR101', { path: '/origin', reason: 'must be http(s)://host[:port] with nothing after it' })
  }
  const name = input.name ?? loginName(input.origin)
  if (!NAME.test(name)) fail('DR101', { path: '/name', reason: 'must match ^[a-z0-9][a-z0-9-]{0,63}$' })
  const value = JSON.stringify({ origin: input.origin, state: stateForOrigin(input.state, input.origin) })
  return withTenant(db, caller.tenantId, async (trx) => {
    await createRunSecret(trx, vault, caller.tenantId, {
      name,
      projectId,
      kind: 'browser_login',
      value,
      createdBy: caller.memberId,
    })
    const project = await trx.selectFrom('projects').select('key').where('id', '=', projectId).executeTakeFirstOrThrow()
    return {
      name,
      origin: input.origin,
      project: project.key,
      grant: `devrounds secret grant ${name} --scope project --job-type <key>`,
    }
  })
}
