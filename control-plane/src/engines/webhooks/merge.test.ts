import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { DevRoundsError } from '../../errors/error.ts'
import { putFlow } from '../../flows/service.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { addTask, createProject } from '../../planning/service.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { callTool, memberActionCaller } from '../hub/calls.ts'
import { setProvider } from '../hub/settings.ts'
import { mergePullRequest, pullRequestConflicts, startPullRequestRound } from './merge.ts'
import { putTrigger } from './triggers.ts'

// The merge box and the conflict map against a fake code host. Why: a merge acts as a person on a shared repository
// and cannot be undone, so who may click, which token goes out, which head is merged and the audit row must hold; a
// wrong overlap map silently sends the wrong merge order.

const HEAD = 'a'.repeat(40)
const MERGED = 'f'.repeat(40)
const tenantWide = { project: null, environment: 'default' }
const vault = new Vault(kekFromBytes(randomBytes(32)))
let t: TestDb
let host: Server
let hostUrl: string
const seen: { method: string; url: string; authorization: string; body: string }[] = []
// Changed files by pull request number.
const FILES: Record<number, string[]> = {
  7: ['src/a.ts', 'src/shared.ts'],
  8: ['src/shared.ts', 'README.md'],
  9: ['docs/x.md'],
}
// What GitHub reports for the person's token; clean when not listed. #14 waits on a required review.
const MERGEABLE_STATE: Record<number, string> = { 14: 'blocked' }

