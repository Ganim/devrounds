import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { loadBudgets } from '../engines/agent-runtime/budgets.ts'
import { callTool, memberReadCaller, memberTrackerWriteCaller } from '../engines/hub/calls.ts'
import { changeThread, dockReady, readCalendarFeed, readMailFeed } from '../engines/mail-calendar/service.ts'
import { markRead as markChatRead, messagingStatus, readFeed } from '../engines/messaging/service.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type Trx } from '../planning/resolve.ts'
import { type InboxNotification, MARK_BATCH, NOTIFICATION_ID, type UnreadInbox } from '../providers/linear/inbox.ts'
import type { Vault } from '../secrets/vault.ts'
import type { PushSource } from './push.ts'

// The notification dock (P5-T23, parity row 9; cx-env src/hub/inbox.ts and page-v2.html v2InboxHtml): one bubble per
// source that has something for the member, each with a count and its newest items.
//
// Sources:
// - messages: the chat feed (engines/messaging readFeed), unread direct messages and mentions. Its count and read
//   state are the chat service's own, so reading there empties the bubble here, and reading here (a human's click)
//   moves the read state there.
// - mail: the unread conversations of the connected mailbox's main inbox (engines/mail-calendar readMailFeed). Like
//   messages, its read state is the mail service's own: reading an item here marks the conversation read there.
// - linear: the unread inbox of the Linear key's owner (providers/linear/inbox.ts, through the hub's member read), the
//   count being Linear's own, so reading in Linear empties the bubble; reading here marks the notification read at
//   Linear (a human's click, audited as a member's hub call). Linear is asked at most once a minute per member and
//   project (cx-env polls it every 60 s), because each ask is an audited hub call.
// - calendar: the connected calendar's timed events going on or starting before the end of the tenant's day, each
//   with the join link of its video room. "Read" is the member's dismissal, keyed by the event and its start, so a
//   moved event comes back.
// - flow-runs: the project's flow runs parked for a person.
// - questions: the project's agent sessions waiting on an answer to a question.
// The last two are the control plane's own state: a run stays parked until someone acts on it, so "read" is the
// member's dismissal (notification_reads), and an item id carries the moment it started (`<id>@<epoch ms>`), so a run
// that parks again comes back.
//
// A source that fails keeps its bubble with `error` set (the popover says why) instead of vanishing; a source that is
// not configured (no chat credential, no connected mail account) has no bubble at all. Only messages and the local
// sources are pushed to devices (push.ts PUSH_SOURCES); mail and calendar show in the dock alone.

export type DockItem = {
  id: string
  title: string
  // Who and where: the author and conversation, the task and flow, the session's job type.
  subtitle: string | null
  at: string
  // A hash of the web view, or the service's own link for a chat message.
  url: string
  // The call room the item invites to; the dock's "join call".
  callUrl: string | null
  author: string | null
  image: string | null
  // Older items of the same author and place folded into this one.
  more: number
  // The waiting source's one-click action beside "read": a held budget is released in place by the web with the
  // budget's own route; `open` goes where the decision is made (it needs the diff or the document in view).
  action?: DockAction
}

export type DockAction =
  | { kind: 'release-budget'; label: string; subject: { kind: 'job_type' | 'member'; key: string } }
  | { kind: 'open'; label: string; href: string }

export type DockSourceId = PushSource | 'linear' | 'mail' | 'calendar' | 'waiting'

export type DockSource<Id extends DockSourceId = DockSourceId> = {
  id: Id
  label: string
  count: number
  items: DockItem[]
  error: string | null
}

export type Dock = { sources: DockSource[] }

const MAX_ITEMS = 30
const ITEM_ID = /^[0-9a-f-]{36}@\d{1,15}$/
// A chat item id: `<conversation>:<message>`, each checked by the provider when marked read.
const CHAT_ITEM = /^([^:\s]{1,100}):([^:\s]{1,100})$/
// A mail item is the conversation's id (checked again by the provider); a calendar one `<event id>@<start epoch ms>`.
const MAIL_ITEM = /^[^:@\s]{1,100}$/
const LINEAR_ITEM = new RegExp(NOTIFICATION_ID)
const EVENT_ITEM = /^[A-Za-z0-9_-]{1,180}@\d{1,15}$/

const errorText = (err: unknown) => (err instanceof DevRoundsError ? explain(err.code, err.data).text : 'it failed')

