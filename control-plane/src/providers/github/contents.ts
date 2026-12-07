import type { HubIo, RepoFile, RepoWriter } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'
import { apiBase, apiHeaders } from './app.ts'
import { repoToken } from './rest.ts'

// The App's only writes to a repository (P7 design §2.A 5, §2.B 9), through the Git Data and Contents APIs. It may
// write in two places and nowhere else: the first commit of an empty repository, and branches named `devrounds/*`.
// Both guards live in this file, in front of every write request, so no caller can widen them; contents.test.ts
// proves a refused write sends no request. The App has `contents: write` only for this (app.ts APP_PERMISSIONS);
// branch protection on the default branch still blocks a merge without review.

// What a branch of ours may be called: `devrounds/` and then path-safe words, never `..` or an empty segment.
const BRANCH = /^devrounds\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

/** True when `branch` is one the App may write: `devrounds/...` with path-safe segments and no `..`. */
export function isOurBranch(branch: string): boolean {
  return BRANCH.test(branch) && !branch.includes('..') && !branch.endsWith('.lock') && !branch.endsWith('/')
}

type Json = Record<string, unknown>

async function call(io: HubIo, repo: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: Json) {
  const answer = await io.http({
    method,
    url: `${apiBase(io)}/repos/${repo}${path}`,
    headers: apiHeaders(await repoToken(io, repo)),
    ...(body === undefined ? {} : { body }),
  })
  return answer
}

async function ok(io: HubIo, repo: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: Json) {
  const answer = await call(io, repo, method, path, body)
  if (answer.status >= 400) io.failure(`${method} ${path.split('?')[0]}: ${statusReason(answer.status, answer.body)}`)
  return (answer.body ?? {}) as Json
}

const text = (value: unknown, what: string, io: HubIo): string => {
  if (typeof value !== 'string' || value === '') io.failure(`no ${what} in the answer`)
  return value as string
}

// A path the tree may carry: relative, forward slashes, no `.` or `..` segment.
function checkPaths(io: HubIo, files: RepoFile[]) {
  if (files.length === 0) io.failure('no files to commit')
  for (const file of files) {
    const segments = file.path.split('/')
    if (file.path === '' || file.path.startsWith('/') || segments.some((s) => s === '' || s === '.' || s === '..')) {
      io.failure(`file path ${JSON.stringify(file.path)} is not a relative path`)
    }
  }
}

/** True when the repository has no commit: GitHub answers 409 to a commit listing of an empty one. */
async function isEmpty(io: HubIo, repo: string): Promise<boolean> {
  const answer = await call(io, repo, 'GET', '/commits?per_page=1')
  if (answer.status === 409) return true
  if (answer.status >= 400) io.failure(`commits of ${repo}: ${statusReason(answer.status, answer.body)}`)
  return false
}

async function createInitialCommit(io: HubIo, repo: string, files: RepoFile[], message: string): Promise<string> {
  checkPaths(io, files)
  const info = await ok(io, repo, 'GET', '')
  const branch = text(info.default_branch, 'default_branch', io)
  // The guard: nothing is written unless the repository has no commit at all.
  if (!(await isEmpty(io, repo))) return io.failure(`${repo} is not empty; the App writes only to an empty repository`)
  // The Git Data API refuses an empty repository, so the first commit is made by the Contents API with one file...
  const first = files[0] as RepoFile
  await ok(io, repo, 'PUT', `/contents/${first.path.split('/').map(encodeURIComponent).join('/')}`, {
    message,
    branch,
    content: Buffer.from(first.content, 'utf8').toString('base64'),
  })
  // ...and replaced by one commit with the whole tree and no parent, so the history is a single commit. The ref
  // update is forced because the one-file commit is the repository's only history, made a moment ago by this call.
  const tree = await ok(io, repo, 'POST', '/git/trees', {
    tree: files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })),
  })
  const commit = await ok(io, repo, 'POST', '/git/commits', {
    message,
    tree: text(tree.sha, 'tree sha', io),
    parents: [],
  })
  const sha = text(commit.sha, 'commit sha', io)
  await ok(io, repo, 'PATCH', `/git/refs/heads/${branch}`, { sha, force: true })
  return sha
}

