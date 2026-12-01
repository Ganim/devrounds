import { open, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { MAX_ARTIFACT_BYTES } from '../engines/storage/tool.ts'

// Which files artifact_put may read on the machine. The hub runs as the machine's user, so it can read whatever that
// user can: DevRounds' own state (the CLI config and its token, the server's KEK and app password, the executor's
// pairing and the hub's token), SSH keys, browser profiles. An upload is how such a file would leave the machine, and
// as `unlisted` it would be public, so the hub reads only:
// - files under the calling run's working directory (the control plane says which, GET /api/artifacts/workspace) or
//   under the machine's artifact directory (ARTIFACT_DIR, for tools that write outside the worktree);
//   neither root counts when it is itself a link or junction (see realRoot);
// - by their real path, so a symlink or junction inside the workspace that points out of it is refused;
// - never under the DevRounds home (~/.devrounds: config, KEK, logs, stored artifacts) or the executor's home, even
//   when the workspace contains them;
// - at most MAX_ARTIFACT_BYTES, read through the handle that was checked, so a file swapped after the check is caught.

/** Where a tool may leave files for artifact_put outside the run's working directory. */
export const ARTIFACT_DIR = join(tmpdir(), 'devrounds-artifacts')

/** The directories no artifact is read from, whatever the workspace. */
export function deniedDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [join(homedir(), '.devrounds'), ...(env.DEVROUNDS_EXECUTOR_HOME ? [env.DEVROUNDS_EXECUTOR_HOME] : [])]
}

// Windows paths compare without case; realpath gives each the case on disk, but a root named by config may differ.
const fold = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)

/** True when `path` is `dir` itself or below it; both real paths. */
function within(dir: string, path: string): boolean {
  const rel = relative(fold(dir), fold(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** The real path of `dir`, or null when it does not exist (an artifact directory nothing has written to yet). */
async function realDir(dir: string): Promise<string | null> {
  try {
    return await realpath(dir)
  } catch {
    return null
  }
}

// An allowed root that is itself a link or junction counts as missing. ARTIFACT_DIR sits in the user's temp directory,
// and an agent runs as that same user, so it could make the directory a junction to the user's home and upload
// ~/.ssh through it. The root's resolved path must be its own place in its (resolved) parent: one resolution decides,
// so a link swapped in between a separate lstat and the realpath cannot slip through.
async function realRoot(dir: string): Promise<string | null> {
  const [real, parent] = await Promise.all([realDir(dir), realDir(dirname(dir))])
  if (real === null || parent === null) return null
  return fold(real) === fold(join(parent, basename(dir))) ? real : null
}

export type ArtifactRead = { ok: true; bytes: Buffer } | { ok: false; reason: string }

/**
 * The bytes of `path` when it is a file artifact_put may upload (see above), or why not: a reason for DR101 at
 * /args/path. `allowed` are the run's working directory and the artifact directories; `denied` win over them.
 */
export async function readArtifactFile(path: string, allowed: string[], denied: string[]): Promise<ArtifactRead> {
  if (!isAbsolute(path)) return { ok: false, reason: 'must be an absolute path on this machine' }
  let real: string
  try {
    real = await realpath(path)
  } catch (err) {
    return { ok: false, reason: `cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})` }
  }
  const roots = (await Promise.all(allowed.map(realRoot))).filter((dir) => dir !== null)
  if (!roots.some((root) => within(root, real))) {
    return { ok: false, reason: "is outside the run's working directory and the artifact directory" }
  }
  const blocked = (await Promise.all(denied.map(realDir))).filter((dir) => dir !== null)
  if (blocked.some((dir) => within(dir, real))) {
    return { ok: false, reason: "is in DevRounds' own directory, which holds its keys and tokens" }
  }
  const handle = await open(real, 'r').catch((err: NodeJS.ErrnoException) => err)
  if (handle instanceof Error) return { ok: false, reason: `cannot be read (${handle.code ?? 'error'})` }
  try {
    const [opened, checked] = await Promise.all([handle.stat(), stat(real)])
    if (!opened.isFile()) return { ok: false, reason: 'is not a file' }
    // A hard link inside the workspace has a real path there but is the same file as one outside it (a key under
    // ~/.ssh, say), and path checks cannot tell. Screenshots and traces a tool writes have one name.
    if (opened.nlink > 1) return { ok: false, reason: 'has more than one name (a hard link)' }
    if (opened.ino !== checked.ino || opened.dev !== checked.dev) {
      return { ok: false, reason: 'changed while it was being checked' }
    }
    if (opened.size > MAX_ARTIFACT_BYTES) return { ok: false, reason: `is larger than ${MAX_ARTIFACT_BYTES} bytes` }
    const bytes = await handle.readFile()
    if (bytes.length > MAX_ARTIFACT_BYTES) return { ok: false, reason: `is larger than ${MAX_ARTIFACT_BYTES} bytes` }
    return { ok: true, bytes }
  } finally {
    await handle.close()
  }
}
