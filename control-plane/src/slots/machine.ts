import { spawn } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SlotHealth, SlotOptions, SlotReport, SlotVerb } from './contract.ts'
import { parseProfiles, unitOptions } from './contract.ts'

// The machine half of the work slots (P5-T63): `devrounds slot exec <verb> <name>`, run by the project's `work-slot`
// job in the slot's folder (or its checkout, before the folder exists). It does the git and devlanes work cx-env's
// slots/service.ts does, prints a step marker per stage (the executor turns them into the run's steps, which the card
// shows as "Preparo em andamento · install agora"), and ends by reporting what it found (`PUT /slots/<name>/report`).
//
// What cx-env does and this does not, on purpose: the template DB (a Postgres clone named after the lane DB, specific
// to Clickmax's container) and the symlink/.env materialization of its driver. A reset here is `devlanes run reset-db`,
// so a slot needs no template to start. The heavy steps need no gate queue: the run itself waits for RAM at admission.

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
  state: string
  slug?: string
  tag?: string
  force?: boolean
  // `DEVROUNDS_BRANCH_PREFIX` of the job type (env_set): a handoff branch is `<prefix><slug>`.
  branchPrefix: string
}

type Out = { code: number; stdout: string }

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
      shell: process.platform === 'win32' && cmd !== 'git',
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
    child.stderr.on('data', (chunk: Buffer) => (opts.echo ? process.stderr.write(chunk) : undefined))
    child.on('error', (err) => resolve({ code: -1, stdout: String(err.message) }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout }))
  })
}

const git = (cwd: string, ...args: string[]) => exec('git', args, cwd, { timeoutMs: 10 * 60_000 })
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

export class SlotFailure extends Error {}

async function must(what: string, out: Promise<Out>): Promise<string> {
  const r = await out
  if (r.code !== 0) throw new SlotFailure(`${what} exit ${r.code}: ${lastLine(r.stdout)}`)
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

async function laneDb(cwd: string): Promise<string | null> {
  const r = await exec('devlanes', ['env', 'show', '--json'], cwd, { timeoutMs: 2 * 60_000 })
  try {
    const env = (JSON.parse(r.stdout) as { env?: Record<string, string> }).env ?? {}
    const key = Object.keys(env).find((k) => /_DB_(DATABASE|NAME)$/.test(k))
    return key ? env[key] : null
  } catch {
    return null
  }
}

// The app a person opens: a running web unit, else the first running unit with a public URL.
function appUrl(lane: Lane): string | null {
  const running = lane.units.filter((u) => u.state === 'running' && u.publicUrl)
  return (running.find((u) => u.name.startsWith('web')) ?? running[0])?.publicUrl ?? null
}

/** The card's reading of the folder and its lane (cx-env SlotHealth, less the template DB). */
export async function readHealth(job: Pick<SlotJob, 'path' | 'baseRef'>): Promise<SlotHealth> {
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
    templateDb: { name: null, exists: null },
    refreshBlocker: blocker,
  }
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
    const health = await readHealth(job)
    return {
      verb: job.verb,
      state: 'ready',
      preparedAt: Date.now(),
      prepHead: health.worktree.head,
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
    await devlanes(job.path, ['run', 'reset-db', '--yes'], 20 * 60_000)
    return { verb: job.verb, health: await readHealth(job) }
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
    if ((health.worktree.changes ?? 0) > 0 && !job.force)
      throw new SlotFailure('SLOT_DIRTY: o slot tem mudanças não salvas')
    if (health.lane.reference) {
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
      if (clean.code !== 0 && !/skipped lane\.clean tasks and teardown/.test(clean.stdout))
        throw new SlotFailure(`devlanes lane clean exit ${clean.code}: ${lastLine(clean.stdout)}`)
    }
    if (health.worktree.exists)
      await must(
        'git worktree remove',
        git(job.checkout, 'worktree', 'remove', ...(job.force ? ['--force'] : []), job.path),
      )
    return { verb: job.verb, deleted: true }
  }
  throw new SlotFailure(`unknown verb ${job.verb}`)
}

export function splitRef(ref: string): { remote: string; branch: string } {
  const i = ref.indexOf('/')
  if (i <= 0 || i === ref.length - 1) throw new SlotFailure(`base ref must be <remote>/<branch>; got ${ref}`)
  return { remote: ref.slice(0, i), branch: ref.slice(i + 1) }
}