async function commitFiles(
  io: HubIo,
  repo: string,
  branch: string,
  files: RepoFile[],
  message: string,
): Promise<string> {
  if (!isOurBranch(branch)) return io.failure(`${branch} is not a devrounds/* branch; the App writes only to those`)
  checkPaths(io, files)
  const info = await ok(io, repo, 'GET', '')
  const base = text(info.default_branch, 'default_branch', io)
  const head = await ok(io, repo, 'GET', `/git/ref/heads/${base}`)
  const headSha = text((head.object as Json | undefined)?.sha, 'ref sha', io)
  const parent = await ok(io, repo, 'GET', `/git/commits/${headSha}`)
  const tree = await ok(io, repo, 'POST', '/git/trees', {
    base_tree: text((parent.tree as Json | undefined)?.sha, 'base tree sha', io),
    tree: files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })),
  })
  const commit = await ok(io, repo, 'POST', '/git/commits', {
    message,
    tree: text(tree.sha, 'tree sha', io),
    parents: [headSha],
  })
  const sha = text(commit.sha, 'commit sha', io)
  const created = await call(io, repo, 'POST', '/git/refs', { ref: `refs/heads/${branch}`, sha })
  // 422 is "Reference already exists": the branch of an earlier proposal moves to the new commit, never backwards
  // past our own history (not forced).
  if (created.status === 422) await ok(io, repo, 'PATCH', `/git/refs/heads/${branch}`, { sha })
  else if (created.status >= 400) io.failure(`new branch ${branch}: ${statusReason(created.status, created.body)}`)
  return sha
}

async function listTree(io: HubIo, repo: string): Promise<string[]> {
  const info = await ok(io, repo, 'GET', '')
  const base = text(info.default_branch, 'default_branch', io)
  const tree = await ok(io, repo, 'GET', `/git/trees/${encodeURIComponent(base)}?recursive=1`)
  // A truncated listing would miss files, and a module's overwrite check must not pass on a partial one.
  if (tree.truncated === true) io.failure(`the file listing of ${repo} is too large to check`)
  const entries = (tree.tree ?? []) as { path?: unknown; type?: unknown }[]
  return entries.filter((e) => e.type === 'blob' && typeof e.path === 'string').map((e) => e.path as string)
}

async function openPullRequest(
  io: HubIo,
  repo: string,
  branch: string,
  title: string,
  body: string,
): Promise<{ number: number; url: string }> {
  if (!isOurBranch(branch)) return io.failure(`${branch} is not a devrounds/* branch; the App writes only to those`)
  const info = await ok(io, repo, 'GET', '')
  const base = text(info.default_branch, 'default_branch', io)
  const owner = repo.split('/')[0] as string
  const made = await call(io, repo, 'POST', '/pulls', { title, head: branch, base, body })
  if (made.status === 422) {
    // 422 is also "a pull request already exists for this branch": a repeated proposal reuses the open one.
    const open = (await ok(
      io,
      repo,
      'GET',
      `/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    )) as unknown
    const first = (Array.isArray(open) ? open[0] : undefined) as Json | undefined
    if (first === undefined) return io.failure(`pull request for ${branch}: ${statusReason(made.status, made.body)}`)
    return { number: Number(first.number), url: text(first.html_url, 'pull request url', io) }
  }
  if (made.status >= 400) io.failure(`POST /pulls: ${statusReason(made.status, made.body)}`)
  const pull = (made.body ?? {}) as Json
  return { number: Number(pull.number), url: text(pull.html_url, 'pull request url', io) }
}

export const githubRepoWriter: RepoWriter = { isEmpty, createInitialCommit, commitFiles, listTree, openPullRequest }
