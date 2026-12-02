import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { runCli } from '../cli/commands.ts'
import { mintHubToken } from '../engines/hub/tokens.ts'
import { parseGateFile } from '../gates/file.ts'
import { parseJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import type { Capture, CaptureJob } from '../providers/playwright/capture.ts'
import { verifiedBinary } from '../providers/playwright/install.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { removeDir } from '../test-support/remove-dir.ts'
import { parseVisualFile, visualTargets } from './file.ts'

// The visual gate end to end: the real control plane on the test database, the real `devrounds visual check` with
// a run's hub token, real PNG diffs. What would fail silently is covered: a changed picture that passes, an agent
// approving its own pictures, and a browser revision bump that reuses the old revision's baseline.

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const fixture = (path: string) => readFile(join(REPO, 'roadmap', 'fixtures', path), 'utf8')

let t: TestDb
let app: ReturnType<typeof buildServer>
let url: string
let root: string
let work: string

before(async () => {
  t = await testDb()
  root = await mkdtemp(join(tmpdir(), 'devrounds-visual-'))
  work = await mkdtemp(join(tmpdir(), 'devrounds-visual-repo-'))
  app = buildServer({
    db: t.db,
    logger: false,
    vault: new Vault(kekFromBytes(randomBytes(32))),
    artifactsRoot: join(root, 'artifacts'),
  })
  url = await app.listen({ host: '127.0.0.1', port: 0 })
  // The repo file of most tests: one route; the fake camera never opens it.
  await writeFile(
    join(work, 'targets.yaml'),
    'base_url: http://127.0.0.1:9\ntargets:\n  - key: home\n    route: /\n    viewport: { width: 320, height: 200 }\n',
  )
})

after(async () => {
  await app.close()
  await removeDir(root)
  await removeDir(work)
})

// A 320x200 picture: a grey page with a blue bar, and a red square at `mark` when given (8 % of the pixels).
function picture(mark?: { x: number; y: number }): Buffer {
  const png = new PNG({ width: 320, height: 200 })
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const i = (y * png.width + x) * 4
      const bar = y >= 20 && y < 44 && x >= 16 && x < 176
      const red = mark !== undefined && x >= mark.x && x < mark.x + 64 && y >= mark.y && y < mark.y + 80
      const [r, g, b] = red ? [220, 30, 30] : bar ? [43, 108, 176] : [244, 244, 240]
      png.data.set([r, g, b, 255], i)
    }
  }
  return PNG.sync.write(png)
}

// The fake camera: every target gets `png`, under the browser `engine` says.
const camera =
  (png: Buffer, engine: Capture['engine'] = { revision: '1255', binary: 'shell' }) =>
  async (jobs: CaptureJob[]): Promise<Capture> => ({ engine, shots: new Map(jobs.map((j) => [j.key, png])) })

// A tenant with project `alpha`, the fixture's visual-check job type, a human and an agent token, and a way to start
// a running run of a job type with its hub token, as the dispatch hands it to the run.
async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  const checkDef = parseJobTypeFile(await fixture('job-types/visual-check.yaml'))
  await putJobType(human, 'alpha', checkDef)
  const plainDef = parseJobTypeFile('key: plain\ncommand: { program: node }\nhub: { families: [browser] }\n')
  await putJobType(human, 'alpha', plainDef)
  const humanToken = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const agentToken = await createToken(t.admin, tenant.tenantId, 'agent', 'agent')
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  const startRun = async (key = 'visual-check') => {
    const run = await enqueueRun(human, { projectKey: 'alpha', jobTypeKey: key, cwd: work })
    await t.admin
      .updateTable('runs')
      .set({ state: 'running', machine_id: machineId })
      .where('id', '=', run.id)
      .execute()
    const def = key === 'plain' ? plainDef : checkDef
    const token = await withTenant(t.db, tenant.tenantId, (trx) =>
      mintHubToken(trx, tenant.tenantId, run.id, def.hub ?? assert.fail('hub block'), 600),
    )
    return { id: run.id, token }
  }
  const env = { DEVROUNDS_URL: url, DEVROUNDS_PROJECT: 'alpha' }
  const configPath = join(root, 'no-config.json')
  // `visual check` inside a run: the run's hub token, no member token.
  const check = async (capture: ReturnType<typeof camera>, file = 'targets.yaml', run?: { token: string }) => {
    const { token } = run ?? (await startRun())
    const res = await runCli(['visual', 'check', file, '--cwd', work], {
      env: { ...env, DEVROUNDS_HUB_TOKEN: token },
      configPath,
      capture,
    })
    return { code: res.exitCode, out: res.stdout + res.stderr }
  }
  const as = async (token: string, argv: string[]) => {
    const res = await runCli(argv, { env: { ...env, DEVROUNDS_TOKEN: token }, configPath })
    return { code: res.exitCode, out: res.stdout + res.stderr }
  }
  const read = (id: string) =>
    fetch(`${url}/api/projects/alpha/artifacts/${id}`, { headers: { authorization: `Bearer ${humanToken}` } })
  return { tenant, human, startRun, check, as, humanToken, agentToken, read }
}

