import { sql } from 'kysely'
import type { HubIo, ProviderRequest } from '../engines/hub/contract.ts'
import { httpFor } from '../engines/hub/http.ts'
import { providerSettings } from '../engines/hub/settings.ts'
import { findRepoReader } from '../engines/registry.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import type { JobWorkspace } from '../jobs/workspace.ts'
import type { Trx } from '../planning/resolve.ts'
import { resolveProviderSecret, type SecretEnv } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'

// Workspaces (P6-T13, P6 design §2.D 18): a job by repository runs on a machine with no checkout of it. The machine
// keeps one mirror per project and repository under its workspaces directory and makes a throwaway checkout of the
// job's ref for each run; the commands come from the repository's provider (RepoReader.checkout), so neither this
// module nor the executor names a tool.
//
// The credential is minted at dispatch for the one repository with read access only and goes in the Offer's
// secret_env, which the executor keeps for the checkout commands and out of the run's environment; it is never in
// argv, a URL, the run's row or its logs (both fences redact it, rememberMinted here). Minting happens inside the
// claim's transaction: a provider caches a token for most of its life (providers/github/app.ts), so a claim waits on
// the host at most once per repository and hour.

/** The JobSpec.workspace of an Offer (executor/protocol.ts). */
export type WorkspaceSpec = {
  mirror: string
  init: { program: string; args: string[] }[]
  stage: { program: string; args: string[] }[]
  fetch: { program: string; args: string[] }[]
  store: { program: string; args: string[] }[]
  checkout: { program: string; args: string[] }[]
  remove: { program: string; args: string[] }[]
  keep: string[]
  write: Record<string, string>
  scrub: string[]
  env: Record<string, string>
  secret_env: string[]
}

type Refusal = { failureClass: 'environment' | 'infra'; summary: string }

// What redaction shows where it finds the credential in a run's output.
const CREDENTIAL_MARKER = 'workspace-credential'

// The mirror's directory name: one per project and repository, so two projects of a machine's tenant never share
// one. The repository's characters are already [A-Za-z0-9_.-] (jobs/workspace.ts), the id is hex and dashes.
export function mirrorName(projectId: string, repo: string): string {
  return `${projectId}__${repo.replace('/', '__')}`
}

/** DR201 unless `repo` is linked to the project (vcs_repos), the only repositories a workspace may name. */
export async function checkWorkspaceRepo(trx: Trx, projectId: string, workspace: JobWorkspace, path: string) {
  const linked = await trx
    .selectFrom('vcs_repos')
    .select('provider')
    .where('project_id', '=', projectId)
    .where('repo', '=', workspace.repo)
    .executeTakeFirst()
  if (!linked) fail('DR201', { kind: 'repository', key: `${workspace.repo} (${path}/workspace/repo)` })
}

// The provider's io inside the claim's transaction: its settings, its secrets (each read a secret_uses row naming the
// run) and bounded HTTP, as a hub call gets them.
async function dispatchIo(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  provider: NonNullable<ReturnType<typeof findRepoReader>>,
  run: { id: string; project_id: string; task_id: string | null; created_by: string | null },
): Promise<HubIo> {
  const id = provider.manifest.id
  const settings = await providerSettings(trx, provider)
  if (!settings.enabled) fail('DR315', { provider: id, reason: 'it is disabled' })
  const notReady = provider.notReady?.(settings.config) ?? null
  if (notReady !== null) fail('DR315', { provider: id, reason: notReady })
  const failure = (reason: string): never => fail('DR506', { provider: id, tool: 'workspace', reason })
  const requests: ProviderRequest[] = []
  return {
    config: settings.config,
    secret: async (name) => {
      if (!provider.manifest.secrets.some((s) => s.name === name)) {
        fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
      }
      const resolved = await resolveProviderSecret(trx, vault, tenantId, {
        name,
        provider: id,
        tool: 'workspace',
        runId: run.id,
        projectId: run.project_id,
        taskId: run.task_id,
        memberId: run.created_by,
      })
      return resolved.value
    },
    http: httpFor(requests, failure, 4),
    failure,
  }
}

/**
 * The workspace of an offered run and the secrets its checkout commands get, or why the run cannot go to this
 * executor. Null for a run without a workspace. A refusal names the cause, never a value.
 */
