import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DevRoundsError } from '../errors/error.ts'
import { type Blueprint, catalogAt, listBlueprints, listModules, loadBlueprint, loadModule } from './catalog.ts'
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

function combinations(owner: Pick<Blueprint, 'options'>): Record<string, string>[] {
  let all: Record<string, string>[] = [{}]
  for (const [name, option] of Object.entries(owner.options)) {
    all = all.flatMap((chosen) => option.values.map((value) => ({ ...chosen, [name]: value })))
  }
  return all
}

type Selection = { id: string; options: Record<string, string> }[]

// No module, then each module alone with every combination of its options (a module that needs another comes after
// the ones it needs, so the combinations of a module with `requires` include them in order).
async function moduleSelections(blueprint: Blueprint): Promise<Selection[]> {
  const all: Selection[] = [[]]
  for (const { id } of await listModules(blueprint.key)) {
    const module = await loadModule(blueprint.key, id)
    const needs: Selection = []
    for (const required of module.requires) needs.push({ id: required, options: {} })
    for (const options of combinations(module)) all.push([...needs, { id, options }])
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
      for (const modules of await moduleSelections(blueprint)) {
        const label = `${blueprint.key} ${JSON.stringify(options)} ${JSON.stringify(modules)}`
        await t.test(label, async () => {
          const rendered = await renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App', options, modules })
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

test('an unknown module is DR201, and a module never overwrites a file of the blueprint or of another module', async () => {
  const blueprint = await loadBlueprint('web-app')
  await assert.rejects(
    renderBlueprint(blueprint, { key: 'sample-app', name: 'Sample App', modules: [{ id: 'nope' }] }),
    (err) => err instanceof DevRoundsError && err.code === 'DR201' && err.data.kind === 'module',
  )
  await assert.rejects(loadModule('web-app', '../login'), /DR201/)

  // A catalog of its own whose module adds a file the blueprint already has.
  const root = await mkdtemp(join(scratchRoot, 'catalog-'))
  try {
    const put = async (path: string, content: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true })
      await writeFile(join(root, path), content)
    }
    await put(
      'tiny/blueprint.yaml',
      [
        'key: tiny',
        'version: 1',
        'title: Tiny',
        'description: One file.',
        'options: {}',
        'files:',
        '  - { path: a.txt }',
        'install: { plan: a.txt, conventions: a.txt, gate: a.txt, job_types: [] }',
      ].join('\n'),
    )
    await put('tiny/template/a.txt', 'blueprint file')
    await put(
      'tiny/modules/clash/module.yaml',
      [
        'id: clash',
        'version: 1',
        'title: Clash',
        'description: Adds a file the blueprint owns.',
        'requires: []',
        'options: {}',
        'dependencies: []',
        'env: []',
        'files:',
        '  - { path: a.txt }',
        'checklist: []',
      ].join('\n'),
    )
    await put('tiny/modules/clash/files/a.txt', 'module file')
    const catalog = catalogAt(root)
    const tiny = await loadBlueprint('tiny', catalog)
    await assert.rejects(
      renderBlueprint(tiny, { key: 'sample-app', name: 'Sample App', modules: [{ id: 'clash' }] }, catalog),
      (err) => err instanceof DevRoundsError && err.code === 'DR369' && err.data.path === 'a.txt',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
