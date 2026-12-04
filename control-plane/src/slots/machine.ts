import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { SlotHealth, SlotOptions, SlotReport, SlotVerb } from './contract.ts'
import { parseProfiles, unitOptions } from './contract.ts'
import { SlotFailure } from './failure.ts'
import {
  assertLaneDb,
  cloneDbSql,
  dbUserOf,
  laneDbOfTemplate,
  redisDbOf,
  resetRestartUnits,
  templateDbName,
} from './lane-db.ts'

export { SlotFailure }

// The machine half of the work slots (P5-T63): `devrounds slot exec <verb> <name>`, run by the project's `work-slot`
// job in the slot's folder (or its checkout, before the folder exists). It does the git and devlanes work cx-env's
// slots/service.ts does, prints a step marker per stage (the executor turns them into the run's steps, which the card
// shows as "Preparo em andamento · install agora"), and ends by reporting what it found (`PUT /slots/<name>/report`).
//
// The template DB (P5-T117, cx-env's "banco modelo") needs the Postgres container the lanes use, which is the
// project's: the job type names it in `DEVROUNDS_SLOT_PG_CONTAINER` (and the Redis one in
// `DEVROUNDS_SLOT_REDIS_CONTAINER`, flushed on a reset). Without it a refresh takes no snapshot and a reset is
// `devlanes run reset-db`. `DEVROUNDS_SLOT_ENV_PULL` is the command that brings the shared `.env` up to date when the
// checked-out `.env.vault` changed (Clickmax: `pnpm denv pull`). The heavy steps need no gate queue: the run itself
// waits for RAM at admission.

export type SlotJob = {
  verb: SlotVerb
  name: string
  // What the control plane knows of the slot (GET /slots/<name>/job).
  path: string
  checkout: string
  baseRef: string
  profile: string
  extraUnits: string[]
  prepHead: string | null
  // The last refresh's snapshot of the lane DB (`<db>_tpl`), null before one was taken.
  templateDb: string | null
  state: string
  slug?: string
  tag?: string
  force?: boolean
  // `DEVROUNDS_BRANCH_PREFIX` of the job type (env_set): a handoff branch is `<prefix><slug>`.
  branchPrefix: string
}

// `stderr` keeps only its tail: git writes the reason of a failure there (the 03/12 delete reported a bare "exit 255").
type Out = { code: number; stdout: string; stderr: string }

