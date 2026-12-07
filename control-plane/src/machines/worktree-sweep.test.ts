import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { normalizeCwd } from '../gates/file.ts'
import { orphanDatabases, removeWithLane, SWEEP_OPT_IN, type SweepExec, sweepWorktrees } from './worktree-sweep.ts'

// The sweep deletes folders, branches, lanes and databases on its own, on a schedule: what it keeps and the order it
// goes in (lane before folder, a kept folder's lane untouched) run on a real repository. devlanes and Docker are faked.

// The long path, as git and devlanes print it (TEMP may hold an 8.3 name).
const root = await realpath(await mkdtemp(join(tmpdir(), 'dr-sweep-')))
after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()

const origin = join(root, 'origin.git')
const main = join(root, 'main')
git(root, 'init', '--bare', '-b', 'main', origin)
git(root, 'clone', origin, main)
git(main, 'config', 'user.email', 'test@example.com')
git(main, 'config', 'user.name', 'test')
git(main, 'config', 'commit.gpgsign', 'false')
await writeFile(join(main, 'a.txt'), 'a\n')
git(main, 'add', '.')
git(main, 'commit', '-m', 'first')
git(main, 'push', 'origin', 'main')

const wts = join(root, 'wts')
async function branchWorktree(name: string) {
  const dir = join(wts, name)
  git(main, 'worktree', 'add', '-b', name, dir)
  await writeFile(join(dir, `${name}.txt`), `${name}\n`)
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', name)
  return { dir, head: git(dir, 'rev-parse', 'HEAD') }
}

/** Real git; devlanes and Docker answer from `lanes` and `dbs`, as the machine would. */
function fakeMachine(lanes: { index: number; path: string; state?: string }[], dbs: string[]) {
  const calls: { cmd: string; args: string[]; cwd: string; folderThere: boolean }[] = []
  const exec: SweepExec = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd, folderThere: existsSync(opts.cwd) })
    if (cmd === 'git')
      return new Promise((done) =>
        execFile(cmd, args, { cwd: opts.cwd, windowsHide: true }, (err, stdout, stderr) =>
          done({ code: err ? 1 : 0, stdout, out: `${stdout}${stderr}` }),
        ),
      )
    const [a, b, c] = args
    let stdout = ''
    if (a === 'lane' && b === 'ls') {
      const items = lanes.map((l) => ({
        reference: `p@${l.index}`,
        project: 'p',
        index: l.index,
        path: l.path,
        units: [{ name: 'web', state: l.state ?? 'idle', pid: null }],
      }))
      stdout = JSON.stringify({ items })
    } else if (a === 'lane' && b === 'clean') {
      lanes.splice(
        lanes.findIndex((l) => `p@${l.index}` === c),
        1,
      )
    } else if (args.includes('psql')) {
      stdout = dbs.map((d) => `${d}|postgres|UTF8`).join('\n')
    }
    return Promise.resolve({ code: 0, stdout, out: stdout })
  }
  return { exec, calls }
}

const merged = await branchWorktree('merged')
const dirty = await branchWorktree('dirty')
const open = await branchWorktree('open')
await writeFile(join(dirty.dir, 'wip.txt'), 'wip\n')
const pulls = [
  { number: 1, state: 'merged', headRef: 'merged', headSha: merged.head },
  { number: 2, state: 'merged', headRef: 'dirty', headSha: dirty.head },
  { number: 3, state: 'merged', headRef: 'open', headSha: open.head },
  { number: 4, state: 'open', headRef: 'open', headSha: open.head },
]
const lanes = () => [
  { index: 0, path: main },
  { index: 3, path: merged.dir },
  { index: 4, path: dirty.dir },
]
const dbs = ['p_main', 'p_lane0', 'p_lane3', 'p_lane3_test', 'p_lane4', 'p_lane9_tpl']
const base = {
  cwd: main,
  under: null,
  db: { container: 'pg', user: 'postgres', prefix: 'p_' },
  pulls,
  inUse: new Set<string>(),
  slots: new Set<string>(),
}

test('without the switch the sweep only lists what it would remove', async () => {
  const home = join(root, 'home-off')
  await mkdir(home)
  const m = fakeMachine(lanes(), dbs)
  const r = await sweepWorktrees({ ...base, home, exec: m.exec })
  assert.equal(r.apply, false)
  assert.deepEqual(
    r.candidates.map((c) => [c.name, c.skip]),
    [
      ['dirty', 'tem mudança não commitada'],
      ['merged', null],
    ],
  )
  assert.deepEqual(
    r.orphanDbs.map((d) => d.name),
    ['p_lane9_tpl'],
  )
  assert.equal(m.calls.filter((c) => c.args.includes('clean') || c.args.includes('dropdb')).length, 0)
  assert.ok(existsSync(merged.dir))
})

