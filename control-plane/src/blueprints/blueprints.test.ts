import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DevRoundsError } from '../errors/error.ts'
import { type Blueprint, listBlueprints, loadBlueprint } from './catalog.ts'
import { installSet } from './install.ts'
import { type Rendered, renderBlueprint, resolveOptions, substitute } from './render.ts'

// The meta-test of P7 design §2.A 1: every blueprint is rendered for every combination of its options and the
// rendered repository runs its own checks (biome, type check, tests), so a template that does not build cannot ship.
// The project is rendered under control-plane/.blueprint-check/ (gitignored) so that node resolves fastify, kysely and
// the other packages from this repository's node_modules; the web package gets a link to web/node_modules.

const run = promisify(execFile)
const repo = fileURLToPath(new URL('../../..', import.meta.url))
const scratchRoot = join(repo, 'control-plane', '.blueprint-check')
const biome = join(repo, 'node_modules', '@biomejs', 'biome', 'bin', 'biome')
const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc')

// Inside the test runner NODE_TEST_CONTEXT is set, and a `node --test` started with it runs as one of the runner's own
// children: it reports to the parent and exits 0 even when its tests fail, so the rendered tests would never be checked.
const { NODE_TEST_CONTEXT: _context, ...childEnv } = process.env

function combinations(blueprint: Blueprint): Record<string, string>[] {
  let all: Record<string, string>[] = [{}]
  for (const [name, option] of Object.entries(blueprint.options)) {
    all = all.flatMap((chosen) => option.values.map((value) => ({ ...chosen, [name]: value })))
  }
  return all
}

async function check(label: string, cwd: string, args: string[]): Promise<void> {
  try {
    await run(process.execPath, args, { cwd, env: childEnv, maxBuffer: 16 * 1024 * 1024 })
  } catch (err) {
    const { stdout = '', stderr = '' } = err as { stdout?: string; stderr?: string }
    assert.fail(`${label} failed in ${cwd}\n${stdout}\n${stderr}`)
  }
}

// The web package's dependencies, linked from this repository's web/node_modules by their real paths: the links
// pnpm keeps there are relative, and node resolves them from the wrong folder when reached through another link.
const WEB_PACKAGES = ['react', 'react-dom', 'esbuild', '@types/react', '@types/react-dom'] as const

async function linkWebPackages(dir: string): Promise<void> {
  for (const name of WEB_PACKAGES) {
    const target = join(dir, 'web', 'node_modules', ...name.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await symlink(await realpath(join(repo, 'web', 'node_modules', ...name.split('/'))), target, 'junction')
  }
}

async function write(dir: string, rendered: Rendered): Promise<void> {
  for (const file of rendered.files) {
    const target = join(dir, ...file.path.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.content)
  }
}

test('every blueprint renders for every option combination and its own checks pass', async (t) => {
  await mkdir(scratchRoot, { recursive: true })
  const blueprints = await listBlueprints()
  assert.ok(blueprints.length > 0)
  for (const summary of blueprints) {
    const blueprint = await loadBlueprint(summary.key)
    for (const options of combinations(blueprint)) {
      await t.test(`${blueprint.key} ${JSON.stringify(options)}`, async () => {
        const rendered = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App', options })
        for (const file of rendered.files) assert.ok(!/\{\{/.test(file.content), `${file.path} keeps a variable`)
        // What project new installs parses, checks and examples included.
        await installSet(blueprint, rendered, 'sample-app')
        const dir = await mkdtemp(join(scratchRoot, 'app-'))
        try {
          await write(dir, rendered)
          if (rendered.files.some((f) => f.path.startsWith('web/'))) await linkWebPackages(dir)
          await check('biome', dir, [biome, 'check', '--error-on-warnings', '.'])
          await check('tsc', dir, [tsc, '-p', '.'])
          if (rendered.files.some((f) => f.path === 'web/tsconfig.json'))
            await check('tsc web', dir, [tsc, '-p', 'web'])
          await check('node --test', dir, ['--test', 'src/**/*.test.ts'])
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      })
    }
  }
})

test('the rendered boundaries test fails when a route imports the db layer', async () => {
  const blueprint = await loadBlueprint('web-app')
  const rendered = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App', options: { web: 'none' } })
  await mkdir(scratchRoot, { recursive: true })
  const dir = await mkdtemp(join(scratchRoot, 'bad-'))
  try {
    await write(dir, rendered)
    await writeFile(
      join(dir, 'src', 'routes', 'bad.ts'),
      "import { connect } from '../db/connect.ts'\nexport { connect }\n",
    )
    await assert.rejects(run(process.execPath, ['--test', 'src/boundaries.test.ts'], { cwd: dir, env: childEnv }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the same input renders the same files and sha, and a different option changes them', async () => {
  const blueprint = await loadBlueprint('web-app')
  const a = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App' })
  const b = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App' })
  const none = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App', options: { web: 'none' } })
  assert.equal(a.renderSha, b.renderSha)
  assert.notEqual(a.renderSha, none.renderSha)
  assert.ok(a.files.some((f) => f.path === 'web/src/App.tsx'))
  assert.ok(!none.files.some((f) => f.path.startsWith('web/')))
  assert.equal(none.files.filter((f) => f.path === 'package.json').length, 1)
})

test('a variable outside the closed set is a template defect, and a bad option or name is input', async () => {
  assert.throws(
    () => substitute('{{project_key}} {{secret}}', { project_key: 'x' }, 'file.ts'),
    (err) => err instanceof DevRoundsError && err.code === 'DR563' && err.message.includes('{{secret}}'),
  )
  const blueprint = await loadBlueprint('web-app')
  assert.throws(() => resolveOptions(blueprint, { web: 'vue' }), /DR101/)
  assert.throws(() => resolveOptions(blueprint, { color: 'red' }), /DR101/)
  await assert.rejects(renderBlueprint(blueprint, { key: 'Bad Key', name: 'x' }), /DR101/)
  await assert.rejects(renderBlueprint(blueprint, { key: 'ok-key', name: 'it`s' }), /DR101/)
  await assert.rejects(loadBlueprint('nope'), /DR201/)
  await assert.rejects(loadBlueprint('../web-app'), /DR201/)
})