// pnpm and devlanes are .cmd shims on Windows, which only a shell runs; every argument here is a validated name.
function exec(
  cmd: string,
  args: string[],
  cwd: string,
  opts: { echo?: boolean; timeoutMs?: number } = {},
): Promise<Out> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      // docker and git are real executables, and psql's SQL arguments would not survive cmd.exe's quoting.
      shell: process.platform === 'win32' && (cmd === 'pnpm' || cmd === 'devlanes'),
      windowsHide: true,
      timeout: opts.timeoutMs ?? 10 * 60_000,
      env: { ...process.env, DEVLANES_NO_UI: '1' },
    })
    let stdout = ''
    const keep = (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.length > 1 << 20) stdout = stdout.slice(-(1 << 19))
      if (opts.echo) process.stdout.write(chunk)
    }
    child.stdout.on('data', keep)
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-(1 << 14))
      if (opts.echo) process.stderr.write(chunk)
    })
    child.on('error', (err) => resolve({ code: -1, stdout: String(err.message), stderr }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

const git = (cwd: string, ...args: string[]) => exec('git', args, cwd, { timeoutMs: 10 * 60_000 })
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

async function must(what: string, out: Promise<Out>): Promise<string> {
  const r = await out
  if (r.code !== 0) throw new SlotFailure(`${what} exit ${r.code}: ${lastLine(r.stderr) || lastLine(r.stdout)}`)
  return r.stdout
}

const lastLine = (text: string) =>
  text
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .at(-1)
    ?.slice(0, 300) ?? ''

/** Runs the stages of a verb, each between step markers; the elapsed ms per stage go back as `lastRefresh`. */
class Steps {
  readonly done: Record<string, number> = {}
  async run<T>(name: string, work: () => Promise<T>): Promise<T> {
    const t0 = Date.now()
    console.log(`::devrounds::step-start name=${name}`)
    try {
      const value = await work()
      console.log(`::devrounds::step-end name=${name} outcome=finished`)
      this.done[name] = Date.now() - t0
      return value
    } catch (err) {
      console.log(`::devrounds::step-end name=${name} outcome=failed`)
      throw err
    }
  }
  get total() {
    return Object.values(this.done).reduce((a, b) => a + b, 0)
  }
}

type Lane = { reference: string; units: { name: string; state: string; publicUrl: string | null }[] }

async function laneStatus(cwd: string): Promise<{ here: Lane | null; all: unknown[] } | null> {
  const r = await exec('devlanes', ['status', '--json'], cwd, { timeoutMs: 2 * 60_000 })
  let status: { here?: unknown; items?: unknown[] }
  try {
    status = JSON.parse(r.stdout)
  } catch {
    return null
  }
  const items = Array.isArray(status.items) ? (status.items as Record<string, unknown>[]) : []
  const item = items.find((i) => i.reference === status.here)
  const here: Lane | null = item
    ? {
        reference: String(item.reference),
        units: (Array.isArray(item.units) ? (item.units as Record<string, unknown>[]) : []).map((u) => ({
          name: String(u.name ?? ''),
          state: String(u.state ?? ''),
          publicUrl: typeof u.public_url === 'string' ? u.public_url : null,
        })),
      }
    : null
  return { here, all: items }
}

/** The units of this folder's lane in `devlanes status --json`, with what a reset's restart reads. */
function laneUnits(json: string): { name: string; state: string; kind: string; tags: string[] }[] {
  try {
    const status = JSON.parse(json) as { here?: unknown; items?: Record<string, unknown>[] }
    const item = (status.items ?? []).find((i) => i.reference === status.here)
    return (Array.isArray(item?.units) ? (item.units as Record<string, unknown>[]) : []).map((u) => ({
      name: String(u.name ?? ''),
      state: String(u.state ?? ''),
      kind: typeof u.kind === 'string' ? u.kind : 'service',
      tags: Array.isArray(u.tags) ? u.tags.map(String) : [],
    }))
  } catch {
    return []
  }
}

async function laneEnv(cwd: string): Promise<Record<string, string>> {
  const r = await exec('devlanes', ['env', 'show', '--json'], cwd, { timeoutMs: 2 * 60_000 })
  try {
    return (JSON.parse(r.stdout) as { env?: Record<string, string> }).env ?? {}
  } catch {
    return {}
  }
}

const dbOf = (env: Record<string, string>) =>
  Object.entries(env).find(([k]) => /_DB_(DATABASE|NAME)$/.test(k))?.[1] ?? null
const laneDb = async (cwd: string) => dbOf(await laneEnv(cwd))

/** The project's containers and env pull command (work-slot.yaml env_set), read at call time. */
const config = () => ({
  pg: process.env.DEVROUNDS_SLOT_PG_CONTAINER || null,
  redis: process.env.DEVROUNDS_SLOT_REDIS_CONTAINER || null,
  envPull: process.env.DEVROUNDS_SLOT_ENV_PULL || null,
})

/** psql as the lane's user inside the project's Postgres container; every name in `sql` is a checked lane DB name. */
async function psql(cwd: string, pg: string, sql: string[]): Promise<Out> {
  const env = await laneEnv(cwd)
  const dotenv = await readFile(join(env.DOTENV_ROOT || cwd, '.env'), 'utf8').catch(() => null)
  const args = ['exec', pg, 'psql', '-U', dbUserOf(env, dotenv), '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-At']
  return exec('docker', [...args, ...sql.flatMap((q) => ['-c', q])], cwd, { timeoutMs: 10 * 60_000 })
}

async function dbExists(cwd: string, pg: string, name: string): Promise<boolean | null> {
  const r = await psql(cwd, pg, [`SELECT 1 FROM pg_database WHERE datname = '${name.replace(/[^a-z0-9_]/g, '')}'`])
  return r.code === 0 ? r.stdout.trim() === '1' : null
}

async function cloneDb(cwd: string, pg: string, source: string, target: string) {
  const r = await psql(cwd, pg, cloneDbSql(source, target))
  if (r.code !== 0)
    throw new SlotFailure(`SLOT_DB_CLONE: copiar ${source} para ${target} falhou: ${lastLine(r.stdout)}`)
}

/**
 * Git on Windows checks a symlink out as a small text file holding its target when the machine cannot make links. The
 * build then reads that text as code, so each such file becomes a copy of its target and is marked skip-worktree, as
 * cx-env's driver does (drivers/devlanes.ts materializeSymlinks). Returns the paths it fixed.
 */
export async function materializeSymlinks(worktree: string): Promise<string[]> {
  const listing = await git(worktree, 'ls-files', '-s', '-z')
  if (listing.code !== 0) return []
  const links = listing.stdout
    .split('\0')
    .filter((e) => e.startsWith('120000 '))
    .map((e) => e.slice(e.indexOf('\t') + 1))
  const linkSet = new Set(links)
  const fixed: string[] = []
  for (const rel of links) {
    const file = join(worktree, rel)
    try {
      const st = await lstat(file)
      if (st.isSymbolicLink() || !st.isFile() || st.size > 1024) continue
      const target = resolve(dirname(file), (await readFile(file, 'utf8')).trim())
      const targetRel = relative(worktree, target)
      // A link to another link would copy that link's path text, relative to the wrong folder.
      if (targetRel.startsWith('..') || linkSet.has(targetRel.replace(/\\/g, '/')) || !(await stat(target)).isFile())
        continue
      await copyFile(target, file)
      fixed.push(rel)
    } catch {
      // A dangling target or a path gone mid-scan stays as is; the build reports it if it matters.
    }
  }
  if (fixed.length > 0) await must('git update-index', git(worktree, 'update-index', '--skip-worktree', '--', ...fixed))
  return fixed
}

/**
 * Every lane reads the `.env` of the main checkout (`DOTENV_ROOT`). When the slot's `.env.vault` differs from the one
 * last pulled, the project's pull command runs in the slot and its `.env` replaces the shared one, the old one kept as
 * a backup unless it is the same (cx-env drivers/devlanes.ts refreshRootEnv). The vault's hash is kept per machine.
 */
async function refreshRootEnv(worktree: string, pull: string): Promise<string | null> {
  const vault = await readFile(join(worktree, '.env.vault')).catch(() => null)
  if (vault === null) return null
  const hash = createHash('sha256').update(vault).digest('hex')
  const mark = join(homedir(), '.devrounds', 'slots', 'env-vault.sha256')
  if ((await readFile(mark, 'utf8').catch(() => '')).trim() === hash) return null
  const root = (await laneEnv(worktree)).DOTENV_ROOT
  if (!root) return null
  const credentials = join(worktree, '.env.me')
  if (!(await exists(credentials))) {
    if (!(await exists(join(root, '.env.me'))))
      return `o .env está mais velho que o .env.vault e não há .env.me para puxá-lo: rode o login do cofre em ${root}`
    await copyFile(join(root, '.env.me'), credentials)
  }
  const [program, ...rest] = pull.split(/\s+/)
  const pulled = await exec(program, rest, worktree, { echo: true, timeoutMs: 10 * 60_000 })
  // The pull rewrites `.env.vault`; the committed file stays the branch's.
  await git(worktree, 'checkout', '--', '.env.vault')
  const fresh = await readFile(join(worktree, '.env')).catch(() => null)
  if (pulled.code !== 0 || fresh === null) return `${pull} falhou em ${worktree} (login expirado?)`
  const target = join(root, '.env')
  const current = await readFile(target).catch(() => null)
  if (current === null || !current.equals(fresh)) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
    if (current !== null) await copyFile(target, join(root, `.env.bak-pre-denv-pull-${stamp}`))
    await writeFile(target, fresh)
  }
  await mkdir(dirname(mark), { recursive: true })
  await writeFile(mark, `${hash}\n`)
  return null
}

// The app a person opens: a running web unit, else the first running unit with a public URL.
function appUrl(lane: Lane): string | null {
  const running = lane.units.filter((u) => u.state === 'running' && u.publicUrl)
  return (running.find((u) => u.name.startsWith('web')) ?? running[0])?.publicUrl ?? null
}

/** The card's reading of the folder, its lane and its template DB (cx-env SlotHealth). */
export async function readHealth(job: Pick<SlotJob, 'path' | 'baseRef' | 'templateDb'>): Promise<SlotHealth> {
  const present = await exists(join(job.path, '.git'))
  if (!present)
    return {
      worktree: { exists: false, clean: null, detached: null, head: null, behind: null, changes: null },
      lane: { reference: null, running: false, live: [], db: null, url: null },
      templateDb: { name: null, exists: null },
      refreshBlocker: 'worktree missing',
    }
  const [status, branch, head, behind, lanes, db] = await Promise.all([
    git(job.path, 'status', '--porcelain'),
    git(job.path, 'symbolic-ref', '-q', 'HEAD'),
    git(job.path, 'rev-parse', 'HEAD'),
    git(job.path, 'rev-list', '--count', `HEAD..${job.baseRef}`),
    laneStatus(job.path),
    laneDb(job.path),
  ])
  const changes = status.code === 0 ? status.stdout.split(/\r?\n/).filter((l) => l.trim() !== '').length : null
  const lane = lanes?.here ?? null
  const live = lane?.units.filter((u) => u.state === 'running').map((u) => u.name) ?? []
  const detached = branch.code !== 0
  const blocker =
    live.length > 0
      ? 'deferred: lane running'
      : (changes ?? 1) > 0
        ? 'deferred: dirty worktree'
        : !detached
          ? 'deferred: HEAD is on a branch'
          : null
  return {
    worktree: {
      exists: true,
      clean: changes === 0,
      detached,
      head: head.code === 0 ? head.stdout.trim() : null,
      behind: behind.code === 0 ? Number(behind.stdout.trim()) : null,
      changes,
    },
    lane: { reference: lane?.reference ?? null, running: live.length > 0, live, db, url: lane ? appUrl(lane) : null },
    templateDb: await templateHealth(job),
    refreshBlocker: blocker,
  }
}

async function templateHealth(job: Pick<SlotJob, 'path' | 'templateDb'>): Promise<SlotHealth['templateDb']> {
  const { pg } = config()
  if (job.templateDb === null || pg === null) return { name: job.templateDb, exists: null }
  return { name: job.templateDb, exists: await dbExists(job.path, pg, job.templateDb) }
}

/** The form choices: devlanes.yaml profiles (a devlanes.local.yaml replacing same names) and the lanes' units. */
export async function readOptions(checkout: string): Promise<SlotOptions> {
  const errors: string[] = []
  const profiles = new Map<string, { name: string; include: string }>()
  for (const file of ['devlanes.yaml', 'devlanes.local.yaml']) {
    const text = await readFile(join(checkout, file), 'utf8').catch(() => null)
    if (text === null) {
      if (file === 'devlanes.yaml') errors.push('devlanes.yaml não encontrado')
      continue
    }
    for (const p of parseProfiles(text)) profiles.set(p.name, p)
  }
  const status = await laneStatus(checkout)
  if (status === null) errors.push('devlanes status falhou')
  const first = (status?.all[0] ?? {}) as { units?: unknown[] }
  return { profiles: [...profiles.values()], units: unitOptions(first.units ?? []), errors }
}

const devlanes = (cwd: string, args: string[], timeoutMs = 30 * 60_000) =>
  must(`devlanes ${args[0]}`, exec('devlanes', [...args, '--output', 'agent'], cwd, { echo: true, timeoutMs }))

/** Does the verb; returns the report for the control plane (a failure is reported by the caller). */
export async function runVerb(job: SlotJob): Promise<SlotReport> {
  const steps = new Steps()
  const { remote, branch } = splitRef(job.baseRef)
  if (job.verb === 'health') {
    // "Behind" counts against the remote base as it is now, as cx-env's tick reads it with ls-remote.
    if (await exists(join(job.path, '.git'))) await git(job.path, 'fetch', remote, branch)
    return { verb: job.verb, health: await readHealth(job), options: await readOptions(job.checkout) }
  }

  if (job.verb === 'refresh') {
    const fresh = !(await exists(join(job.path, '.git')))
    if (fresh) {
      if (await exists(job.path)) throw new SlotFailure(`SLOT_PATH_TAKEN: ${job.path} exists and is not a worktree`)
      await steps.run('fetch', () => must('git fetch', git(job.checkout, 'fetch', remote, branch)))
      await steps.run('reset', () =>
        must('git worktree add', git(job.checkout, 'worktree', 'add', '--detach', job.path, job.baseRef)),
      )
    } else {
      const before = await readHealth(job)
      if (before.refreshBlocker) throw new SlotFailure(`a atualização está esperando: ${before.refreshBlocker}`)
      await steps.run('fetch', () => must('git fetch', git(job.path, 'fetch', remote, branch)))
      await steps.run('reset', () => must('git reset', git(job.path, 'reset', '--hard', job.baseRef)))
    }
    const { pg, envPull } = config()
    await steps.run('symlinks', () => materializeSymlinks(job.path))
    if (envPull !== null)
      await steps.run('env', async () => {
        const problem = await refreshRootEnv(job.path, envPull)
        if (problem !== null) throw new SlotFailure(`SLOT_ENV: ${problem}`)
      })
    const pkg = await readFile(join(job.path, 'package.json'), 'utf8').catch(() => '')
    if (await exists(join(job.path, 'pnpm-lock.yaml')))
      await steps.run('install', () =>
        must(
          'pnpm install',
          exec('pnpm', ['install', '--frozen-lockfile'], job.path, { echo: true, timeoutMs: 30 * 60_000 }),
        ),
      )
    if (/"build-deps"\s*:/.test(pkg))
      await steps.run('build-deps', () =>
        must('pnpm build-deps', exec('pnpm', ['build-deps'], job.path, { echo: true, timeoutMs: 60 * 60_000 })),
      )
    const yaml = await readFile(join(job.path, 'devlanes.yaml'), 'utf8').catch(() => '')
    const task = (name: string) => new RegExp(`^\\s+${name.replaceAll('.', '\\.')}:`, 'm').test(yaml)
    if (yaml !== '' && (job.state === 'new' || (await laneDb(job.path)) === null)) {
      // First prep of the lane: one full start runs devlanes' lane.create tasks, creates and migrates its DB, and lets
      // the seed reach the APIs it goes through (cx-env's warm-up).
      try {
        await steps.run('warmup', () =>
          devlanes(job.path, ['start', '--no-ui', '--timeout', '3600s', '--profile', job.profile], 75 * 60_000),
        )
        if (task('seed')) await steps.run('seed', () => devlanes(job.path, ['run', 'seed']))
      } finally {
        await steps.run('warmup-stop', () => devlanes(job.path, ['stop', '--yes'], 5 * 60_000))
        // Starting the services regenerates tracked files (Clickmax's openapi.yaml, route-tree.gen.ts). The tree was
        // reset just before, so what changed is the warm-up's and goes back; left there it reads as a dirty worktree
        // and every later refresh waits on it.
        await steps.run('restore', () => must('git checkout', git(job.path, 'checkout', '--', '.')))
      }
    } else if (yaml !== '') {
      await steps.run('migrate', async () => {
        for (const name of ['infra.setup.database', 'migrate-db'])
          if (task(name)) await devlanes(job.path, ['run', name], 15 * 60_000)
      })
    }
    // The snapshot a reset goes back to, taken from the stopped lane's freshly migrated DB.
    let templateDb = job.templateDb
    const db = pg === null ? null : await laneDb(job.path)
    if (pg !== null && db !== null) {
      const live = (await laneStatus(job.path))?.here?.units.filter((u) => u.state === 'running') ?? []
      if (live.length > 0)
        throw new SlotFailure(
          `SLOT_LANE_RUNNING: a lane subiu durante a atualização (${live.map((u) => u.name).join(', ')})`,
        )
      const template = templateDbName(db)
      await steps.run('template', () => cloneDb(job.path, pg, db, template))
      templateDb = template
    }
    const health = await readHealth({ ...job, templateDb })
    return {
      verb: job.verb,
      state: 'ready',
      preparedAt: Date.now(),
      prepHead: health.worktree.head,
      templateDb,
      lastRefresh: { ...steps.done, total: steps.total },
      lastError: null,
      health,
      options: await readOptions(job.checkout),
    }
  }

  if (job.verb === 'start') {
    const t0 = Date.now()
    await devlanes(job.path, ['start', '--no-ui', '--timeout', '1200s', '--profile', job.profile], 21 * 60_000)
    if (job.extraUnits.length > 0)
      await devlanes(job.path, ['start', '--no-ui', '--timeout', '1200s', ...job.extraUnits], 21 * 60_000)
    const health = await readHealth(job)
    return { verb: job.verb, lastStartMs: Date.now() - t0, health, detail: health.lane.url }
  }

  if (job.verb === 'stop') {
    await devlanes(job.path, ['stop', '--yes'], 5 * 60_000)
    return { verb: job.verb, health: await readHealth(job) }
  }

  if (job.verb === 'reset-db') {
    const { pg, redis } = config()
    if (pg === null) {
      await devlanes(job.path, ['run', 'reset-db', '--yes'], 20 * 60_000)
      return { verb: job.verb, health: await readHealth(job) }
    }
    // Back to the last refresh's snapshot (cx-env slots/service.ts resetDb): the lane DB is copied again from the
    // template, the lane's Redis DB is flushed (cached rows and sessions of the old data), and the running queue
    // workers restart to register their schedulers again; the APIs reconnect by themselves.
    const t0 = Date.now()
    if (job.templateDb === null)
      throw new SlotFailure('SLOT_NOT_READY: o slot ainda não tem banco modelo; atualize-o antes')
    const env = await laneEnv(job.path)
    const db = dbOf(env)
    if (db === null || laneDbOfTemplate(job.templateDb) !== db)
      throw new SlotFailure(
        `SLOT_DB_MISMATCH: o banco da lane é ${db} mas o modelo é ${job.templateDb}; atualize o slot`,
      )
    if ((await dbExists(job.path, pg, job.templateDb)) !== true)
      throw new SlotFailure(`SLOT_DB_MISSING: o banco modelo ${job.templateDb} não existe; atualize o slot`)
    await cloneDb(job.path, pg, job.templateDb, db)
    const index = redisDbOf(env)
    if (redis !== null && index !== null)
      await exec('docker', ['exec', redis, 'redis-cli', '-n', String(index), 'FLUSHDB'], job.path, {
        timeoutMs: 60_000,
      })
    const status = await exec('devlanes', ['status', '--json'], job.path, { timeoutMs: 2 * 60_000 })
    const units = resetRestartUnits(laneUnits(status.stdout))
    if (units.length > 0)
      await devlanes(job.path, ['restart', ...units, '--no-ui', '--timeout', '600s'], 11 * 60_000).catch(() => '')
    const restarted = units.length > 0 ? ` (reiniciou ${units.join(', ')})` : ''
    return {
      verb: job.verb,
      health: await readHealth(job),
      detail: `banco ${db} copiado de ${job.templateDb} em ${Date.now() - t0} ms${restarted}`,
    }
  }

  if (job.verb === 'handoff') {
    const slug = job.slug ?? ''
    const target = join(dirname(job.path), slug)
    const name = `${job.branchPrefix}${slug}`
    if (await exists(target)) throw new SlotFailure(`SLOT_HANDOFF_REFUSED: ${target} already exists`)
    const lanes = await laneStatus(job.path)
    if (lanes?.here?.units.some((u) => u.state === 'running')) await devlanes(job.path, ['stop', '--yes'], 5 * 60_000)
    await must('git switch', git(job.path, 'switch', '-c', name))
    await must('git add', git(job.path, 'add', '-A'))
    const dirty = (await git(job.path, 'diff', '--cached', '--quiet')).code !== 0
    if (dirty)
      await must(
        'git commit',
        git(job.path, 'commit', '-m', `WIP do slot ${job.name}${job.tag ? ` (${job.tag})` : ''}`),
      )
    await must('git switch', git(job.path, 'switch', '--detach', job.baseRef))
    await must('git worktree add', git(job.checkout, 'worktree', 'add', target, name))
    return { verb: job.verb, state: 'stale', health: await readHealth(job), detail: `${name} em ${target}` }
  }

  if (job.verb === 'delete') {
    const health = await readHealth(job)
    // The screen reads the `SLOT_DIRTY` prefix and opens the delete modal again with "Apagar mesmo assim".
    const changes = health.worktree.changes ?? 0
    if (changes > 0 && !job.force) throw new SlotFailure(`SLOT_DIRTY: o slot tem ${changes} mudança(s) não salva(s)`)
    if (health.worktree.exists && !job.force && job.prepHead !== null) {
      const ahead = await git(job.path, 'rev-list', '--count', `${job.prepHead}..HEAD`, '--not', '--remotes')
      if (ahead.code === 0 && Number(ahead.stdout.trim()) > 0)
        throw new SlotFailure(`SLOT_DIRTY: o slot tem ${ahead.stdout.trim()} commit(s) local(is)`)
    }
    const { pg } = config()
    const dropped: string[] = []
    const drop = async (names: string[]) => {
      if (pg === null || names.length === 0) return
      const r = await psql(
        job.checkout,
        pg,
        names.map((n) => `DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`),
      )
      if (r.code === 0) dropped.push(...names)
    }
    if (health.lane.reference) {
      const db = health.lane.db
      if (health.lane.running) await devlanes(job.path, ['stop', '--yes'], 5 * 60_000)
      const clean = await exec(
        'devlanes',
        ['lane', 'clean', health.lane.reference, '--yes', '--output', 'agent'],
        job.checkout,
        {
          echo: true,
          timeoutMs: 15 * 60_000,
        },
      )
      const skipped = /skipped lane\.clean tasks and teardown/.test(clean.stdout)
      if (clean.code !== 0 && !skipped)
        throw new SlotFailure(`devlanes lane clean exit ${clean.code}: ${lastLine(clean.stdout)}`)
      // devlanes skips the teardown of a lane it never saw started from a shell, so its DBs go here (cx-env delete).
      if (skipped && db !== null) {
        const lane = assertLaneDb(db)
        await drop([lane, `${lane}_test`])
      }
    }
    if (job.templateDb !== null) await drop([templateDbName(laneDbOfTemplate(job.templateDb))])
    if (health.worktree.exists) {
      const removed = await git(job.checkout, 'worktree', 'remove', ...(job.force ? ['--force'] : []), job.path)
      if (removed.code !== 0 && !job.force)
        throw new SlotFailure(`git worktree remove exit ${removed.code}: ${lastLine(removed.stderr)}`)
    }
    // On Windows a forced `git worktree remove` can stop halfway (03/12: exit 255 on a file under node_modules) after
    // git already let go of the worktree, leaving the row and a folder of leftovers that a later delete no longer sees
    // as a worktree. Here the folder is either that or what a forced remove left, so it goes: it is the slot's own
    // path, and Node's rm unlinks pnpm's junctions without following them.
    if (await exists(job.path)) {
      await rm(job.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
      await git(job.checkout, 'worktree', 'prune')
    }
    return { verb: job.verb, deleted: true, detail: dropped.length > 0 ? `apagou ${dropped.join(', ')}` : null }
  }
  throw new SlotFailure(`unknown verb ${job.verb}`)
}

export function splitRef(ref: string): { remote: string; branch: string } {
  const i = ref.indexOf('/')
  if (i <= 0 || i === ref.length - 1) throw new SlotFailure(`base ref must be <remote>/<branch>; got ${ref}`)
  return { remote: ref.slice(0, i), branch: ref.slice(i + 1) }
}
