import type { ItemKind } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { type Ctx, findProject, findTask, run, type Trx } from './resolve.ts'
import { addLink, addTask, lockSourceKey } from './service.ts'

// A finding task is an unphased task keyed `F-` plus 4 digits, opened for something a tool found (a lint rule, a
// flaky test, a failing gate check) and named by the caller's source key.
export const FINDING_KEY_PREFIX = 'F-'
// A work task is an unphased task keyed `T-` plus 4 digits: the project's own number for a piece of work, linked to
// an issue of an outside tracker or to none. Flows run on it (`flow run --task T-0001`); a flow that needs the issue
// says so with `requires_link` (flows/document.ts).
export const WORK_KEY_PREFIX = 'T-'
// The criterion a finding opens with (the improvement report's and a patrol's): the correction loop checks it with the
// measurement as evidence (flows/correction.ts).
export const FINDING_CRITERION = 'explained or fixed, with evidence'

export type OpenedTask = { key: string; created: boolean; eventId: string | null }
export type OpenedFinding = OpenedTask

export type IssueLink = { kind: string; ref: string }
// The kind of an issue link: no `:` (it leads the source key `<kind>:<ref>`) and no `.` (a flow template reads it as
// `{{task.link.<kind>}}`, flows/document.ts).
export const LINK_KIND = '^[a-z][a-z0-9_-]{0,63}$'

/** The source key of an issue: one open task per issue, as one open finding per source key. */
export function issueSourceKey(link: IssueLink): string {
  return `${link.kind}:${link.ref}`
}

/** Adds `link` to task `taskKey` unless it already has a link of that kind and ref (promote takes one, planning/triage.ts). */
export async function ensureLink(
  ctx: Ctx,
  trx: Trx,
  projectKey: string,
  taskKey: string,
  link: IssueLink,
): Promise<void> {
  const task = await findTask(trx, (await findProject(trx, projectKey)).id, taskKey)
  const has = await trx
    .selectFrom('links')
    .select('id')
    .where('task_id', '=', task.id)
    .where('kind', '=', link.kind)
    .where('ref', '=', link.ref)
    .executeTakeFirst()
  if (!has) await addLink({ ...ctx, trx }, { projectKey, taskKey, ...link })
}

// Idempotent per source key: while a task of the key is open it is returned as is, so a caller may open the same
// thing on every run. Once that task is done or cancelled the key opens a new task. Without a source key every call
// opens a new task. The project lock serializes opens, so the next key is read and taken by one call at a time.
// `link` is added to a new task, and to an open one that lacks it (a task opened before the link was passed).
function openNumbered(
  ctx: Ctx,
  projectKey: string,
  prefix: string,
  i: {
    sourceKey?: string
    title: string
    description?: string
    criteria?: string[]
    link?: IssueLink
    itemKind?: ItemKind
  },
): Promise<OpenedTask> {
  const { link, itemKind, ...task } = i
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey, { lock: true })
    const holder = i.sourceKey === undefined ? null : await lockSourceKey(trx, project.id, i.sourceKey)
    if (holder) {
      if (link) await ensureLink(ctx, trx, projectKey, holder, link)
      return { key: holder, created: false, eventId: null }
    }
    // After the highest key, not the count: a key added by hand or by import would make the count collide.
    const keys = await trx
      .selectFrom('tasks')
      .select('key')
      .where('project_id', '=', project.id)
      .where('key', 'like', `${prefix}%`)
      .execute()
    const pattern = new RegExp(`^${prefix}\\d{4}$`)
    const highest = Math.max(
      0,
      ...keys.filter((k) => pattern.test(k.key)).map((k) => Number(k.key.slice(prefix.length))),
    )
    if (highest >= 9999) fail('DR101', { path: '/key', reason: `${projectKey} has no free ${prefix} key left` })
    const key = `${prefix}${String(highest + 1).padStart(4, '0')}`
    const { eventId } = await addTask({ ...ctx, trx }, { projectKey, key, ...task })
    if (link) await ensureLink(ctx, trx, projectKey, key, link)
    // Only on a new task: an open one keeps the kind it has (triage may have set it since).
    if (itemKind) {
      await trx
        .updateTable('tasks')
        .set({ item_kind: itemKind })
        .where('project_id', '=', project.id)
        .where('key', '=', key)
        .execute()
    }
    return { key, created: true, eventId }
  })
}

/**
 * Opens an F- task for source key `i.sourceKey`, or returns the open one (no event). `link`, when given, is added to
 * the task (the API passes it for a source key that names an issue of a hub provider, e.g. `<provider>:<ref>`).
 */
export function openFinding(
  ctx: Ctx,
  projectKey: string,
  i: { sourceKey: string; title: string; description?: string; criteria?: string[]; link?: IssueLink },
): Promise<OpenedFinding> {
  return openNumbered(ctx, projectKey, FINDING_KEY_PREFIX, i)
}

/**
 * Opens a T- work task. With `link` it is the task of that issue: its source key is `<kind>:<ref>` and the issue is
 * linked, so while it is open the same issue answers it again (no event). Without `link` every call opens a new task.
 */
export function openWorkTask(
  ctx: Ctx,
  projectKey: string,
  i: {
    title: string
    description?: string
    criteria?: string[]
    link?: IssueLink
    itemKind?: ItemKind
    // Without a link: the key that names the work (a patrol's task, `patrol:<key>`), answered again while it is open.
    sourceKey?: string
  },
): Promise<OpenedTask> {
  return openNumbered(ctx, projectKey, WORK_KEY_PREFIX, {
    ...i,
    ...(i.link && { sourceKey: issueSourceKey(i.link) }),
  })
}
