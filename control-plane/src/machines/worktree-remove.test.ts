import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { removeWorktree } from './worktree-remove.ts'

// The checks are what stands between the Worktrees screen's Excluir and someone's unpushed work, so each one runs on
// a real repository.

const root = await mkdtemp(join(tmpdir(), 'dr-wt-'))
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

function worktree(name: string): string {
  const dir = join(root, name)
  git(main, 'worktree', 'add', '-b', name, dir)
  return dir
}
const commit = async (dir: string, file: string) => {
  await writeFile(join(dir, file), `${file}\n`)
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', file)
  return git(dir, 'rev-parse', 'HEAD')
}

test('a clean worktree goes and keeps its branch; the main one and unsaved work stay', async () => {
  assert.deepEqual(await removeWorktree(main), { removed: false, reason: 'é a worktree principal do repositório' })

  const dirty = worktree('dirty')
  await writeFile(join(dirty, 'b.txt'), 'b\n')
  assert.deepEqual(await removeWorktree(dirty), { removed: false, reason: 'tem mudança não commitada' })

  const local = worktree('local')
  await commit(local, 'c.txt')
  assert.deepEqual(await removeWorktree(local), { removed: false, reason: 'tem commit só local' })

  const clean = worktree('clean')
  assert.deepEqual(await removeWorktree(clean), { removed: true, branch: null })
  assert.equal(existsSync(clean), false)
  assert.match(git(main, 'branch', '--list', 'clean'), /clean/)
})

test('a merged worktree goes with its branch, unless it has commits after the pull request', async () => {
  const merged = worktree('merged')
  const head = await commit(merged, 'd.txt')
  assert.deepEqual(await removeWorktree(merged, { prHead: head }), { removed: true, branch: 'merged' })
  assert.equal(existsSync(merged), false)
  assert.equal(git(main, 'branch', '--list', 'merged'), '')

  const later = worktree('later')
  const prHead = await commit(later, 'e.txt')
  await commit(later, 'f.txt')
  assert.deepEqual(await removeWorktree(later, { prHead }), { removed: false, reason: 'tem 1 commit depois da PR' })
})

test('an orphan folder whose worktree git already forgot goes', async () => {
  const orphan = worktree('orphan')
  await rm(join(main, '.git', 'worktrees', 'orphan'), { recursive: true, force: true })
  assert.deepEqual(await removeWorktree(orphan), { removed: true, branch: null })
  assert.equal(existsSync(orphan), false)
})