/** The dock's own items of flow runs parked in the project, newest first. */
async function parkedRuns(trx: Trx, projectId: string): Promise<DockItem[]> {
  const rows = await trx
    .selectFrom('flow_runs as r')
    .innerJoin('tasks as t', 't.id', 'r.task_id')
    .select(['r.id', 'r.flow_key', 'r.reason', 'r.ended_at', 'r.started_at', 't.key as task', 't.title'])
    .where('r.project_id', '=', projectId)
    .where('r.state', '=', 'parked')
    .orderBy('r.ended_at', 'desc')
    .limit(MAX_ITEMS)
    .execute()
  return rows.map((r) => {
    const at = new Date(r.ended_at ?? r.started_at)
    return {
      id: `${r.id}@${at.getTime()}`,
      title: `${r.flow_key} parked on ${r.task}: ${r.title}`,
      subtitle: r.reason,
      at: at.toISOString(),
      // The run itself (Fluxo › Execuções), where Retomar is: the dock, the push and the executor's toast open it.
      url: `#fluxo/execucoes/${r.id}`,
      callUrl: null,
      author: null,
      image: null,
      more: 0,
    }
  })
}

/** The project's sessions whose agent asked a question, newest first. */
async function questions(trx: Trx, projectId: string): Promise<DockItem[]> {
  const rows = await trx
    .selectFrom('sessions as s')
    .innerJoin('jobs as j', 'j.id', 's.job_id')
    .innerJoin('job_types as jt', 'jt.id', 'j.job_type_id')
    .leftJoin('tasks as t', 't.id', 'j.task_id')
    .select(['s.id', 's.state_at', 's.last_report', 'jt.key as job_type', 't.key as task'])
    .where('s.project_id', '=', projectId)
    .where('s.state', '=', 'question')
    .orderBy('s.state_at', 'desc')
    .limit(MAX_ITEMS)
    .execute()
  return rows.map((s) => {
    const at = new Date(s.state_at)
    const message = (s.last_report as { message?: unknown } | null)?.message
    return {
      id: `${s.id}@${at.getTime()}`,
      title: typeof message === 'string' && message.trim() !== '' ? message.trim().slice(0, 200) : 'Asks a question',
      subtitle: s.task ? `${s.job_type} · ${s.task}` : s.job_type,
      at: at.toISOString(),
      url: `#/sessions/${s.id}`,
      callUrl: null,
      author: null,
      image: null,
      more: 0,
    }
  })
}

const LOCAL_SOURCES: { id: 'flow-runs' | 'questions'; label: string; read: typeof parkedRuns }[] = [
  { id: 'flow-runs', label: 'Flow runs waiting', read: parkedRuns },
  { id: 'questions', label: 'Agent questions', read: questions },
]

const blank = { callUrl: null, author: null, image: null, more: 0 }

/**
 * "Aguardando você" (P5 IA spec decision 8): what the old Overview listed as waiting for a person, as dock items with a
 * one-click action. A held or spent agent budget, a visual baseline proposal, a conventions proposal and a stored
 * patrol version not armed. Parked flow runs and agent questions keep their own sources.
 *
 * An item id is `<row id>@<epoch ms>` of when it started waiting, so a dismissal lasts until it waits again: a budget's
 * hold or edit (updated_at), a spent cap by the UTC day, a proposal by its creation. Not pushed (push.ts PUSH_SOURCES).
 */
