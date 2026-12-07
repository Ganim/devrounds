import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fail } from '../errors/error.ts'
import { normalizeCwd } from '../gates/file.ts'
import { keepReason, type RemoveOptions, removeWorktree } from './worktree-remove.ts'

// Post-merge sweep (P5-T123, cx-env src/ui/worktree-sweep.ts): `devrounds worktree sweep`, run on the machine by the
// worktree-sweep job type on a schedule from the repository's main checkout. A worktree whose branch has a merged pull
// request loses its devlanes lane first, then its folder (and local branch), then the pass drops the lane databases no
// lane owns any more. The order is cx-env's: removing the folder first leaves `lane clean` without the project file, so
// devlanes skips the teardown and the lane's databases leak.
//
// Kept, as on the Worktrees screen and in cx-env: the main checkout, a detached HEAD, a branch whose pull request is
// still open, a work slot's folder (slots/machine.ts owns its lane and template), a folder with a live run or session,
// a lane with a unit up or lane 0, and worktree-remove.ts's checks (uncommitted change, commits after the PR's head).
// Every destructive step reads its condition again right before it acts.
//
// Destructive only while `~/.devrounds/worktree-sweep-on` exists on the machine; without it the run prints what it
// would do. The file is the machine owner's switch, so a schedule set by any member never deletes on its own.

export const SWEEP_OPT_IN = 'worktree-sweep-on'

/** `lane clean` on a lane the devlanes daemon has not seen started from a shell since its restart: no teardown ran. */
const TEARDOWN_SKIPPED = /skipped lane\.clean tasks and teardown/
const CLEAN_TIMEOUT_MS = 15 * 60_000
const QUICK_TIMEOUT_MS = 2 * 60_000
/** Unit states with nothing running (devlanes); any other state, or a failed unit with a pid, means the lane is live. */
const DORMANT_STATES = new Set(['idle', 'stopped', 'exited', 'failed', 'external'])

export type SweepExec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; out: string }>

const execDefault: SweepExec = (cmd, args, opts) =>
  new Promise((done) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        windowsHide: true,
        timeout: opts.timeoutMs,
        maxBuffer: 32 << 20,
        env: { ...process.env, DEVLANES_NO_UI: '1' },
      },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === 'number' ? err.code : -1
        done({ code, stdout, out: stderr === '' ? stdout : `${stdout}\n${stderr}` })
      },
    )
  })

export type Lane = { reference: string; project: string; index: number; path: string; live: string[] }

/** `devlanes lane ls --json`: each lane with its project, index, worktree and the units still up. Null when unreadable. */
export function parseLanes(json: string): Lane[] | null {
  let doc: unknown
  try {
    doc = JSON.parse(json)
  } catch {
    return null
  }
  const items = doc !== null && typeof doc === 'object' ? (doc as { items?: unknown }).items : undefined
  if (!Array.isArray(items)) return null
  const out: Lane[] = []
  for (const raw of items as Record<string, unknown>[]) {
    if (typeof raw.reference !== 'string' || typeof raw.index !== 'number') continue
    const units = Array.isArray(raw.units) ? (raw.units as Record<string, unknown>[]) : []
    const live = units
      // A stopped unit keeps its last pid in the listing; a pid counts only for a failed one, which keeps its port.
      .filter(
        (u) =>
          typeof u.state !== 'string' ||
          !DORMANT_STATES.has(u.state) ||
          (u.state === 'failed' && typeof u.pid === 'number'),
      )
      .map((u) => `${String(u.name)}:${String(u.state)}`)
    out.push({
      reference: raw.reference,
      project: typeof raw.project === 'string' ? raw.project : '',
      index: raw.index,
      path: typeof raw.path === 'string' ? raw.path : '',
      live,
    })
  }
  return out
}

export type GitWorktree = { path: string; branch: string | null; main: boolean }