test('with the switch a merged worktree loses its lane from inside the folder, then the folder, then orphan databases', async () => {
  const home = join(root, 'home-on')
  await mkdir(home)
  await writeFile(join(home, SWEEP_OPT_IN), '')
  const m = fakeMachine(lanes(), dbs)
  const r = await sweepWorktrees({ ...base, home, exec: m.exec })
  assert.equal(r.candidates.find((c) => c.name === 'merged')?.outcome, 'lane p@3 limpa, apagada com a branch merged')
  const cleans = m.calls.filter((c) => c.args[1] === 'clean')
  assert.deepEqual(
    cleans.map((c) => [c.args[2], normalizeCwd(c.cwd), c.folderThere]),
    [['p@3', normalizeCwd(merged.dir), true]],
  )
  assert.equal(existsSync(merged.dir), false)
  assert.equal(git(main, 'branch', '--list', 'merged'), '')
  assert.ok(existsSync(dirty.dir) && existsSync(open.dir))
  // Lane 3 is gone now, so its databases are orphans too; lane 4 (the dirty one's) and lane 0 stay.
  assert.deepEqual(
    m.calls.filter((c) => c.args.includes('dropdb')).map((c) => c.args.at(-1)),
    ['p_lane3', 'p_lane3_test', 'p_lane9_tpl'],
  )
})

test('a live lane, a live run, a slot and --under keep a merged worktree', async () => {
  const kept = await branchWorktree('kept')
  const p = [{ number: 5, state: 'merged', headRef: 'kept', headSha: kept.head }]
  const home = join(root, 'home-off')
  const read = (o: Partial<Parameters<typeof sweepWorktrees>[0]>, laneState = 'idle') =>
    sweepWorktrees({
      ...base,
      db: null,
      pulls: p,
      home,
      exec: fakeMachine(
        [
          { index: 0, path: main },
          { index: 5, path: kept.dir, state: laneState },
        ],
        [],
      ).exec,
      ...o,
    }).then((r) => r.candidates.map((c) => c.skip))
  assert.deepEqual(await read({}, 'running'), ['lane p@5 de pé: web:running'])
  assert.deepEqual(await read({ inUse: new Set([normalizeCwd(kept.dir)]) }), ['tem run ou sessão rodando nela'])
  assert.deepEqual(await read({ slots: new Set([normalizeCwd(kept.dir)]) }), ['é a pasta de um slot de trabalho'])
  assert.deepEqual(await read({ under: join(root, 'elsewhere') }), [])
})

test('orphan databases are only lane-numbered names of the prefix whose lane is gone', () => {
  assert.deepEqual(
    orphanDatabases(
      ['x_lane1', 'x_lane2_test', 'x_lane0', 'x_lane2_f33_test', 'y_lane2', 'x_main', 'x_lane12_tpl'],
      'x_',
      new Set([1]),
    ).map((d) => d.name),
    ['x_lane2_test', 'x_lane12_tpl'],
  )
})

test('Excluir cleans the lane from inside the folder before the folder goes, and a kept folder keeps its lane', async () => {
  const clean = join(wts, 'manual')
  git(main, 'worktree', 'add', '-b', 'manual', clean)
  const wip = join(wts, 'manual-wip')
  git(main, 'worktree', 'add', '-b', 'manual-wip', wip)
  await writeFile(join(wip, 'wip.txt'), 'wip\n')
  const lanes = [
    { index: 6, path: clean, state: 'running' },
    { index: 7, path: wip, state: 'running' },
  ]
  const m = fakeMachine(lanes, [])
  const io = { exec: m.exec, keepLive: false }
  const kept = await removeWithLane(wip, {}, io)
  assert.deepEqual(kept, { removed: false, reason: 'tem mudança não commitada' })
  assert.equal(m.calls.filter((c) => c.args[1] === 'clean').length, 0)
  // keepLive false: the lane's running unit does not stop a person's delete.
  const gone = await removeWithLane(clean, {}, io)
  assert.deepEqual(gone, { removed: true, branch: null, lane: 'p@6' })
  assert.deepEqual(
    m.calls.filter((c) => c.args[1] === 'clean').map((c) => [c.args[2], normalizeCwd(c.cwd), c.folderThere]),
    [['p@6', normalizeCwd(clean), true]],
  )
  assert.equal(existsSync(clean), false)
})