export async function waitingSource(trx: Trx, projectId: string, memberId: string): Promise<DockSource<'waiting'>> {
  const items: DockItem[] = []
  const budgetRows = await trx
    .selectFrom('agent_budgets as b')
    .leftJoin('job_types as jt', 'jt.id', 'b.job_type_id')
    .leftJoin('members as m', 'm.id', 'b.member_id')
    .select(['b.id', 'b.updated_at', 'jt.key as jobType', 'm.name as member'])
    .where('b.project_id', '=', projectId)
    .execute()
  const today = new Date()
  today.setUTCHours(0, 0, 0, 0)
  for (const b of await loadBudgets(trx, projectId)) {
    if (!b.held && !b.overBudget) continue
    const row = budgetRows.find((r) =>
      b.subject.kind === 'job_type' ? r.jobType === b.subject.key : r.jobType === null && r.member === b.subject.key,
    )
    if (!row) continue
    const at = b.held ? new Date(row.updated_at) : today
    const who = b.subject.kind === 'job_type' ? b.subject.key : `de ${b.subject.key}`
    items.push({
      ...blank,
      id: `${row.id}@${at.getTime()}`,
      title: b.held ? `Orçamento ${who} segurado` : `Orçamento ${who} gasto hoje`,
      subtitle: b.held
        ? 'As execuções na fila esperam até alguém liberar'
        : 'As execuções na fila esperam o dia seguinte ou um limite maior',
      at: at.toISOString(),
      url: '#configuracoes/orcamentos',
      action: b.held
        ? { kind: 'release-budget', label: 'Liberar', subject: b.subject }
        : { kind: 'open', label: 'Ajustar', href: '#configuracoes/orcamentos' },
    })
  }
  const visual = await trx
    .selectFrom('visual_baselines as b')
    .innerJoin('visual_targets as t', 't.id', 'b.target_id')
    .select(['b.id', 'b.created_at', 'b.diff_ratio', 't.key'])
    .where('b.project_id', '=', projectId)
    .where('b.state', '=', 'proposed')
    .orderBy('b.created_at', 'desc')
    .limit(MAX_ITEMS)
    .execute()
  for (const v of visual) {
    const at = new Date(v.created_at)
    const href = `#execucao/visual?${new URLSearchParams({ target: v.key })}`
    items.push({
      ...blank,
      id: `${v.id}@${at.getTime()}`,
      title: `Foto de ${v.key} para aprovar`,
      subtitle:
        v.diff_ratio === null
          ? 'Primeira foto desta tela, sem uma aprovada'
          : `${(v.diff_ratio * 100).toFixed(2).replace('.', ',')}% dos pixels mudaram`,
      at: at.toISOString(),
      url: href,
      action: { kind: 'open', label: 'Revisar', href },
    })
  }
  const conventions = await trx
    .selectFrom('convention_sets')
    .select(['id', 'version', 'proposed_at'])
    .where('project_id', '=', projectId)
    .where('state', '=', 'proposed')
    .execute()
  for (const c of conventions) {
    const at = new Date(c.proposed_at)
    items.push({
      ...blank,
      id: `${c.id}@${at.getTime()}`,
      title: `Proposta ${c.version} das convenções para decidir`,
      subtitle: 'Aprove ou rejeite a nova versão',
      at: at.toISOString(),
      url: '#configuracoes/convencoes',
      action: { kind: 'open', label: 'Revisar', href: '#configuracoes/convencoes' },
    })
  }
  // The newest stored version of each patrol, when it is not the armed one.
  const versions = await trx
    .selectFrom('patrol_versions as v')
    .leftJoin('patrols as p', (j) => j.onRef('p.project_id', '=', 'v.project_id').onRef('p.key', '=', 'v.key'))
    .select(['v.id', 'v.key', 'v.version', 'v.created_at', 'p.armed_version_id'])
    .where('v.project_id', '=', projectId)
    .orderBy('v.key')
    .orderBy('v.version', 'desc')
    .execute()
  const newest = new Set<string>()
  for (const v of versions) {
    if (newest.has(v.key)) continue
    newest.add(v.key)
    if (v.armed_version_id === v.id) continue
    const at = new Date(v.created_at)
    const href = `#configuracoes/patrulhas/${encodeURIComponent(v.key)}`
    items.push({
      ...blank,
      id: `${v.id}@${at.getTime()}`,
      title: `Patrulha ${v.key}: versão ${v.version} para armar`,
      subtitle: 'Uma versão guardada só roda depois que alguém a arma',
      at: at.toISOString(),
      url: href,
      action: { kind: 'open', label: 'Revisar', href },
    })
  }
  const reads = await trx
    .selectFrom('notification_reads')
    .select('item')
    .where('member_id', '=', memberId)
    .where('project_id', '=', projectId)
    .where('source', '=', 'waiting')
    .execute()
  const read = new Set(reads.map((r) => r.item))
  const left = items.filter((item) => !read.has(item.id)).sort((a, b) => b.at.localeCompare(a.at))
  return { id: 'waiting', label: 'Aguardando você', count: left.length, items: left, error: null }
}

/**
 * The control plane's own sources for member `memberId`: every item not dismissed. `count` is what is left, so it
 * never counts an item the member read (and a read item never shows).
 */