export async function workspaceOffer(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  run: { id: string; project_id: string; task_id: string | null; created_by: string | null; workspace: unknown },
  dispatch: { features: readonly string[]; secure: boolean },
): Promise<{ spec: WorkspaceSpec; secrets: SecretEnv[] } | Refusal | null> {
  const workspace = run.workspace as JobWorkspace | null
  if (workspace === null) return null
  if (!dispatch.features.includes('workspace')) {
    return {
      failureClass: 'environment',
      summary: "the machine's executor predates workspaces (protocol feature workspace); update it",
    }
  }
  const linked = await trx
    .selectFrom('vcs_repos')
    .select('provider')
    .where('project_id', '=', run.project_id)
    .where('repo', '=', workspace.repo)
    .executeTakeFirst()
  if (!linked) {
    return { failureClass: 'environment', summary: `repository ${workspace.repo} is no longer linked to the project` }
  }
  const provider = findRepoReader(linked.provider)
  if (!provider?.read.checkout) {
    return { failureClass: 'environment', summary: `provider ${linked.provider} cannot check repositories out` }
  }
  if (!dispatch.secure) {
    const err = new DevRoundsError('DR373', { run: run.id, machine: 'this machine' })
    const { text, hint } = explain(err.code, err.data)
    return { failureClass: 'environment', summary: `${err.code} ${text} ${hint}` }
  }
  let checkout: Awaited<ReturnType<NonNullable<typeof provider.read.checkout>>>
  try {
    const io = await dispatchIo(trx, vault, tenantId, provider, run)
    checkout = await provider.read.checkout(io, workspace.repo, workspace.ref, run.id)
  } catch (err) {
    if (!(err instanceof DevRoundsError) || !['DR201', 'DR315', 'DR403', 'DR505', 'DR506'].includes(err.code)) throw err
    const failureClass = err.code === 'DR505' || err.code === 'DR506' ? 'infra' : 'environment'
    return { failureClass, summary: `${err.code} ${explain(err.code, err.data).text}` }
  }
  for (const secret of checkout.secretEnv) {
    vault.rememberMinted(run.id, { name: CREDENTIAL_MARKER, value: secret.value })
  }
  return {
    spec: {
      mirror: mirrorName(run.project_id, workspace.repo),
      init: checkout.init,
      stage: checkout.stage,
      fetch: checkout.fetch,
      store: checkout.store,
      checkout: checkout.checkout,
      remove: checkout.remove,
      keep: checkout.keep,
      write: checkout.write,
      scrub: checkout.scrub,
      env: checkout.env,
      secret_env: checkout.secretEnv.map((secret) => secret.name),
    },
    secrets: checkout.secretEnv.map((secret) => ({
      name: secret.name,
      secret: CREDENTIAL_MARKER,
      value: secret.value,
    })),
  }
}

/**
 * Records that the machine of a started run holds the mirror of its job's workspace (the fetch runs before the run's
 * process starts), for claim_run's warm placement and `machine show`. A run without a workspace records nothing.
 */
export async function recordWorkspace(trx: Trx, tenantId: string, runId: string): Promise<void> {
  const row = await trx
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.id', 'runs.job_id')
    .select(['runs.project_id', 'runs.machine_id', 'jobs.workspace'])
    .where('runs.id', '=', runId)
    .executeTakeFirstOrThrow()
  const workspace = row.workspace as JobWorkspace | null
  if (workspace === null || row.machine_id === null) return
  await trx
    .insertInto('workspaces')
    .values({
      tenant_id: tenantId,
      project_id: row.project_id,
      machine_id: row.machine_id,
      repo: workspace.repo,
      root: mirrorName(row.project_id, workspace.repo),
      last_fetch_at: sql<Date>`now()`,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'machine_id', 'project_id', 'repo']).doUpdateSet({ last_fetch_at: sql<Date>`now()` }),
    )
    .execute()
}

/** The mirrors a machine holds, newest fetch first (GET /machines/:name). */
export function machineWorkspaces(trx: Trx, machineId: string) {
  return trx
    .selectFrom('workspaces')
    .innerJoin('projects', 'projects.id', 'workspaces.project_id')
    .select([
      'projects.key as project',
      'workspaces.repo',
      'workspaces.root',
      'workspaces.last_fetch_at as lastFetchAt',
      'workspaces.bytes',
    ])
    .where('workspaces.machine_id', '=', machineId)
    .orderBy('workspaces.last_fetch_at', 'desc')
    .execute()
}
