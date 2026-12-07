import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { HubIo, ProviderRequest } from '../../engines/hub/contract.ts'
import { httpFor } from '../../engines/hub/http.ts'
import { githubRepoWriter, isOurBranch } from './contents.ts'
import { TOKEN_SECRET } from './rest.ts'

// The App writes in two places only: the first commit of an empty repository and `devrounds/*` branches (P7 design
// §2.A 5). A fake API records every request, so "refused" is proven by no write method reaching it.

type Seen = { method: string; path: string; body: unknown }

async function withApi(repoState: 'empty' | 'filled', run: (io: HubIo, seen: Seen[]) => Promise<void>): Promise<void> {
  const seen: Seen[] = []
  const api = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const path = req.url ?? ''
      seen.push({ method: req.method ?? '', path, body: raw === '' ? null : JSON.parse(raw) })
      const answer = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (path === '/repos/acme/app' && req.method === 'GET') return answer(200, { default_branch: 'main' })
      if (path.startsWith('/repos/acme/app/commits')) {
        return repoState === 'empty'
          ? answer(409, { message: 'Git Repository is empty.' })
          : answer(200, [{ sha: 'a' }])
      }
      if (req.method === 'PUT') return answer(201, { commit: { sha: 'first' } })
      if (path === '/repos/acme/app/git/trees') return answer(201, { sha: 'tree-1' })
      if (path === '/repos/acme/app/git/commits' && req.method === 'POST') return answer(201, { sha: 'commit-1' })
      if (path === '/repos/acme/app/git/ref/heads/main') return answer(200, { object: { sha: 'head-1' } })
      if (path === '/repos/acme/app/git/commits/head-1') return answer(200, { tree: { sha: 'tree-0' } })
      if (path === '/repos/acme/app/git/refs') return answer(201, {})
      if (path.startsWith('/repos/acme/app/git/trees/main')) {
        return answer(200, {
          truncated: false,
          tree: [
            { path: 'src', type: 'tree' },
            { path: 'src/app.ts', type: 'blob' },
          ],
        })
      }
      if (path === '/repos/acme/app/pulls' && req.method === 'POST') {
        return repoState === 'empty'
          ? answer(422, { message: 'A pull request already exists' })
          : answer(201, { number: 7, html_url: 'https://github.test/acme/app/pull/7' })
      }
      if (path.startsWith('/repos/acme/app/pulls?')) {
        return answer(200, [{ number: 5, html_url: 'https://github.test/acme/app/pull/5' }])
      }
      return answer(200, {})
    })
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  try {
    const log: ProviderRequest[] = []
    const failure = (reason: string): never => {
      throw new Error(reason)
    }
    const io: HubIo = {
      config: { url: `http://127.0.0.1:${(api.address() as AddressInfo).port}` },
      secret: async (name) => (name === TOKEN_SECRET ? 'ghp_fake' : assert.fail(name)),
      http: httpFor(log, failure),
      failure,
    }
    await run(io, seen)
  } finally {
    api.close()
  }
}

const writes = (seen: Seen[]) => seen.filter((request) => request.method !== 'GET')
const FILES = [
  { path: 'package.json', content: '{}' },
  { path: 'src/index.ts', content: 'export {}' },
]

test('only devrounds/* branch names with path-safe segments are ours', () => {
  for (const ok of ['devrounds/module-login', 'devrounds/a/b.c']) assert.equal(isOurBranch(ok), true, ok)
  for (const bad of [
    'main',
    'devrounds',
    'devrounds/',
    'devrounds/../main',
    'devrounds//x',
    'xdevrounds/a',
    'devrounds/a.lock',
  ]) {
    assert.equal(isOurBranch(bad), false, bad)
  }
})

test('the first commit of an empty repository is one parentless commit on the default branch', async () => {
  await withApi('empty', async (io, seen) => {
    assert.equal(await githubRepoWriter.isEmpty(io, 'acme/app'), true)
    assert.equal(await githubRepoWriter.createInitialCommit(io, 'acme/app', FILES, 'Start from blueprint'), 'commit-1')
    const sent = writes(seen).map((request) => `${request.method} ${request.path}`)
    assert.deepEqual(sent, [
      'PUT /repos/acme/app/contents/package.json',
      'POST /repos/acme/app/git/trees',
      'POST /repos/acme/app/git/commits',
      'PATCH /repos/acme/app/git/refs/heads/main',
    ])
    const commit = seen.find((request) => request.path.endsWith('/git/commits'))?.body as { parents: unknown[] }
    assert.deepEqual(commit.parents, [])
  })
})

test('a repository with a commit is refused before any write', async () => {
  await withApi('filled', async (io, seen) => {
    assert.equal(await githubRepoWriter.isEmpty(io, 'acme/app'), false)
    await assert.rejects(githubRepoWriter.createInitialCommit(io, 'acme/app', FILES, 'x'), /is not empty/)
    assert.deepEqual(writes(seen), [])
  })
})

test('a commit goes only to a devrounds/* branch, on top of the default branch', async () => {
  await withApi('filled', async (io, seen) => {
    for (const branch of ['main', 'devrounds/../main', 'feature/x']) {
      await assert.rejects(githubRepoWriter.commitFiles(io, 'acme/app', branch, FILES, 'x'), /devrounds\/\* branch/)
    }
    assert.equal(seen.length, 0)
    assert.equal(
      await githubRepoWriter.commitFiles(io, 'acme/app', 'devrounds/module-login', FILES, 'Add login'),
      'commit-1',
    )
    const sent = writes(seen).map((request) => `${request.method} ${request.path}`)
    assert.deepEqual(sent, [
      'POST /repos/acme/app/git/trees',
      'POST /repos/acme/app/git/commits',
      'POST /repos/acme/app/git/refs',
    ])
    const tree = seen.find((request) => request.path.endsWith('/git/trees'))?.body as { base_tree: string }
    assert.equal(tree.base_tree, 'tree-0')
    const ref = seen.find((request) => request.path.endsWith('/git/refs'))?.body as { ref: string }
    assert.equal(ref.ref, 'refs/heads/devrounds/module-login')
  })
})

test('a file path outside the repository is refused before any write', async () => {
  await withApi('empty', async (io, seen) => {
    await assert.rejects(
      githubRepoWriter.createInitialCommit(io, 'acme/app', [{ path: '../escape', content: 'x' }], 'x'),
      /not a relative path/,
    )
    assert.deepEqual(writes(seen), [])
  })
})

test('the tree listing is file paths only, and a pull request is opened only from a devrounds/* branch', async () => {
  await withApi('filled', async (io, seen) => {
    assert.deepEqual(await githubRepoWriter.listTree(io, 'acme/app'), ['src/app.ts'])
    await assert.rejects(githubRepoWriter.openPullRequest(io, 'acme/app', 'main', 't', 'b'), /devrounds\/\* branch/)
    assert.equal(writes(seen).length, 0)
    const pull = await githubRepoWriter.openPullRequest(io, 'acme/app', 'devrounds/module-login', 'Add login', 'body')
    assert.deepEqual(pull, { number: 7, url: 'https://github.test/acme/app/pull/7' })
  })
})

test('a second proposal for a branch answers the pull request that is already open', async () => {
  await withApi('empty', async (io) => {
    const pull = await githubRepoWriter.openPullRequest(io, 'acme/app', 'devrounds/module-login', 'Add login', 'body')
    assert.deepEqual(pull, { number: 5, url: 'https://github.test/acme/app/pull/5' })
  })
})