export async function localSources(
  trx: Trx,
  projectId: string,
  memberId: string,
): Promise<DockSource<'flow-runs' | 'questions'>[]> {
  const reads = await trx
    .selectFrom('notification_reads')
    .select(['source', 'item'])
    .where('member_id', '=', memberId)
    .where('project_id', '=', projectId)
    .execute()
  const read = new Set(reads.map((r) => `${r.source}|${r.item}`))
  const sources: DockSource<'flow-runs' | 'questions'>[] = []
  for (const source of LOCAL_SOURCES) {
    const items = (await source.read(trx, projectId)).filter((item) => !read.has(`${source.id}|${item.id}`))
    sources.push({ id: source.id, label: source.label, count: items.length, items, error: null })
  }
  return sources
}

/** The chat source, or null when messaging is not set up for the tenant (no bubble). */
async function chatSource(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<DockSource | null> {
  const status = await messagingStatus(ctx)
  if (!status.ready) return null
  try {
    const feed = await readFeed(db, vault, ctx)
    return {
      id: 'messages',
      label: 'Messages',
      count: feed.count,
      items: feed.items.map((item) => ({
        id: `${item.conversation}:${item.message}`,
        title: item.text,
        subtitle: item.where,
        at: new Date(item.at).toISOString(),
        url: item.url,
        callUrl: item.callUrl,
        author: item.author,
        image: item.image,
        more: item.more,
      })),
      error: null,
    }
  } catch (err) {
    return { id: 'messages', label: 'Messages', count: 0, items: [], error: errorText(err) }
  }
}

/** The mail source: the unread conversations of the main inbox, each opening on the Mail screen. */
async function mailSource(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<DockSource> {
  try {
    const feed = await readMailFeed(db, vault, ctx)
    return {
      id: 'mail',
      label: 'Mail',
      count: feed.count,
      items: feed.threads.map((t) => ({
        id: t.id,
        title: t.subject,
        subtitle: t.snippet === '' ? null : t.snippet,
        at: new Date(t.at).toISOString(),
        url: `#/mail?${new URLSearchParams({ t: t.id })}`,
        callUrl: null,
        author: t.from,
        image: null,
        more: 0,
      })),
      error: null,
    }
  } catch (err) {
    return { id: 'mail', label: 'Mail', count: 0, items: [], error: errorText(err) }
  }
}

const eventItem = (id: string, start: number) => `${id}@${start}`

/** The items of `source` the member dismissed in the project. */
function dismissed(ctx: Ctx, projectKey: string, source: string): Promise<Set<string>> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('notification_reads')
      .select('item')
      .where('member_id', '=', ctx.actor.id)
      .where('project_id', '=', project.id)
      .where('source', '=', source)
      .execute()
    return new Set(rows.map((r) => r.item))
  })
}

/** The calendar source: the day's coming events the member has not dismissed, soonest first. */
async function calendarSource(db: Kysely<Database>, vault: Vault, ctx: Ctx, projectKey: string): Promise<DockSource> {
  try {
    const [feed, read] = await Promise.all([readCalendarFeed(db, vault, ctx), dismissed(ctx, projectKey, 'calendar')])
    const items = feed.events
      .map(
        (e): DockItem => ({
          id: eventItem(e.id, e.start),
          title: e.title,
          subtitle: e.location ?? e.organizer,
          at: new Date(e.start).toISOString(),
          url: `#/calendar?${new URLSearchParams({ at: String(e.start), e: e.id })}`,
          callUrl: e.meetUrl,
          author: null,
          image: null,
          more: 0,
        }),
      )
      .filter((item) => !read.has(item.id))
    return { id: 'calendar', label: 'Calendar', count: items.length, items, error: null }
  } catch (err) {
    return { id: 'calendar', label: 'Calendar', count: 0, items: [], error: errorText(err) }
  }
}

const LINEAR_TTL_MS = 60_000
// What a Linear notification type says, in the words of cx-env's dock.
const LINEAR_WORDS: Record<string, string> = {
  issueAssignedToYou: 'atribuída a você',
  issueComment: 'comentou',
  issueMention: 'mencionou você',
  issueCommentMention: 'mencionou você',
  issueNewComment: 'novo comentário',
  issueStatusChanged: 'mudou o status',
  issueCreated: 'criou',
  issueDue: 'vence em breve',
  issueCommentReaction: 'reagiu',
  issueSubscribed: 'inscreveu você',
  projectUpdateCreated: 'atualização do projeto',
}