/** `git worktree list --porcelain`: the first entry is the main checkout; `branch` is null on a detached HEAD. */
export function parseWorktreeList(porcelain: string): GitWorktree[] {
  return porcelain
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .filter((lines) => lines[0]?.startsWith('worktree '))
    .map((lines, n) => ({
      path: resolve(lines[0].slice('worktree '.length)),
      branch: lines.find((l) => l.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null,
      main: n === 0,
    }))
}

export type PullRef = { number: number; state: string; headRef: string | null; headSha: string | null }

export type SweepCandidate = {
  path: string
  name: string
  branch: string
  pr: number
  prHead: string
  lane: string | null
  // Why the sweep leaves it alone; null: it goes (or would go, without the switch).
  skip: string | null
  outcome?: string
}

// An open pull request of the branch wins over a merged one: the branch is still being worked on.
const PR_RANK: Record<string, number> = { open: 0, merged: 1, closed: 2 }

/**
 * The merged worktrees and why the sweep keeps some, from what the pass read. `inUse` and `slots` are normalizeCwd
 * keys; `under`, when set, limits the sweep to worktrees inside that folder.
 */
export function sweepCandidates(input: {
  worktrees: readonly GitWorktree[]
  pulls: readonly PullRef[]
  lanes: readonly Lane[]
  inUse: ReadonlySet<string>
  slots: ReadonlySet<string>
  under: string | null
}): SweepCandidate[] {
  const byBranch = new Map<string, PullRef>()
  for (const p of [...input.pulls].sort((a, b) => (PR_RANK[a.state] ?? 3) - (PR_RANK[b.state] ?? 3)))
    if (p.headRef && !byBranch.has(p.headRef)) byBranch.set(p.headRef, p)
  const under = input.under === null ? null : `${normalizeCwd(resolve(input.under))}\\`
  const out: SweepCandidate[] = []
  for (const w of input.worktrees) {
    if (w.main || w.branch === null) continue
    const key = normalizeCwd(w.path)
    if (under !== null && !`${key}\\`.startsWith(under)) continue
    const pr = byBranch.get(w.branch)
    if (pr?.state !== 'merged' || !pr.headSha) continue
    const lane = input.lanes.find((l) => l.path !== '' && normalizeCwd(l.path) === key) ?? null
    let skip: string | null = null
    if (input.slots.has(key)) skip = 'é a pasta de um slot de trabalho'
    else if (input.inUse.has(key)) skip = 'tem run ou sessão rodando nela'
    else if (lane?.index === 0) skip = 'lane 0'
    else if (lane && lane.live.length > 0) skip = `lane ${lane.reference} de pé: ${lane.live.slice(0, 4).join(', ')}`
    out.push({
      path: w.path,
      name: basename(w.path),
      branch: w.branch,
      pr: pr.number,
      prHead: pr.headSha,
      lane: lane?.reference ?? null,
      skip,
    })
  }
  return out
}

/**
 * Lane databases no lane owns, by name only: `<prefix>lane<N>`, `_test` and `_tpl` (a work slot's template) whose N is
 * no lane of the project. A lane that takes that index again must start from an empty database, not a removed
 * worktree's. Anything else, the main dev database above all, never matches.
 */
export function orphanDatabases(names: readonly string[], prefix: string, laneIndices: ReadonlySet<number>) {
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}lane([1-9]\\d*)(_test|_tpl)?$`)
  return names.flatMap((name) => {
    const index = Number(pattern.exec(name)?.[1] ?? Number.NaN)
    return Number.isFinite(index) && !laneIndices.has(index)
      ? [{ name, index, why: `a lane ${index} não existe mais` }]
      : []
  })
}

export type SweepDb = { container: string; user: string; prefix: string }

export type SweepReport = {
  apply: boolean
  candidates: SweepCandidate[]
  orphanDbs: { name: string; why: string; outcome?: string }[]
}

export type SweepOptions = {
  // The repository's main checkout or any of its worktrees: the job's cwd.
  cwd: string
  under: string | null
  db: SweepDb | null
  // Read from the control plane by the CLI: the project's pull requests, the cwd keys with a live run, the slots' folders.
  pulls: readonly PullRef[]
  inUse: ReadonlySet<string>
  slots: ReadonlySet<string>
  // Forces the preview even with the switch on.
  dryRun?: boolean
  home?: string
  exec?: SweepExec
  log?: (line: string) => void
}

/** Whether the machine owner switched the destructive sweep on (`~/.devrounds/worktree-sweep-on`). */
export async function sweepSwitchOn(home = join(homedir(), '.devrounds')): Promise<boolean> {
  return access(join(home, SWEEP_OPT_IN)).then(
    () => true,
    () => false,
  )
}

/** One pass; throws when git or devlanes cannot be read, so nothing is swept on a partial reading. */
export async function sweepWorktrees(o: SweepOptions): Promise<SweepReport> {
  const exec = o.exec ?? execDefault
  const log = o.log ?? (() => {})
  const apply = o.dryRun !== true && (await sweepSwitchOn(o.home))
  const list = await exec('git', ['-C', o.cwd, 'worktree', 'list', '--porcelain'], {
    cwd: o.cwd,
    timeoutMs: QUICK_TIMEOUT_MS,
  })
  if (list.code !== 0) fail('DR561', { what: 'git worktree list', reason: `exit ${list.code}: ${firstLine(list.out)}` })
  const worktrees = parseWorktreeList(list.stdout)
  const main = worktrees.find((w) => w.main)
  if (!main) fail('DR561', { what: 'git worktree list', reason: `${o.cwd} lists no worktree` })
  const lanesNow = async () => {
    const r = await exec('devlanes', ['lane', 'ls', '--json'], { cwd: main.path, timeoutMs: QUICK_TIMEOUT_MS })
    return r.code === 0 ? parseLanes(r.stdout) : null
  }
  const lanes = await lanesNow()
  if (lanes === null) fail('DR561', { what: 'devlanes lane ls --json', reason: 'no lane listing' })

  const candidates = sweepCandidates({
    worktrees,
    pulls: o.pulls,
    lanes,
    inUse: o.inUse,
    slots: o.slots,
    under: o.under,
  })
  for (const c of candidates) if (c.skip === null) c.skip = await keepReason(c.path, { prHead: c.prHead })
  const report: SweepReport = { apply, candidates, orphanDbs: [] }

  if (apply) for (const c of candidates) if (c.skip === null) c.outcome = await sweepOne(c, exec, lanesNow, log)
  // After the cleans: a clean whose teardown devlanes skipped leaves its databases to this step.
  if (o.db) report.orphanDbs = await sweepDatabases(o.db, main.path, apply, exec, lanesNow)
  return report
}

export type LaneRemoval =
  | { removed: true; branch: string | null; lane: string | null }
  | { removed: false; reason: string }

/**
 * Removes a worktree the way cx-env does (worktrees.ts): its devlanes lane first, from inside the folder, then the
 * folder. Removing the folder alone leaks the lane and its databases, because `lane clean` needs the folder's
 * devlanes.yaml. The sweep (`keepLive`) also keeps a lane with a unit up; a person who clicked Excluir has said the
 * lane may go, and `lane clean` stops its units. The checks run again first, so a kept folder keeps its lane too.
 */
export async function removeWithLane(
  path: string,
  o: RemoveOptions,
  io: { exec?: SweepExec; log?: (line: string) => void; lanesNow?: () => Promise<Lane[] | null>; keepLive: boolean },
): Promise<LaneRemoval> {
  const exec = io.exec ?? execDefault
  const log = io.log ?? (() => {})
  const dir = resolve(path)
  const keep = await keepReason(dir, o)
  if (keep !== null) return { removed: false, reason: keep }
  // An unreadable listing keeps the folder: removing it without knowing its lane is the leak this function prevents.
  const lanes = await (
    io.lanesNow ??
    (async () => {
      const r = await exec('devlanes', ['lane', 'ls', '--json'], { cwd: dir, timeoutMs: QUICK_TIMEOUT_MS })
      return r.code === 0 ? parseLanes(r.stdout) : null
    })
  )()
  if (lanes === null) return { removed: false, reason: 'devlanes lane ls não respondeu: a lane não pôde ser conferida' }
  const lane = lanes.find((l) => l.path !== '' && normalizeCwd(l.path) === normalizeCwd(dir))
  if (lane && io.keepLive && lane.live.length > 0)
    return { removed: false, reason: `lane ${lane.reference} de pé: ${lane.live.slice(0, 4).join(', ')}` }
  if (lane && lane.index > 0) {
    // From the worktree, while its devlanes.yaml is still there: devlanes reads the teardown from it.
    const clean = await exec('devlanes', ['lane', 'clean', lane.reference, '--yes', '--output', 'agent'], {
      cwd: dir,
      timeoutMs: CLEAN_TIMEOUT_MS,
    })
    log(`${basename(dir)}: devlanes lane clean ${lane.reference} exit ${clean.code}: ${firstLine(clean.out)}`)
    // The folder stays when the clean fails, so the next pass can clean the lane from it.
    if (clean.code !== 0 && !TEARDOWN_SKIPPED.test(clean.out))
      return { removed: false, reason: `devlanes lane clean ${lane.reference} falhou` }
  }
  const removed = await removeWorktree(dir, o)
  return removed.removed ? { ...removed, lane: lane?.reference ?? null } : removed
}

async function sweepOne(
  c: SweepCandidate,
  exec: SweepExec,
  lanesNow: () => Promise<Lane[] | null>,
  log: (line: string) => void,
): Promise<string> {
  const r = await removeWithLane(c.path, { prHead: c.prHead }, { exec, lanesNow, log, keepLive: true })
  if (!r.removed) return `pulada: ${r.reason}`
  return `${r.lane ? `lane ${r.lane} limpa, ` : ''}apagada${r.branch ? ` com a branch ${r.branch}` : ''}`
}

async function sweepDatabases(
  db: SweepDb,
  mainPath: string,
  apply: boolean,
  exec: SweepExec,
  lanesNow: () => Promise<Lane[] | null>,
): Promise<SweepReport['orphanDbs']> {
  const indices = async () => {
    const lanes = await lanesNow()
    if (lanes === null) return null
    // The project is the main checkout's lane's: lane numbers are per devlanes project.
    const project = lanes.find((l) => l.path !== '' && normalizeCwd(l.path) === normalizeCwd(mainPath))?.project
    return project === undefined ? null : new Set(lanes.filter((l) => l.project === project).map((l) => l.index))
  }
  const known = await indices()
  if (known === null) fail('DR561', { what: 'devlanes lane ls --json', reason: `no lane of ${mainPath}` })
  // `psql -l` lists the databases with no query of ours; the name is the first field.
  const listing = await exec('docker', ['exec', db.container, 'psql', '-U', db.user, '-At', '-l'], {
    cwd: mainPath,
    timeoutMs: QUICK_TIMEOUT_MS,
  })
  if (listing.code !== 0)
    fail('DR561', { what: `psql -l in ${db.container}`, reason: `exit ${listing.code}: ${firstLine(listing.out)}` })
  const names = listing.stdout
    .split(/\r?\n/)
    .map((l) => l.split('|')[0].trim())
    .filter(Boolean)
  const orphans = orphanDatabases(names, db.prefix, known)
  const out: SweepReport['orphanDbs'] = []
  for (const orphan of orphans) {
    const row: SweepReport['orphanDbs'][number] = { name: orphan.name, why: orphan.why }
    out.push(row)
    if (!apply) continue
    // Read again right before each drop: a lane created meanwhile may have taken that index back.
    const now = await indices()
    if (now === null || now.has(orphan.index)) {
      row.outcome = now === null ? 'mantido: lista de lanes ilegível' : `mantido: a lane ${orphan.index} existe de novo`
    } else {
      const drop = await exec(
        'docker',
        ['exec', db.container, 'dropdb', '--if-exists', '--force', '-U', db.user, orphan.name],
        {
          cwd: mainPath,
          timeoutMs: QUICK_TIMEOUT_MS,
        },
      )
      row.outcome = drop.code === 0 ? 'apagado' : `dropdb exit ${drop.code}: ${firstLine(drop.out)}`
    }
  }
  return out
}

const firstLine = (s: string) => s.trim().split(/\r?\n/)[0] ?? ''
