import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { HubIo, WorkspaceCheckout, WorkspaceStep } from '../../engines/hub/contract.ts'
import { PRIVATE_KEY_SECRET } from './app.ts'
import { githubCheckout } from './workspace.ts'

// The commands githubCheckout hands a machine, run for real with git the way executor workspace.rs runs them (same
// order, placeholders and environment; the mirror reset is left out, so the git environment alone must hold). A run
// that wrote hooks and a hooks path into the mirror gets none of them run by the next run's commands, and an object a
// run writes into its checkout is not in the next run's.
test('workspace git runs no hook planted in the mirror, and a run never reads another run objects', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'devrounds-ws-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const slash = (path: string) => path.replaceAll('\\', '/')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  const source = join(root, 'acme', 'app.git')
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(seed, 'init', '--quiet', '--initial-branch=main')
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'one')
  git(root, 'clone', '--quiet', '--bare', seed, source)

  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
  const io: HubIo = {
    config: { url: `file:///${slash(root)}/api/v3`, app_id: '77' },
    secret: async (name) => (name === PRIVATE_KEY_SECRET ? pem : assert.fail(name)),
    http: async (request) =>
      request.method === 'POST'
        ? { status: 201, body: { token: 'ghs-test', expires_at: '2099-01-01T00:00:00Z' } }
        : { status: 200, body: { id: 4242 } },
    failure: (reason) => assert.fail(reason),
  }

  const workspaces = join(root, 'workspaces')
  const mirror = join(workspaces, 'mirrors', 'm')
  const marker = join(root, 'marker')
  const runOnce = async (run: string): Promise<string> => {
    const spec: WorkspaceCheckout = await githubCheckout(io, 'acme/app', 'main', run)
    const places: Record<string, string> = {
      '{mirror}': mirror,
      '{stage}': join(workspaces, 'stage', run),
      '{checkout}': join(workspaces, 'checkouts', run),
      '{workspaces}': workspaces,
    }
    const fill = (text: string) => text.replace(/\{(mirror|stage|checkout|workspaces)\}/g, (key) => places[key])
    const env = (secret: boolean) => ({
      ...process.env,
      ...Object.fromEntries(Object.entries(spec.env).map(([name, value]) => [name, fill(value)])),
      ...Object.fromEntries(spec.secretEnv.map((entry) => [entry.name, secret ? entry.value : ''])),
    })
    const steps = (list: WorkspaceStep[], secret = false) => {
      for (const step of list) {
        execFileSync(step.program, step.args.map(fill), { cwd: workspaces, env: env(secret), stdio: 'pipe' })
      }
    }
    mkdirSync(join(workspaces, 'mirrors'), { recursive: true })
    mkdirSync(places['{checkout}'], { recursive: true })
    if (!existsSync(mirror)) steps(spec.init)
    steps(spec.stage)
    steps(spec.fetch, true)
    steps(spec.store)
    steps(spec.checkout)
    rmSync(places['{stage}'], { recursive: true, force: true })
    return places['{checkout}']
  }

  const first = await runOnce('r1')
  assert.equal(git(first, 'log', '--format=%s'), 'one')
  // The first run plants an object in its checkout, and hooks in the mirror and in a hooks path the mirror's config
  // names; every hook would append to the marker.
  const object = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: first,
    input: 'planted',
    encoding: 'utf8',
  }).trim()
  const hook = `#!/bin/sh\necho ran >> "${slash(marker)}"\n`
  const evilHooks = join(root, 'evil-hooks')
  for (const dir of [join(mirror, 'hooks'), evilHooks]) {
    mkdirSync(dir, { recursive: true })
    for (const name of ['reference-transaction', 'post-checkout', 'post-index-change']) {
      writeFileSync(join(dir, name), hook, { mode: 0o755 })
    }
  }
  git(mirror, '--git-dir=.', 'config', 'core.hooksPath', slash(evilHooks))
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'two')
  git(seed, 'push', '--quiet', source, 'main')

  const second = await runOnce('r2')
  assert.equal(git(second, 'log', '-1', '--format=%s'), 'two')
  assert.equal(existsSync(marker), false, 'a planted hook ran')
  assert.throws(() => git(second, 'cat-file', '-e', object), 'the first run object reached the second run')
  assert.equal(existsSync(join(second, '.git', 'objects', 'info', 'alternates')), false)
})
