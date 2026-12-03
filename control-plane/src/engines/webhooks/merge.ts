import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type FlowRunView, startFlowRun } from '../../flows/service.ts'
import { type Ctx, findProject, run, type Trx } from '../../planning/resolve.ts'
import { isUuid } from '../../runs/view.ts'
import type { Vault } from '../../secrets/vault.ts'
import { callTool, memberActionCaller, memberReadCaller } from '../hub/calls.ts'
import { findHubTool } from '../registry.ts'
import { pullFields, pullSubject, safeInput } from './fields.ts'

// A pull request's merge box and the conflicts between open pull requests (P5-T31, parity rows 26 and 30; cx-env
// pr-merge-box and pr-conflicts.ts).
//
// Merge: a person's second click in the merge box merges through the code host provider's `<provider>_merge_pull_request`
// hub tool (publish-external), with that person's own code host token (the provider's `mergeToken` secret), so the
// host applies the same rules as their click there. Guilherme decided on 01/12/2026 that the web may merge, and on
// 03/12/2026 that it must never get around a repository's approval rules: no App token, no bypass, and the tool
// refuses whatever the host does not report as mergeable as is. Human only (DR453), and only the member that token
// belongs to (DR459): the token acts as that person, so nobody else may click for them.
// The head the person saw is part of the request: a pushed commit since is refused here (DR334) and again by the host.
// The row's state is left to the host's `pull_request.closed` delivery, which also moves the task's checkout and
// fires pr-round's cleanup; writing `merged` here first would hide that transition from the intake.
//
// Conflicts: a code host tells whether a pull request conflicts with its base (`mergeable`), not whether two open
// ones will conflict with each other. Without a checkout to simulate merges in, the map reads each open pull request's
// changed files (`<provider>_list_pull_request_files`) and names the pairs that touch the same file: the ones whose
// merge order matters. Files are kept per head, so a page load re-reads only pull requests whose head moved.

export const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const
export type MergeMethod = (typeof MERGE_METHODS)[number]

export type MergeResult = { pullRequest: string; number: number; merged: boolean; sha: string | null }

async function openPullRequest(trx: Trx, projectKey: string, id: string) {
  const project = await findProject(trx, projectKey)
  const pr = isUuid(id)
    ? await trx
        .selectFrom('pull_requests')
        .select(['id', 'provider', 'repo', 'number', 'state', 'draft', 'head_sha', 'mergeable', 'task_id'])
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .executeTakeFirst()
    : undefined
  return { project, pr: pr ?? fail('DR201', { kind: 'pull request', key: id }) }
}

/**
 * Merges pull request `id` of the project at head `sha` with `method`. DR453 for a non-human, DR459 when the personal
 * token the tool reads (the project's, else the tenant-wide one) is missing or another member's, DR334 when it is not
 * open, is a draft, conflicts with its base or its head is not `sha`; the hub's codes (DR315, DR403 for the token's
 * grant, DR506 when the host reports it not mergeable as is, or refuses it) past that.
 */
export async function mergePullRequest(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  id: string,
  input: { method: MergeMethod; sha: string },
): Promise<MergeResult> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'merge a pull request' })
  const { project, pr, tool, login } = await run(ctx, async (trx) => {
    const { project, pr } = await openPullRequest(trx, projectKey, id)
    const refuse = (reason: string): never => fail('DR334', { pullRequest: `#${pr.number}`, reason })
    if (pr.state !== 'open') refuse(`it is ${pr.state}`)
    if (pr.draft === true) refuse('it is a draft')
    if (pr.mergeable === false) refuse('it conflicts with its base branch')
    if (pr.head_sha === null) refuse('its head commit is not known yet')
    if (pr.head_sha !== input.sha) refuse('its head moved since you looked: a new commit was pushed')
    const tool = `${pr.provider}_merge_pull_request`
    if (!findHubTool(tool)) refuse(`provider ${pr.provider} cannot merge`)
    const login = findHubTool(tool)?.provider.mergeToken
    if (!login) refuse(`provider ${pr.provider} has no personal token to merge with`)
    return { project, pr, tool, login: login as string }
  })
  // The owner check (DR459, a missing login included) happens in the tool's own read of the login, on the row whose
  // value goes out, so a `vcs login` by someone else between here and the call cannot make the merge act as them.
  const caller = memberActionCaller(ctx, tool, { projectId: project.id, taskId: pr.task_id, actsAs: login })
  const answer = (await callTool(db, vault, caller, tool, {
    repo: pr.repo,
    number: pr.number,
    sha: input.sha,
    method: input.method,
  })) as { merged?: unknown; sha?: unknown }
  return {
    pullRequest: pr.id,
    number: pr.number,
    merged: answer.merged === true,
    sha: typeof answer.sha === 'string' ? answer.sha : null,
  }
}