type LinearReading = { at: number; source: DockSource | null }
const linearReadings = new Map<string, LinearReading>()
const linearReading = (ctx: Ctx, projectKey: string) => `${ctx.tenantId}/${ctx.actor.id}/${projectKey}`

/** No bubble: the provider is off, or its key is not set or not granted. Anything else is a failure to show. */
const linearNotConnected = (err: unknown): boolean =>
  err instanceof DevRoundsError &&
  (err.code === 'DR315' || err.code === 'DR403' || (err.code === 'DR201' && err.data.kind === 'secret'))

const linearItem = (n: InboxNotification): DockItem => ({
  id: n.id,
  title: n.title,
  subtitle: [n.actor, n.tag, LINEAR_WORDS[n.type] ?? null].filter(Boolean).join(' · ') || null,
  at: new Date(Date.parse(n.createdAt) || 0).toISOString(),
  // Linear's own page: the web opens it in a new tab.
  url: n.url ?? '#/',
  callUrl: null,
  author: null,
  image: null,
  more: 0,
})

async function readLinearInbox(db: Kysely<Database>, vault: Vault, ctx: Ctx, projectKey: string): Promise<UnreadInbox> {
  const caller = await memberReadCaller(ctx, projectKey)
  return (await callTool(db, vault, caller, 'linear_unread_notifications', {})) as UnreadInbox
}

/**
 * The Linear source, null while Linear is not connected. A failed read keeps the last good one with `error` set, as
 * cx-env does, and counts as this minute's read so a failing key is not retried on every dock poll.
 */
async function linearSource(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
): Promise<DockSource | null> {
  const key = linearReading(ctx, projectKey)
  const kept = linearReadings.get(key)
  if (kept && Date.now() - kept.at < LINEAR_TTL_MS) return kept.source
  let source: DockSource | null
  try {
    const inbox = await readLinearInbox(db, vault, ctx, projectKey)
    source = { id: 'linear', label: 'Linear', count: inbox.unread, items: inbox.items.map(linearItem), error: null }
  } catch (err) {
    source = linearNotConnected(err)
      ? null
      : {
          id: 'linear',
          label: 'Linear',
          count: kept?.source?.count ?? 0,
          items: kept?.source?.items ?? [],
          error: errorText(err),
        }
  }
  linearReadings.set(key, { at: Date.now(), source })
  return source
}

/** Mail and calendar, or none while no account is connected (no bubbles). */
async function mailCalendarSources(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
): Promise<DockSource[]> {
  if (!(await dockReady(ctx))) return []
  return Promise.all([mailSource(db, vault, ctx), calendarSource(db, vault, ctx, projectKey)])
}

/** The dock of the calling member in project `projectKey`: every source with something, Linear then chat (cx-env order). */
export async function readDock(db: Kysely<Database>, vault: Vault, ctx: Ctx, projectKey: string): Promise<Dock> {
  const [linear, chat, mailCalendar, local] = await Promise.all([
    linearSource(db, vault, ctx, projectKey),
    chatSource(db, vault, ctx),
    mailCalendarSources(db, vault, ctx, projectKey),
    run(ctx, async (trx) => {
      const projectId = (await findProject(trx, projectKey)).id
      return [...(await localSources(trx, projectId, ctx.actor.id)), await waitingSource(trx, projectId, ctx.actor.id)]
    }),
  ])
  const sources = [...(linear ? [linear] : []), ...(chat ? [chat] : []), ...mailCalendar, ...local].filter(
    (s) => s.count > 0 || s.error !== null,
  )
  return { sources }
}

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

