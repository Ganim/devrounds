import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The layers of this app: routes call services, services call db, and nothing calls upward. The web package reads
// the API only through src/api-types.ts. The same rules are in devrounds/conventions.yaml, so DevRounds checks them
// on every change; this test fails the same way when the checks are run locally.
const root = fileURLToPath(new URL('..', import.meta.url))

const FORBIDDEN: { from: string; imports: string; why: string }[] = [
  { from: 'src/db/', imports: '/(services|routes)/', why: 'db is the lowest layer' },
  { from: 'src/services/', imports: '/routes/', why: 'services never call routes' },
  { from: 'src/routes/', imports: '/db/', why: 'routes reach data through services' },
  { from: 'web/', imports: '/src/(?!api-types\\.ts)', why: 'web reads the API only through src/api-types.ts' },
]

async function sources(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await sources(path)))
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.test.ts')) found.push(path)
  }
  return found
}

test('no file imports against the layers', async () => {
  const problems: string[] = []
  for (const file of await sources(root)) {
    const name = relative(root, file).split(sep).join('/')
    const text = await readFile(file, 'utf8')
    for (const rule of FORBIDDEN) {
      if (!name.startsWith(rule.from)) continue
      for (const line of text.split('\n')) {
        if (/^\s*(import|export)\b.*\bfrom\s+['"]\.{1,2}\//.test(line) && new RegExp(rule.imports).test(line)) {
          problems.push(`${name}: ${line.trim()} (${rule.why})`)
        }
      }
    }
  }
  assert.deepEqual(problems, [])
})
