import type { RepoBlob, RepoChange, RepoEntry } from '../engines/hub/contract.ts'
import { findRepoReader } from '../engines/registry.ts'
import { type ArtifactView, listArtifacts } from '../engines/storage/artifacts.ts'
import { intakeIo } from '../engines/webhooks/io.ts'
import { DevRoundsError, fail } from '../errors/error.ts'
import { type Ctx, findProject, findTask, run } from '../planning/resolve.ts'
import type { Vault } from '../secrets/vault.ts'

// The web's code viewer (P7-T04, P7 design §2.D 20-21). A scoped exception to "the control plane never reads the
// repository": it reads committed files through the project's code host provider, on a member's request, and hands
// them straight to the response. Nothing read here is written to a table, a file or a log, and nothing reaches a model;
// the routes send it `Cache-Control: private, no-store` (api/code-routes.ts), and code.test.ts proves both.

// Larger files answer with the host's page instead of their text (§2.D 20).
export const MAX_FILE_BYTES = 1024 * 1024
// A pull request's changed files shown per pull request; the host's compare page has the rest.
export const MAX_PULL_FILES = 300

export type CodeRepo = { provider: string; repo: string }
export type CodeTree = CodeRepo & { ref: string; path: string; entries: RepoEntry[]; webUrl: string }
export type CodeFile = CodeRepo & { ref: string; webUrl: string } & RepoBlob
export type PullChanges = {
  repo: string
  number: number
  title: string | null
  state: string
  url: string | null
  changes: RepoChange[]
  truncated: boolean
  // Why the files could not be read (the provider is off, the App lost the repository); the rest still shows.
  error: string | null
}
export type TaskChanges = { task: string; patches: ArtifactView[]; pulls: PullChanges[] }

export type CodeQuery = { repo?: string; ref?: string; path?: string }

const hasControl = (text: string) => [...text].some((c) => c.charCodeAt(0) < 0x20 || c === '\x7f')

// A relative path with `/` separators: no leading `/`, no empty, `.` or `..` segment, nothing a URL could escape with.
function checkPath(path: string, field: string): string {
  if (path === '') return path
  const segments = path.split('/')
  if (
    path.startsWith('/') ||
    segments.some((s) => s === '' || s === '.' || s === '..') ||
    path.includes('\\') ||
    hasControl(path)
  ) {
    fail('DR101', { path: `/${field}`, reason: 'is not a relative path inside the repository' })
  }
  return path
}

// A branch, tag or commit as git allows it, minus what would change the request: no `..`, spaces or control characters.
function checkRef(ref: string): string {
  if (ref.includes('..') || /[\s~^:?*[\\]/.test(ref) || hasControl(ref) || ref.startsWith('/') || ref.endsWith('/')) {
    fail('DR101', { path: '/ref', reason: 'is not a branch, tag or commit name' })
  }
  return ref
}

/** The repositories linked to the project (vcs_repos), each through the provider that delivers its events. */
export function codeRepos(ctx: Ctx, projectKey: string): Promise<{ repos: CodeRepo[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('vcs_repos')
      .select(['provider', 'repo'])
      .where('project_id', '=', project.id)
      .orderBy('repo')
      .execute()
    return { repos: rows.map((row) => ({ provider: row.provider, repo: row.repo })) }
  })
}

// The repository asked for, or the project's only one; DR201 for one the project does not have, so a member reads
// only repositories linked to a project of their own tenant.
async function pickRepo(ctx: Ctx, projectKey: string, wanted: string | undefined): Promise<CodeRepo> {
  const { repos } = await codeRepos(ctx, projectKey)
  if (wanted === undefined) {
    if (repos.length === 1) return repos[0] as CodeRepo
    if (repos.length === 0) return fail('DR201', { kind: 'repository', key: `linked to project ${projectKey}` })
    return fail('DR101', { path: '/repo', reason: `is required: one of ${repos.map((r) => r.repo).join(', ')}` })
  }
  return repos.find((r) => r.repo === wanted) ?? fail('DR201', { kind: 'repository', key: wanted })
}

async function readerFor(ctx: Ctx, vault: Vault, repo: CodeRepo, maxRequests: number) {
  const provider =
    findRepoReader(repo.provider) ?? fail('DR315', { provider: repo.provider, reason: 'it cannot read repositories' })
  const { io } = await intakeIo(ctx.db, vault, ctx.tenantId, provider, 'code-viewer', maxRequests)
  return { read: provider.read, io }
}

/** One directory of a project's repository at `ref` (the default branch when absent). */
export async function codeTree(ctx: Ctx, vault: Vault, projectKey: string, query: CodeQuery): Promise<CodeTree> {
  const path = checkPath(query.path ?? '', 'path')
  const repo = await pickRepo(ctx, projectKey, query.repo)
  const { read, io } = await readerFor(ctx, vault, repo, 4)
  const ref = query.ref ? checkRef(query.ref) : await read.defaultBranch(io, repo.repo)
  const entries = await read.list(io, repo.repo, ref, path)
  return { ...repo, ref, path, entries, webUrl: read.webUrl(io, repo.repo, ref, path || undefined) }
}

/** One committed file; its text only up to MAX_FILE_BYTES, else the host's page to open it in. */
export async function codeFile(ctx: Ctx, vault: Vault, projectKey: string, query: CodeQuery): Promise<CodeFile> {
  const path = checkPath(query.path ?? '', 'path')
  if (path === '') fail('DR101', { path: '/path', reason: 'is required' })
  const repo = await pickRepo(ctx, projectKey, query.repo)
  const { read, io } = await readerFor(ctx, vault, repo, 4)
  const ref = query.ref ? checkRef(query.ref) : await read.defaultBranch(io, repo.repo)
  const blob = await read.file(io, repo.repo, ref, path, MAX_FILE_BYTES)
  return { ...repo, ref, webUrl: read.webUrl(io, repo.repo, ref, path), ...blob }
}

/**
 * What a task changed (§2.D 21): the patch each of its runs captured (P7-T06 artifacts, read through the artifact
 * route) and the files of each of its pull requests, read from the host now. A pull request whose files cannot be read
 * keeps its row with the reason, so one lost repository does not hide the others.
 */
export async function taskChanges(ctx: Ctx, vault: Vault, projectKey: string, taskKey: string): Promise<TaskChanges> {
  const pulls = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey)
    return trx
      .selectFrom('pull_requests')
      .select(['provider', 'repo', 'number', 'title', 'state', 'url'])
      .where('project_id', '=', project.id)
      .where('task_id', '=', task.id)
      .orderBy('number', 'desc')
      .limit(10)
      .execute()
  })
  const patches = await listArtifacts(ctx, projectKey, { task: taskKey, kind: 'patch', limit: 50 })
  const read = await Promise.all(
    pulls.map(async (pull): Promise<PullChanges> => {
      const base = { repo: pull.repo, number: pull.number, title: pull.title, state: pull.state, url: pull.url }
      try {
        const { read, io } = await readerFor(ctx, vault, pull, 2 + Math.ceil(MAX_PULL_FILES / 100))
        const { changes, truncated } = await read.pullChanges(io, pull.repo, pull.number, MAX_PULL_FILES)
        return { ...base, changes, truncated, error: null }
      } catch (err) {
        if (!(err instanceof DevRoundsError)) throw err
        const reason = (err.data as { reason?: unknown } | undefined)?.reason
        return { ...base, changes: [], truncated: false, error: typeof reason === 'string' ? reason : err.code }
      }
    }),
  )
  return { task: taskKey, patches, pulls: read }
}