/**
 * "Solicitar correção" (cx-env `/api/prs/fix`, P5-T56): starts, as the caller, the flow the project's code host triggers
 * run on pull request `id`, for its linked task, with the input a trigger fire would give it, so the round reads the same
 * fields. The flow is the one of the project's enabled triggers of the pull request's provider (the first by key when
 * they differ). DR334 when it is not open, has no linked task or no trigger names a flow; startFlowRun's codes past that
 * (DR314 when that flow already has a live run for it).
 */
export async function startPullRequestRound(ctx: Ctx, projectKey: string, id: string): Promise<FlowRunView> {
  const start = await run(ctx, async (trx) => {
    const { project, pr: found } = await openPullRequest(trx, projectKey, id)
    const pr = await trx.selectFrom('pull_requests').selectAll().where('id', '=', found.id).executeTakeFirstOrThrow()
    const refuse = (reason: string): never => fail('DR334', { pullRequest: `#${pr.number}`, reason })
    if (pr.state !== 'open') refuse(`it is ${pr.state}`)
    if (pr.task_id === null) refuse('it has no linked task')
    const trigger = await trx
      .selectFrom('triggers')
      .select('flow_key')
      .where('project_id', '=', project.id)
      .where('provider', '=', pr.provider)
      .where('enabled', '=', true)
      .orderBy('key')
      .executeTakeFirst()
    if (!trigger) refuse(`no enabled ${pr.provider} trigger of the project names a flow to run`)
    const task = await trx
      .selectFrom('tasks')
      .select('key')
      .where('id', '=', pr.task_id as string)
      .executeTakeFirstOrThrow()
    const subject = pullSubject(pr.provider, pr.repo, pr.number)
    const fields = { ...pullFields(pr), event: 'manual', action: '', repo: pr.repo }
    return {
      flow: (trigger as { flow_key: string }).flow_key,
      task: task.key,
      input: safeInput({ subject, delivery: '' }, fields),
      sourceKey: subject,
    }
  })
  return startFlowRun(ctx, projectKey, start.flow, { task: start.task, input: start.input, sourceKey: start.sourceKey })
}

export type ConflictPull = {
  id: string
  repo: string
  number: number
  title: string | null
  // The host's answer about the base: false is a conflict with it, null not worked out yet.
  mergeable: boolean | null
  // CI passed and approved: what goes first in the order.
  ready: boolean
  files: number | null
  // The host listed only the first files; an overlap past them is not seen.
  truncated: boolean
}

export type ConflictMapView = {
  pullRequests: ConflictPull[]
  // Pairs of open pull requests of one repository that change at least one same file, most shared files first.
  overlaps: { a: string; b: string; files: string[]; more: number }[]
  // A merge order per repository: no base conflict, ready, fewest overlaps, oldest number first.
  order: string[]
  // Pull requests left out, with why (no head yet, the host's refusal).
  skipped: { id: string; reason: string }[]
}

// The map covers this many open pull requests (newest event first): past it the list page is the place to look.
const MAX_MAPPED = 30
const FILES_SHOWN = 20
const FETCHES_AT_ONCE = 4
const MAX_REMEMBERED = 1024
type Files = { paths: string[]; truncated: boolean }
// Changed files per tenant, pull request and head: a head's files never change.
const remembered = new Map<string, Files>()

