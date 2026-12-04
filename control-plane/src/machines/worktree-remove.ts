import { execFile } from 'node:child_process'
import { readFile, rm, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

// Worktrees › Excluir (P5-T91): `devrounds worktree remove <path>` runs on the machine that holds the folder, as the
// worktree-delete job (roadmap/fixtures/job-types/worktree-delete.yaml), one run per folder so the Worktrees screen
// counts the cleanup's progress by its batch. Each folder is checked again right before it goes, as cx-env's cleanup
// does: the disk scan the screen grouped by is minutes old and has no git status.

const run = promisify(execFile)

// The run's exit code for a folder the checks kept: the job type classifies it check_red, so the screen lists it
// under "puladas" with this line as the reason.
export const SKIPPED_EXIT = 3

export type RemoveOptions = {
  // Mergeadas: the pull request's head commit. A commit after it means work the merge did not take, so the folder
  // stays; without commits after it the local branch goes too.
  prHead?: string
}

export type RemoveResult = { removed: true; branch: string | null } | { removed: false; reason: string }

const git = async (cwd: string, ...args: string[]) =>
  (await run('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 1 << 20 })).stdout.trim()

const skip = (reason: string): RemoveResult => ({ removed: false, reason })

// What the checks found: a reason to keep the folder, an orphan (git no longer knows it), or a linked worktree that may go.
type Inspection = { keep: string } | { orphan: true } | { keep: null; branch: string | null }

async function inspect(dir: string, o: RemoveOptions): Promise<Inspection> {
  const info = await stat(dir).catch(() => null)
  if (!info?.isDirectory()) return { keep: 'a pasta não existe mais' }
  const dotGit = join(dir, '.git')
  const dotGitInfo = await stat(dotGit).catch(() => null)
  // A main repository holds a .git directory; only linked worktrees (a .git file) or their leftovers ever go.
  if (dotGitInfo?.isDirectory()) return { keep: 'é a worktree principal do repositório' }
  if (!dotGitInfo) return { keep: 'não é uma worktree: a pasta não tem .git' }
  const gitdir = (await readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
  if (!gitdir) return { keep: 'o .git da pasta não aponta para um repositório' }
  // Órfã: git no longer knows the folder (its gitdir is gone), so there is no status to protect; the folder goes.
  if (!(await stat(resolve(dir, gitdir)).catch(() => null))) return { orphan: true }
  if ((await git(dir, 'status', '--porcelain')) !== '') return { keep: 'tem mudança não commitada' }
  const branch = (await git(dir, 'branch', '--show-current')) || null
  if (o.prHead) {
    const after = await git(dir, 'rev-list', '--count', `${o.prHead}..HEAD`).catch(() => null)
    if (after === null) return { keep: `o commit da PR ${o.prHead.slice(0, 7)} não está nesta worktree` }
    if (after !== '0') return { keep: `tem ${after} commit${after === '1' ? '' : 's'} depois da PR` }
  } else if ((await git(dir, 'log', '--oneline', '-n', '1', 'HEAD', '--not', '--remotes')) !== '') {
    return { keep: 'tem commit só local' }
  }
  return { keep: null, branch }
}

/**
 * The checks removeWorktree runs, without removing anything: why the folder stays, or null when it may go. The
 * post-merge sweep (worktree-sweep.ts) reads them before it cleans the lane, which must not happen for a kept folder.
 */
export async function keepReason(path: string, o: RemoveOptions = {}): Promise<string | null> {
  const found = await inspect(resolve(path), o)
  return 'orphan' in found ? null : found.keep
}

/** Removes the linked worktree or orphan lane folder at `path` unless a check keeps it (see RemoveResult). */
export async function removeWorktree(path: string, o: RemoveOptions = {}): Promise<RemoveResult> {
  const dir = resolve(path)
  const found = await inspect(dir, o)
  if ('orphan' in found) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    return { removed: true, branch: null }
  }
  if (found.keep !== null) return skip(found.keep)
  const { branch } = found
  const common = resolve(dir, await git(dir, 'rev-parse', '--git-common-dir'))
  // The main worktree is the common dir's parent; git runs from there, never from the folder it removes.
  const main = resolve(common, '..')
  // --force only after the checks above: git refuses folders with ignored files (node_modules) without it.
  await git(main, 'worktree', 'remove', '--force', dir)
  if (o.prHead && branch) await git(main, 'branch', '-D', branch)
  return { removed: true, branch: o.prHead ? branch : null }
}