const proposalOf = (out: string) => out.match(/proposed baseline ([0-9a-f-]{36})/)?.[1] ?? assert.fail(out)
const idAfter = (out: string, label: string) =>
  out.match(new RegExp(`${label} ([0-9a-f-]{36})`))?.[1] ?? assert.fail(`${label} in ${out}`)

test('a changed picture fails the check with its current, baseline and diff, and only a human approves it', async () => {
  const s = await setup()
  const first = await s.check(camera(picture()))
  assert.equal(first.code, 1, first.out)
  assert.match(first.out, /^target home has no approved baseline yet for shell 1255 \(route \/ · 320x200 light\)/)
  const proposed = proposalOf(first.out)

  // An agent's token, and the run's own, cannot approve: DR453 (exit 5), the proposal stays open.
  const agent = await s.as(s.agentToken, ['visual', 'approve', proposed])
  assert.equal(agent.code, 5, agent.out)
  assert.match(agent.out, /^DR453 Only a human member can approve a visual baseline\./)
  const run = await s.startRun()
  const byRun = await fetch(`${url}/api/projects/alpha/visual/baselines/${proposed}/approve`, {
    method: 'POST',
    headers: { authorization: `Bearer ${run.token}`, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(byRun.status, 401)
  const approved = await s.as(s.humanToken, ['visual', 'approve', proposed, '--reason', 'looked at it'])
  assert.equal(approved.code, 0, approved.out)
  assert.match(approved.out, new RegExp(`baseline ${proposed} of home approved by human`))
  const again = await s.as(s.humanToken, ['visual', 'approve', proposed])
  assert.equal(again.code, 1, again.out)
  assert.match(again.out, /^DR331 /)

  const same = await s.check(camera(picture()))
  assert.equal(same.code, 0, same.out)
  assert.match(same.out, /target home passed: 0 % of pixels differ, within 0.1 %/)

  const changed = await s.check(camera(picture({ x: 200, y: 100 })))
  assert.equal(changed.code, 1, changed.out)
  assert.match(changed.out, /^target home changed: 8 % of pixels differ, over its 0.1 %/)
  const current = idAfter(changed.out, 'current')
  const baseline = idAfter(changed.out, 'baseline')
  const diff = idAfter(changed.out, 'diff')
  // The three pictures are readable by members: the current one as taken, the approved baseline, the diff.
  assert.deepEqual(Buffer.from(await (await s.read(current)).arrayBuffer()), picture({ x: 200, y: 100 }))
  assert.deepEqual(Buffer.from(await (await s.read(baseline)).arrayBuffer()), picture())
  const diffPng = PNG.sync.read(Buffer.from(await (await s.read(diff)).arrayBuffer()))
  assert.deepEqual([diffPng.width, diffPng.height], [320, 200])
  // pixelmatch draws a differing pixel red.
  const at = (120 * 320 + 220) * 4
  assert.deepEqual([...diffPng.data.subarray(at, at + 3)], [255, 0, 0])

  // Approving the change supersedes the old baseline, whose picture now expires; the change then passes.
  const next = proposalOf(changed.out)
  assert.equal((await s.as(s.humanToken, ['visual', 'approve', next])).code, 0)
  const old = await t.admin
    .selectFrom('visual_baselines as b')
    .innerJoin('artifacts as a', 'a.id', 'b.artifact_id')
    .select(['b.state', 'a.expires_at'])
    .where('b.id', '=', proposed)
    .executeTakeFirstOrThrow()
  assert.equal(old.state, 'superseded')
  assert.ok(old.expires_at !== null)
  assert.equal((await s.check(camera(picture({ x: 200, y: 100 })))).code, 0)

  const shown = await s.as(s.agentToken, ['visual', 'show'])
  assert.equal(shown.code, 0, shown.out)
  assert.match(shown.out, new RegExp(`approved ${next} shell 1255`))
})

test('a baseline counts only for its browser revision, binary kind and spec: a bump needs a new approval', async () => {
  const s = await setup()
  const png = picture()
  const approve = async (out: string) =>
    assert.equal((await s.as(s.humanToken, ['visual', 'approve', proposalOf(out)])).code, 0)
  await approve((await s.check(camera(png))).out)
  assert.equal((await s.check(camera(png))).code, 0)

  // The same pixels from revision 1256: no approved baseline for it, compared with 1255's for the reviewer.
  const bumped = await s.check(camera(png, { revision: '1256', binary: 'shell' }))
  assert.equal(bumped.code, 1, bumped.out)
  assert.match(
    bumped.out,
    /^target home has no approved baseline for shell 1256 \(route \/ · 320x200 light\), only for shell 1255 or another spec: 0 % of pixels differ from it/,
  )
  // Full Chromium of the same revision is another key as well.
  const full = await s.check(camera(png, { revision: '1255', binary: 'full' }))
  assert.equal(full.code, 1, full.out)
  assert.match(full.out, /no approved baseline for full 1255/)

  // A second check of the bump withdraws the first proposal, so only the latest can be approved.
  const again = await s.check(camera(png, { revision: '1256', binary: 'shell' }))
  const withdrawn = await s.as(s.humanToken, ['visual', 'approve', proposalOf(bumped.out)])
  assert.equal(withdrawn.code, 1, withdrawn.out)
  assert.match(withdrawn.out, /^DR331 Visual baseline \S+ is withdrawn/)
  await approve(again.out)
  assert.equal((await s.check(camera(png, { revision: '1256', binary: 'shell' }))).code, 0)
  // 1255's baseline is untouched by 1256's approval.
  assert.equal((await s.check(camera(png))).code, 0)

  // A changed spec (the dark theme of the same route) is a new target picture too.
  await writeFile(
    join(work, 'dark.yaml'),
    'base_url: http://127.0.0.1:9\ntargets:\n  - key: home\n    route: /\n    viewport: { width: 320, height: 200 }\n    theme: dark\n',
  )
  const dark = await s.check(camera(png), 'dark.yaml')
  assert.equal(dark.code, 1, dark.out)
  assert.match(dark.out, /no approved baseline for shell 1255 \(route \/ · 320x200 dark\)/)
})

test('only a live run with the artifact family checks, as its own run, in its own project', async () => {
  const s = await setup()
  const png = picture()
  const body = JSON.stringify({
    target: 'home',
    spec: { kind: 'route', ref: '/', width: 320, height: 200, theme: 'light', fullPage: false },
    threshold: 0.1,
    engine: { revision: '1255', binary: 'shell' },
    png: png.toString('base64'),
  })
  const post = (token: string, project = 'alpha') =>
    fetch(`${url}/api/projects/${project}/visual/checks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    })
  // A member token holds no run.
  assert.equal(((await (await post(s.humanToken)).json()) as { code: string }).code, 'DR454')
  // A run whose job type cannot store artifacts.
  const plain = await s.startRun('plain')
  assert.equal(((await (await post(plain.token)).json()) as { code: string }).code, 'DR455')
  // Another project of the tenant.
  await createProject(s.human, { key: 'beta', name: 'Beta' })
  const run = await s.startRun()
  assert.equal(((await (await post(run.token, 'beta')).json()) as { code: string }).code, 'DR201')
  // A run that ended.
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', run.id).execute()
  assert.equal(((await (await post(run.token)).json()) as { code: string }).code, 'DR454')
  // Without the run's token, the CLI refuses before taking any picture.
  const res = await runCli(['visual', 'check', 'targets.yaml', '--cwd', work], {
    env: { DEVROUNDS_URL: url, DEVROUNDS_PROJECT: 'alpha', DEVROUNDS_TOKEN: s.agentToken },
    configPath: join(root, 'no-config.json'),
    capture: () => assert.fail('captured without a run token'),
  })
  assert.equal(res.exitCode, 2, res.stderr)
  assert.match(res.stderr, /^DR101 Invalid input at DEVROUNDS_HUB_TOKEN/)
})

test('the fixture gate, job type and targets parse; a file target outside the repo is refused', async () => {
  const gate = parseGateFile(await fixture('gates/visual.yaml'))
  assert.equal(gate.checks[0].job_type, 'visual-check')
  const targets = visualTargets(parseVisualFile(await fixture('visual/targets.yaml')))
  assert.deepEqual(
    targets.map((x) => [x.key, x.spec.theme, x.threshold]),
    [
      ['fixture-light', 'light', 0.1],
      ['fixture-dark', 'dark', 0.1],
    ],
  )
  assert.throws(() => parseVisualFile('targets:\n  - key: a\n    file: ../x.html\n'), /no `\.\.`/)
  assert.throws(() => parseVisualFile('targets:\n  - key: a\n    route: /\n'), /needs base_url/)
})

// The real camera: the pinned headless shell on the fixture page, copied into a repo of the test's own, approved,
// then changed. Skipped when the browser is not installed (`devrounds-hub browser install`).
test('the pinned browser fails the gate on a changed fixture page', async (ctx) => {
  const installed = await verifiedBinary().then(
    () => true,
    () => false,
  )
  if (!installed) return ctx.skip('the pinned browser is not installed')
  const s = await setup()
  const repo = await mkdtemp(join(work, 'fixture-'))
  await mkdir(join(repo, 'roadmap', 'fixtures', 'visual'), { recursive: true })
  for (const name of ['page.html', 'targets.yaml']) {
    await copyFile(join(REPO, 'roadmap', 'fixtures', 'visual', name), join(repo, 'roadmap', 'fixtures', 'visual', name))
  }
  const real = async () => {
    const run = await s.startRun()
    const res = await runCli(['visual', 'check', 'roadmap/fixtures/visual/targets.yaml', '--cwd', repo], {
      env: { DEVROUNDS_URL: url, DEVROUNDS_PROJECT: 'alpha', DEVROUNDS_HUB_TOKEN: run.token },
      configPath: join(root, 'no-config.json'),
    })
    return { code: res.exitCode, out: res.stdout + res.stderr }
  }
  const first = await real()
  assert.equal(first.code, 1, first.out)
  for (const [, id] of first.out.matchAll(/proposed baseline ([0-9a-f-]{36})/g)) {
    assert.equal((await s.as(s.humanToken, ['visual', 'approve', id])).code, 0)
  }
  const same = await real()
  assert.equal(same.code, 0, same.out)
  assert.match(same.out, /target fixture-light passed: 0 % /)

  const page = join(repo, 'roadmap', 'fixtures', 'visual', 'page.html')
  await writeFile(page, (await readFile(page, 'utf8')).replace('width: 320px', 'width: 420px'))
  const changed = await real()
  assert.equal(changed.code, 1, changed.out)
  assert.match(changed.out, /^target fixture-light changed: [0-9.]+ % of pixels differ, over its 0.1 %/m)
  assert.match(changed.out, /^target fixture-dark changed: /m)
  const diff = idAfter(changed.out, 'diff')
  assert.equal((await s.read(diff)).headers.get('content-type'), 'image/png')
})