async function dismiss(ctx: Ctx, projectKey: string, source: string, items: string[]): Promise<void> {
  if (items.length === 0) return
  await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await trx
      .insertInto('notification_reads')
      .values(
        items.map((item) => ({
          tenant_id: ctx.tenantId,
          member_id: ctx.actor.id,
          project_id: project.id,
          source,
          item,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute()
  })
}

const DOCK_SOURCES: readonly string[] = ['linear', 'messages', 'mail', 'calendar', 'flow-runs', 'questions', 'waiting']

function checkSource(source: string): DockSourceId {
  if (!DOCK_SOURCES.includes(source)) fail('DR101', { path: '/source', reason: 'is not a dock source' })
  return source as DockSourceId
}

/** Marks Linear notifications read at Linear, then forgets the minute's reading so the bubble follows at once. */
async function markLinearRead(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  ids: string[],
): Promise<void> {
  const caller = await memberTrackerWriteCaller(ctx, 'linear_mark_notifications_read', projectKey)
  try {
    for (let from = 0; from < ids.length; from += MARK_BATCH) {
      await callTool(db, vault, caller, 'linear_mark_notifications_read', { ids: ids.slice(from, from + MARK_BATCH) })
    }
  } finally {
    linearReadings.delete(linearReading(ctx, projectKey))
  }
}

/** Marks one item read: at the chat service for a message, as the member's dismissal otherwise. Human only. */
export async function markItemRead(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  source: string,
  item: string,
): Promise<{ ok: true }> {
  requireHuman(ctx, 'mark a notification read')
  const id = checkSource(source)
  if (id === 'linear') {
    if (!LINEAR_ITEM.test(item)) fail('DR101', { path: '/item', reason: 'is not a Linear notification of the dock' })
    await markLinearRead(db, vault, ctx, projectKey, [item])
    return { ok: true }
  }
  if (id === 'messages') {
    const chat = CHAT_ITEM.exec(item) ?? fail('DR101', { path: '/item', reason: 'is not a message of the dock' })
    await markChatRead(db, vault, ctx, { conversation: chat[1], message: chat[2] })
    return { ok: true }
  }
  if (id === 'mail') {
    if (!MAIL_ITEM.test(item)) fail('DR101', { path: '/item', reason: 'is not a mail of the dock' })
    await changeThread(db, vault, ctx, { id: item, change: 'read' })
    return { ok: true }
  }
  if (id === 'calendar') {
    if (!EVENT_ITEM.test(item)) fail('DR101', { path: '/item', reason: 'is not an event of the dock' })
    await dismiss(ctx, projectKey, id, [item])
    return { ok: true }
  }
  if (!ITEM_ID.test(item)) fail('DR101', { path: '/item', reason: 'is not an item of the dock' })
  await dismiss(ctx, projectKey, source, [item])
  return { ok: true }
}

/**
 * "Read all" of one source: the chat's conversations each marked read at their newest listed message (what the dock
 * listed; unread beyond its page stays, as in cx-env), or every current item of a local source dismissed.
 */
export async function markSourceRead(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  source: string,
): Promise<{ ok: true }> {
  requireHuman(ctx, 'mark notifications read')
  const id = checkSource(source)
  if (id === 'linear') {
    // The notifications the dock lists, read fresh; unread beyond its page stays, as for messages and mail.
    const inbox = await readLinearInbox(db, vault, ctx, projectKey)
    await markLinearRead(
      db,
      vault,
      ctx,
      projectKey,
      inbox.items.map((n) => n.id),
    )
    return { ok: true }
  }
  if (id === 'messages') {
    const feed = await readFeed(db, vault, ctx)
    const newest = new Map<string, { message: string; at: number }>()
    for (const item of feed.items) {
      const seen = newest.get(item.conversation)
      if (!seen || item.at > seen.at) newest.set(item.conversation, { message: item.message, at: item.at })
    }
    for (const [conversation, { message }] of newest) await markChatRead(db, vault, ctx, { conversation, message })
    return { ok: true }
  }
  if (id === 'mail') {
    // The conversations the dock listed, as for messages; unread beyond its page stays.
    const feed = await readMailFeed(db, vault, ctx)
    for (const thread of feed.threads) await changeThread(db, vault, ctx, { id: thread.id, change: 'read' })
    return { ok: true }
  }
  if (id === 'calendar') {
    const feed = await readCalendarFeed(db, vault, ctx)
    await dismiss(
      ctx,
      projectKey,
      id,
      feed.events.map((e) => eventItem(e.id, e.start)),
    )
    return { ok: true }
  }
  const items = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const all =
      id === 'waiting'
        ? [await waitingSource(trx, project.id, ctx.actor.id)]
        : await localSources(trx, project.id, ctx.actor.id)
    return all.find((s) => s.id === id)?.items.map((item) => item.id) ?? []
  })
  await dismiss(ctx, projectKey, id, items)
  return { ok: true }
}
