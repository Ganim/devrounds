import type { HubIo, RepoBlob, RepoChange, RepoEntry, RepoReader } from '../../engines/hub/contract.ts'
import { apiBase } from './app.ts'
import { rest } from './rest.ts'
import { githubCheckout } from './workspace.ts'

// The code viewer's reads (P7 design §2.D 20) through the REST contents and pulls APIs, with the same credential as
// every other call (rest.ts: the App's installation token, else github-token). Read only: nothing here writes, and the
// caller streams the answer to the member without keeping it.

type Json = Record<string, unknown>

// One path segment at a time, so a `/` stays a separator and anything else is escaped.
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

const ENTRY_TYPE: Record<string, RepoEntry['type']> = {
  file: 'file',
  dir: 'dir',
  symlink: 'link',
  submodule: 'submodule',
}

const CHANGE_STATUS = new Set<RepoChange['status']>([
  'added',
  'modified',
  'removed',
  'renamed',
  'copied',
  'changed',
  'unchanged',
])

// GitHub's own sniff is the same: a NUL in the first 8000 bytes makes a file binary.
const BINARY_PROBE = 8000

async function defaultBranch(io: HubIo, repo: string): Promise<string> {
  const info = (await rest(io, repo, { method: 'GET', path: `/repos/${repo}` })) as Json
  if (typeof info.default_branch !== 'string' || info.default_branch === '')
    io.failure('no default_branch in the answer')
  return info.default_branch as string
}

async function list(io: HubIo, repo: string, ref: string, dir: string): Promise<RepoEntry[]> {
  const path = `/repos/${repo}/contents${dir === '' ? '' : `/${encodePath(dir)}`}?ref=${encodeURIComponent(ref)}`
  const answer = await rest(io, repo, { method: 'GET', path })
  if (!Array.isArray(answer)) return io.failure(`${dir || '/'} is a file, not a directory`)
  const entries = (answer as Json[]).flatMap((item): RepoEntry[] => {
    const type = ENTRY_TYPE[String(item.type)]
    if (type === undefined || typeof item.path !== 'string' || typeof item.name !== 'string') return []
    return [{ path: item.path, name: item.name, type, size: type === 'file' ? Number(item.size ?? 0) : null }]
  })
  return entries.sort((a, b) =>
    a.type === 'dir' && b.type !== 'dir' ? -1 : b.type === 'dir' && a.type !== 'dir' ? 1 : a.name.localeCompare(b.name),
  )
}

async function file(io: HubIo, repo: string, ref: string, path: string, maxBytes: number): Promise<RepoBlob> {
  const answer = await rest(io, repo, {
    method: 'GET',
    path: `/repos/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`,
  })
  if (Array.isArray(answer)) return io.failure(`${path} is a directory, not a file`)
  const item = answer as Json
  const size = Number(item.size ?? 0)
  const sha = String(item.sha ?? '')
  // A symlink answers with its target; the viewer shows the target as the file's text.
  if (item.type === 'symlink') return { path, size, sha, text: String(item.target ?? ''), withheld: null }
  if (item.type !== 'file') return io.failure(`${path} is a ${String(item.type)}, not a file`)
  // Over the cap, or over 1 MB where GitHub sends no content (`encoding: none`): never decoded, never sent on.
  if (size > maxBytes || item.encoding !== 'base64' || typeof item.content !== 'string') {
    return { path, size, sha, text: null, withheld: 'too-large' }
  }
  const bytes = Buffer.from(item.content, 'base64')
  if (bytes.subarray(0, BINARY_PROBE).includes(0)) return { path, size, sha, text: null, withheld: 'binary' }
  return { path, size, sha, text: bytes.toString('utf8'), withheld: null }
}

// 100 is the most GitHub sends per page.
const PAGE = 100

async function pullChanges(
  io: HubIo,
  repo: string,
  number: number,
  maxFiles: number,
): Promise<{ changes: RepoChange[]; truncated: boolean }> {
  const changes: RepoChange[] = []
  for (let page = 1; changes.length < maxFiles; page++) {
    const answer = await rest(io, repo, {
      method: 'GET',
      path: `/repos/${repo}/pulls/${number}/files?per_page=${PAGE}&page=${page}`,
    })
    const items = Array.isArray(answer) ? (answer as Json[]) : []
    for (const item of items) {
      const status = String(item.status) as RepoChange['status']
      changes.push({
        path: String(item.filename ?? ''),
        previousPath: typeof item.previous_filename === 'string' ? item.previous_filename : null,
        status: CHANGE_STATUS.has(status) ? status : 'changed',
        additions: Number(item.additions ?? 0),
        deletions: Number(item.deletions ?? 0),
        patch: typeof item.patch === 'string' ? item.patch : null,
      })
    }
    if (items.length < PAGE) return { changes: changes.slice(0, maxFiles), truncated: changes.length > maxFiles }
  }
  return { changes: changes.slice(0, maxFiles), truncated: true }
}

/** The web address beside the API: github.com for api.github.com, the server itself for Enterprise's `/api/v3`. */
function webBase(io: HubIo): string {
  const api = apiBase(io)
  if (/^https:\/\/api\.github\.com$/i.test(api)) return 'https://github.com'
  return api.replace(/\/api\/v3$/i, '')
}

function webUrl(io: HubIo, repo: string, ref: string, path?: string): string {
  const base = `${webBase(io)}/${repo}`
  return path ? `${base}/blob/${encodePath(ref)}/${encodePath(path)}` : `${base}/tree/${encodePath(ref)}`
}

export const githubRepoReader: RepoReader = { defaultBranch, list, file, pullChanges, webUrl, checkout: githubCheckout }