before(async () => {
  t = await testDb()
  host = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization ?? '', body })
      const files = /\/pulls\/(\d+)\/files/.exec(req.url ?? '')
      const pull = /\/pulls\/(\d+)$/.exec(req.url ?? '')
      // #13: GitHub reports it clean but its branch rule still refuses the PUT (405).
      const ruled = req.url?.includes('/pulls/13/merge') === true
      res.writeHead(ruled ? 405 : 200, { 'content-type': 'application/json' })
      if (ruled) res.end(JSON.stringify({ message: 'At least 1 approving review is required.' }))
      else if (req.method === 'PUT') res.end(JSON.stringify({ merged: true, sha: MERGED, message: 'merged' }))
      else if (pull) {
        const state = MERGEABLE_STATE[Number(pull[1])] ?? 'clean'
        res.end(JSON.stringify({ number: Number(pull[1]), head: { sha: HEAD }, mergeable_state: state }))
      } else
        res.end(JSON.stringify((FILES[Number(files?.[1])] ?? []).map((filename) => ({ filename, status: 'modified' }))))
    })
  })
  await new Promise<void>((done) => host.listen(0, '127.0.0.1', done))
  hostUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}`
})

after(() => host.close())

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const other = await t.admin
    .insertInto('members')
    .values({ tenant_id: tenant.tenantId, kind: 'human', name: 'other' })
    .returning('id')
    .executeTakeFirstOrThrow()
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await setProvider(human, 'vcs', 'github', { config: { url: hostUrl } })
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: 'app-installation-token' })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
  // The App's user login stays for everything else; the merge must never use it.
  await setSecret(human, vault, { name: 'github-user', scope: tenantWide, value: 'app-user-token' })
  await grantSecret(human, 'github-user', tenantWide, { provider: 'github' })
  // The human's own GitHub token, granted to the provider so the merge tool may read it.
  await setSecret(human, vault, { name: 'github-merge-token', scope: tenantWide, value: 'personal-token' })
  await grantSecret(human, 'github-merge-token', tenantWide, { provider: 'github' })
  const pull = async (number: number, values: { head_sha?: string; draft?: boolean; mergeable?: boolean } = {}) =>
    withTenant(t.db, tenant.tenantId, async (trx) => {
      const project = await trx.selectFrom('projects').select('id').where('key', '=', 'alpha').executeTakeFirstOrThrow()
      const row = await trx
        .insertInto('pull_requests')
        .values({
          tenant_id: tenant.tenantId,
          project_id: project.id,
          provider: 'github',
          repo: 'acme/app',
          number,
          state: 'open',
          head_sha: HEAD,
          ci: 'success',
          review: number === 9 ? 'approved' : null,
          last_event_at: new Date(),
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return row.id
    })
  return { tenant, human, other: { ...human, actor: { id: other.id, kind: 'human' as const } }, pull }
}

const codeOf = async (work: Promise<unknown>) => {
  try {
    await work
  } catch (err) {
    if (err instanceof DevRoundsError) return err.code
    throw err
  }
  return 'ok'
}

test('the login owner merges at the head they saw, with their own token, audited; others are refused first', async () => {
  const s = await setup()
  const id = await s.pull(7)
  const merge = (ctx: Ctx, sha = HEAD) => mergePullRequest(t.db, vault, ctx, 'alpha', id, { method: 'squash', sha })
  seen.length = 0

  assert.equal(await codeOf(merge(s.other)), 'DR459')
  assert.equal(await codeOf(merge({ ...s.human, actor: { id: s.tenant.agent.id, kind: 'agent' } })), 'DR453')
  assert.equal(await codeOf(merge(s.human, 'b'.repeat(40))), 'DR334')
  assert.equal(seen.length, 0)

  assert.deepEqual(await merge(s.human), { pullRequest: id, number: 7, merged: true, sha: MERGED })
  assert.deepEqual(
    seen.map((r) => [r.method, r.url, r.authorization, r.body === '' ? null : JSON.parse(r.body)]),
    [
      ['GET', '/repos/acme/app/pulls/7', 'Bearer personal-token', null],
      ['PUT', '/repos/acme/app/pulls/7/merge', 'Bearer personal-token', { sha: HEAD, merge_method: 'squash' }],
    ],
  )
  const audit = await t.admin
    .selectFrom('hub_calls')
    .select(['tool', 'risk', 'outcome', 'member_id', 'run_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .orderBy('outcome')
    .execute()
  // The other member's attempt is refused at the login read, and audited too.
  const call = { tool: 'github_merge_pull_request', risk: 'publish-external', run_id: null }
  assert.deepEqual(audit, [
    { ...call, outcome: 'ok', member_id: s.human.actor.id },
    { ...call, outcome: 'refused', member_id: s.other.actor.id },
  ])
  // The host's delivery moves the row to merged (intake), not the click.
  const row = await t.admin.selectFrom('pull_requests').select('state').where('id', '=', id).executeTakeFirstOrThrow()
  assert.equal(row.state, 'open')

  const draft = await s.pull(10, { draft: true })
  const conflicting = await s.pull(11, { mergeable: false })
  for (const pr of [draft, conflicting]) {
    assert.equal(
      await codeOf(mergePullRequest(t.db, vault, s.human, 'alpha', pr, { method: 'merge', sha: HEAD })),
      'DR334',
    )
  }
})

test("the owner check reads the token the tool would use: the project's first, and no token refuses", async () => {
  const s = await setup()
  const id = await s.pull(7)
  const merge = (ctx: Ctx) => mergePullRequest(t.db, vault, ctx, 'alpha', id, { method: 'merge', sha: HEAD })
  // The tenant-wide token is the human's, but the project's own (which the tool reads first) is the other member's.
  await setSecret(s.other, vault, {
    name: 'github-merge-token',
    scope: { project: 'alpha', environment: 'default' },
    value: 'other-personal-token',
  })
  seen.length = 0
  assert.equal(await codeOf(merge(s.human)), 'DR459')

  // With no merge token at all, the App's user login is never used in its place.
  await t.admin
    .updateTable('secrets')
    .set({ deleted_at: new Date() })
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('name', '=', 'github-merge-token')
    .execute()
  assert.equal(await codeOf(merge(s.human)), 'DR459')
  assert.equal(seen.length, 0)
})

test('a token stored by someone else after the merge was checked still refuses: the check is in the token read', async () => {
  const s = await setup()
  // The merge's caller is built (every check before the call passed), then another member logs in before the read.
  const caller = memberActionCaller(s.human, 'github_merge_pull_request', {
    projectId: (
      await t.admin
        .selectFrom('projects')
        .select('id')
        .where('tenant_id', '=', s.tenant.tenantId)
        .executeTakeFirstOrThrow()
    ).id,
    taskId: null,
    actsAs: 'github-merge-token',
  })
  await setSecret(s.other, vault, { name: 'github-merge-token', scope: tenantWide, value: 'other-personal-token' })
  seen.length = 0
  const args = { repo: 'acme/app', number: 7, sha: HEAD, method: 'merge' }
  assert.equal(await codeOf(callTool(t.db, vault, caller, 'github_merge_pull_request', args)), 'DR459')
  assert.equal(seen.length, 0)
})

test('a pull request GitHub blocks is never sent to merge, and a branch rule refusal comes back in its own words', async () => {
  const s = await setup()
  const refusal = async (number: number) => {
    const id = await s.pull(number)
    try {
      await mergePullRequest(t.db, vault, s.human, 'alpha', id, { method: 'merge', sha: HEAD })
    } catch (err) {
      if (err instanceof DevRoundsError && err.code === 'DR506') return err.message
      throw err
    }
    return assert.fail('merged')
  }
  seen.length = 0
  // Waiting on a required review: GitHub says blocked to this person, so no PUT goes out.
  assert.match(await refusal(14), /a required review or required check is missing/)
  assert.deepEqual(
    seen.map((r) => r.method),
    ['GET'],
  )
  // Reported clean, refused by a branch rule at the PUT: GitHub's reason, one attempt only.
  seen.length = 0
  assert.match(await refusal(13), /GitHub refused the merge \(HTTP 405: At least 1 approving review is required\.\)/)
  assert.deepEqual(
    seen.map((r) => r.method),
    ['GET', 'PUT'],
  )
})

test('the conflict map names pull requests that change the same file and orders the merges; files are read once per head', async () => {
  const s = await setup()
  const [a, b, c] = [await s.pull(7), await s.pull(8), await s.pull(9)]
  const noHead = await s.pull(12, { head_sha: undefined })
  await t.admin.updateTable('pull_requests').set({ head_sha: null }).where('id', '=', noHead).execute()
  seen.length = 0

  const map = await pullRequestConflicts(t.db, vault, s.human, 'alpha', {})
  assert.deepEqual(map.overlaps, [{ a, b, files: ['src/shared.ts'], more: 0 }])
  // #9 is ready and touches nothing shared; #7 and #8 each share one file, the lower number first.
  assert.deepEqual(map.order, [c, a, b])
  assert.deepEqual(map.skipped, [{ id: noHead, reason: 'its head commit is not known yet' }])
  assert.equal(seen.length, 3)
  assert.ok(seen.every((r) => r.authorization === 'Bearer app-installation-token'))

  await pullRequestConflicts(t.db, vault, s.human, 'alpha', {})
  assert.equal(seen.length, 3)
  assert.equal(await codeOf(pullRequestConflicts(t.db, vault, s.other, 'beta', {})), 'DR201')
})

// Why: "Solicitar correção" (P5-T56) is one click that starts an agent round on a person's behalf; a round on a closed
// pull request, without its task or of no flow, or a second round racing the first, would waste a run or push to the
// wrong branch, and nothing else calls it.
test('a correction round starts the trigger flow on the open pull request for its task, once at a time', async () => {
  const s = await setup()
  await addTask(s.human, { projectKey: 'alpha', key: 'T-1', title: 'ship it' })
  const linked = (id: string, state: 'open' | 'closed') =>
    withTenant(t.db, s.tenant.tenantId, async (trx) => {
      const task = await trx.selectFrom('tasks').select('id').where('key', '=', 'T-1').executeTakeFirstOrThrow()
      await trx.updateTable('pull_requests').set({ state, task_id: task.id }).where('id', '=', id).execute()
    })
  const closed = await s.pull(20)
  await linked(closed, 'closed')
  const loose = await s.pull(21)
  const id = await s.pull(22)
  await linked(id, 'open')
  const round = (pr: string) => startPullRequestRound(s.human, 'alpha', pr)

  assert.equal(await codeOf(round(closed)), 'DR334')
  assert.equal(await codeOf(round(loose)), 'DR334')
  // No trigger names a flow yet.
  assert.equal(await codeOf(round(id)), 'DR334')

  await putFlow(s.human, 'alpha', {
    key: 'fix-ci',
    start: 'hold',
    nodes: { hold: { kind: 'wait', duration_s: 3600, next: { done: 'end' } }, end: { kind: 'finish' } },
  })
  await putTrigger(s.human, 'alpha', {
    key: 'red-ci',
    flow: 'fix-ci',
    on: { provider: 'github', event: 'check_suite', actions: ['completed'], where: { conclusion: 'failure' } },
    task: 'T-1',
    throttle_per_h: 2,
  })
  const started = await round(id)
  assert.equal(started.flow, 'fix-ci')
  assert.equal(started.task, 'T-1')
  assert.equal(started.sourceKey, 'github:acme/app#22')
  assert.equal(started.input.number, '22')
  assert.equal(started.input.event, 'manual')
  // The first round is still live: a second click does not start another.
  assert.equal(await codeOf(round(id)), 'DR314')
})