async function filesOf(
  db: Kysely<Database>,
  vault: Vault,
  caller: Awaited<ReturnType<typeof memberReadCaller>>,
  pr: { provider: string; repo: string; number: number; head_sha: string },
): Promise<Files> {
  const key = `${caller.tenantId}\0${pr.provider}\0${pr.repo}#${pr.number}\0${pr.head_sha}`
  const known = remembered.get(key)
  if (known) return known
  const answer = (await callTool(db, vault, caller, `${pr.provider}_list_pull_request_files`, {
    repo: pr.repo,
    number: pr.number,
  })) as { files?: { path: string; previous: string | null }[]; truncated?: boolean }
  const paths = new Set<string>()
  for (const file of answer.files ?? []) {
    paths.add(file.path)
    // A rename touches its old path too: another change to that file conflicts with it.
    if (file.previous) paths.add(file.previous)
  }
  const files = { paths: [...paths].sort(), truncated: answer.truncated === true }
  remembered.set(key, files)
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value as string)
  return files
}

/**
 * The project's open pull requests (of `repo`, or all) that conflict with their base or change the same files as
 * another one, with a merge order. Human only (DR453), like every read through a provider from the web.
 */
export async function pullRequestConflicts(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  opts: { repo?: string },
): Promise<ConflictMapView> {
  const caller = await memberReadCaller(ctx, projectKey)
  const rows = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    return trx
      .selectFrom('pull_requests')
      .select(['id', 'provider', 'repo', 'number', 'title', 'head_sha', 'mergeable', 'ci', 'review'])
      .where('project_id', '=', project.id)
      .where('state', '=', 'open')
      .$if(opts.repo !== undefined, (q) => q.where('repo', '=', opts.repo as string))
      .orderBy('last_event_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MAX_MAPPED)
      .execute()
  })
  const files = new Map<string, Files>()
  const skipped: ConflictMapView['skipped'] = []
  const queue = [...rows]
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      if (row.head_sha === null) {
        skipped.push({ id: row.id, reason: 'its head commit is not known yet' })
        continue
      }
      if (!findHubTool(`${row.provider}_list_pull_request_files`)) {
        skipped.push({ id: row.id, reason: `provider ${row.provider} does not list changed files` })
        continue
      }
      try {
        files.set(row.id, await filesOf(db, vault, caller, { ...row, head_sha: row.head_sha }))
      } catch (err) {
        if (!(err instanceof DevRoundsError)) throw err
        skipped.push({ id: row.id, reason: err.message })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FETCHES_AT_ONCE, rows.length) }, worker))

  const overlaps: ConflictMapView['overlaps'] = []
  for (let i = 0; i < rows.length; i++) {
    const a = files.get(rows[i].id)
    if (!a) continue
    const touched = new Set(a.paths)
    for (let j = i + 1; j < rows.length; j++) {
      const b = files.get(rows[j].id)
      if (!b || rows[j].repo !== rows[i].repo || rows[j].provider !== rows[i].provider) continue
      const shared = b.paths.filter((path) => touched.has(path))
      if (shared.length === 0) continue
      const [first, second] = rows[i].number < rows[j].number ? [rows[i], rows[j]] : [rows[j], rows[i]]
      overlaps.push({
        a: first.id,
        b: second.id,
        files: shared.slice(0, FILES_SHOWN),
        more: shared.length - FILES_SHOWN,
      })
    }
  }
  overlaps.sort((x, y) => y.files.length + y.more - (x.files.length + x.more))
  for (const o of overlaps) o.more = Math.max(0, o.more)

  const pullRequests: ConflictPull[] = rows.map((r) => ({
    id: r.id,
    repo: r.repo,
    number: r.number,
    title: r.title,
    mergeable: r.mergeable,
    ready: r.ci === 'success' && r.review === 'approved',
    files: files.get(r.id)?.paths.length ?? null,
    truncated: files.get(r.id)?.truncated ?? false,
  }))
  const overlapCount = (id: string) => overlaps.filter((o) => o.a === id || o.b === id).length
  const rank = (p: ConflictPull) => [p.mergeable === false ? 1 : 0, p.ready ? 0 : 1, overlapCount(p.id), p.number]
  const order = [...pullRequests]
    .filter((p) => !skipped.some((s) => s.id === p.id))
    .sort((x, y) => {
      if (x.repo !== y.repo) return x.repo < y.repo ? -1 : 1
      const [rx, ry] = [rank(x), rank(y)]
      return rx.reduce((diff, value, i) => diff || value - ry[i], 0)
    })
    .map((p) => p.id)
  return { pullRequests, overlaps, order, skipped }
}
