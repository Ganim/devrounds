import { type Kysely, sql } from 'kysely'
import type { AlertNotify, Database } from '../db/schema.ts'
import { PUSH_PAUSE_PREF, pushPauseOf } from '../notifications/push.ts'
import type { PushMessage } from '../notifications/web-push.ts'
import type { Trx } from '../planning/resolve.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type DeviceDecision, deviceDecision, readPrefs } from './prefs.ts'
import { type AlertInput, RULES, type Rule } from './rules.ts'

// The alert loop (F-0058, cx-env src/alerts/service.ts @44fc265), one tick per tenant and project from the push loop
// (notifications/loop.ts): rules → open/refresh/resolve alerts → the delivery policy → web push to the devices.
//
// Policy, as cx-env's:
// - a project's FIRST tick is a baseline: what already holds is recorded, not pushed (no burst on deploy);
// - `low` waits for the day's digest (`digest`: fluxo.ts counts the alerts opened in its 24 h); `high` is delivered
//   once per alert, a condition that persists does not repeat;
// - at most MAX_PUSHES_PER_HOUR deliveries an hour per project (a summary counts once); over it, `capped`;
// - SUMMARY_AT or more new high alerts in one tick, or more than the hour has room for: ONE summary push, each device
//   getting the alerts it takes;
// - each device's preferences (prefs.ts) take it out of an alert's audience; an alert no device took is `quiet` (some
//   device was in its quiet hours) or `muted`.
// Where DevRounds differs:
// - The audience is every member's devices but those of members who paused alerts in the project (push.paused, the
//   Alertas "Pausar"); when every member with a device paused, the alert is `muted`, as cx-env's global pause.
// - No device at all is `event` (only listed): cx-env's Windows toast fallback is the dock's toasts here, which push
//   their own sources.
// - `run.attention` is `event`: the dock's parked-run source already pushes it (loop.ts), with the same device prefs.
// - A rule that fails to read keeps its open alerts open (a read failure must not look like "all clear").

export const MAX_PUSHES_PER_HOUR = 6
export const SUMMARY_AT = 3
const HOUR_MS = 3_600_000

/** Sends `message` to the given devices of `memberIds` (deliver in push.ts); answers how many took it. */
export type AlertSend = (memberIds: string[], deviceIds: ReadonlySet<string>, message: PushMessage) => Promise<number>

type Opened = AlertInput & { id: string }
type Device = { id: string; memberId: string; prefs: unknown }

const alertMessage = (a: Opened): PushMessage => ({
  title: a.title,
  body: a.body ?? '',
  url: a.url,
  tag: `${a.rule}:${a.key}`,
})

function summaryOf(alerts: readonly Opened[]): PushMessage {
  const shown = alerts.slice(0, 3).map((a) => `• ${a.title}`)
  const more = alerts.length > 3 ? [`e mais ${alerts.length - 3}`] : []
  return {
    title: `${alerts.length} alertas novos no motor`,
    body: [...shown, ...more].join('\n'),
    url: '#fluxo/alertas',
    tag: 'alerts.summary',
  }
}

const unsent = (decisions: readonly DeviceDecision[]): AlertNotify => (decisions.includes('quiet') ? 'quiet' : 'muted')

/** Opens or refreshes what the rules found, resolves what they no longer find; answers the alerts just opened. */
async function sweep(
  trx: Trx,
  tenantId: string,
  project: { id: string; key: string },
  now: number,
  rules: readonly Rule[],
  errors: string[],
): Promise<Opened[]> {
  const at = new Date(now)
  const ok: string[] = []
  const opened: Opened[] = []
  const ctx = { db: trx as unknown as Kysely<Database>, tenantId, trx }
  for (const rule of rules) {
    let found: AlertInput[]
    try {
      await sql`savepoint alert_rule`.execute(trx)
      found = await rule.detect(trx, { id: project.id, key: project.key, ctx, now })
      await sql`release savepoint alert_rule`.execute(trx)
    } catch (err) {
      await sql`rollback to savepoint alert_rule`.execute(trx)
      errors.push(`${project.key} ${rule.rule}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    ok.push(rule.rule)
    for (const a of found) {
      const row = await trx
        .insertInto('alerts')
        .values({
          tenant_id: tenantId,
          project_id: project.id,
          rule: a.rule,
          key: a.key,
          severity: a.severity,
          title: a.title,
          body: a.body,
          url: a.url,
          opened_at: at,
          seen_at: at,
        })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'project_id', 'rule', 'key'])
            .where('resolved_at', 'is', null)
            .doUpdateSet({ seen_at: at, title: a.title, body: a.body, url: a.url }),
        )
        .returning(['id', sql<boolean>`xmax = 0`.as('created')])
        .executeTakeFirstOrThrow()
      if (row.created) opened.push({ ...a, id: row.id })
    }
  }
  if (ok.length > 0)
    await trx
      .updateTable('alerts')
      .set({ resolved_at: at })
      .where('project_id', '=', project.id)
      .where('resolved_at', 'is', null)
      .where('rule', 'in', ok)
      .where('seen_at', '<', at)
      .execute()
  return opened
}

/**
 * One alert tick of tenant `tenantId` at `now`: every project's rules, then the policy. `send` reaches the devices; a
 * project's sweep commits before anything is sent, so a slow push service never holds the tenant's rows.
 */
export async function alertTick(
  db: Kysely<Database>,
  tenantId: string,
  send: AlertSend,
  now = Date.now(),
  rules: readonly Rule[] = RULES,
): Promise<{ errors: string[] }> {
  const errors: string[] = []
  const projects = await withTenant(db, tenantId, (trx) =>
    trx.selectFrom('projects').select(['id', 'key', 'alerts_baselined_at']).orderBy('key').execute(),
  )
  for (const project of projects) {
    const opened = await withTenant(db, tenantId, async (trx) => {
      const created = await sweep(trx, tenantId, project, now, rules, errors)
      if (project.alerts_baselined_at === null) {
        await trx
          .updateTable('projects')
          .set({ alerts_baselined_at: new Date(now) })
          .where('id', '=', project.id)
          .execute()
        await mark(trx, created, 'baseline', now)
        return []
      }
      return created
    })
    if (opened.length > 0) await deliverOpened(db, tenantId, project.id, opened, send, now)
  }
  return { errors }
}

async function mark(trx: Trx, alerts: readonly Opened[], notify: AlertNotify, now: number): Promise<void> {
  if (alerts.length === 0) return
  await trx
    .updateTable('alerts')
    .set({ notify, notified_at: new Date(now) })
    .where(
      'id',
      'in',
      alerts.map((a) => a.id),
    )
    .execute()
}

async function deliverOpened(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  opened: Opened[],
  send: AlertSend,
  now: number,
): Promise<void> {
  const marks: [Opened[], AlertNotify][] = []
  const high = opened.filter((a) => a.severity === 'high' && a.rule !== 'run.attention')
  marks.push([opened.filter((a) => a.severity === 'low'), 'digest'])
  marks.push([opened.filter((a) => a.severity === 'high' && a.rule === 'run.attention'), 'event'])
  const { devices, pausedAll, timeZone, pushed } = await withTenant(db, tenantId, async (trx) => {
    const tenant = await trx.selectFrom('tenants').select('timezone').executeTakeFirstOrThrow()
    const rows = await trx.selectFrom('push_subscriptions').select(['id', 'member_id', 'prefs']).execute()
    const pauses = await trx
      .selectFrom('member_prefs')
      .select(['member_id', 'value'])
      .where('project_id', '=', projectId)
      .where('name', '=', PUSH_PAUSE_PREF)
      .execute()
    const paused = new Set(pauses.filter((p) => pushPauseOf(p.value)).map((p) => p.member_id))
    const hour = await trx
      .selectFrom('alerts')
      .select([
        sql<string>`count(*) filter (where notify = 'pushed')`.as('single'),
        sql<string>`count(distinct notified_at) filter (where notify = 'summary')`.as('summaries'),
      ])
      .where('project_id', '=', projectId)
      .where('notified_at', '>=', new Date(now - HOUR_MS))
      .executeTakeFirstOrThrow()
    return {
      devices: rows
        .filter((d) => !paused.has(d.member_id))
        .map((d): Device => ({ id: d.id, memberId: d.member_id, prefs: d.prefs })),
      pausedAll: rows.length > 0 && rows.every((d) => paused.has(d.member_id)),
      timeZone: tenant.timezone,
      pushed: Number(hour.single) + Number(hour.summaries),
    }
  })
  const decide = (d: Device, a: Opened) => deviceDecision(readPrefs(d.prefs), a, now, timeZone)
  const to = async (list: Device[], message: PushMessage) =>
    send([...new Set(list.map((d) => d.memberId))], new Set(list.map((d) => d.id)), message)
  if (high.length > 0) {
    const room = MAX_PUSHES_PER_HOUR - pushed
    if (pausedAll) marks.push([high, 'muted'])
    else if (devices.length === 0) marks.push([high, 'event'])
    else if (room <= 0) marks.push([high, 'capped'])
    else if (high.length >= SUMMARY_AT || high.length > room) {
      const taken = high.filter((a) => devices.some((d) => decide(d, a) === 'send'))
      for (const a of high) if (!taken.includes(a)) marks.push([[a], unsent(devices.map((d) => decide(d, a)))])
      if (taken.length > 0) {
        // Devices grouped by the alerts each takes: one push per group, the alert itself when it is one.
        const groups = new Map<string, { mine: Opened[]; list: Device[] }>()
        for (const d of devices) {
          const mine = taken.filter((a) => decide(d, a) === 'send')
          if (mine.length === 0) continue
          const key = mine.map((a) => a.id).join(',')
          const group = groups.get(key) ?? { mine, list: [] }
          group.list.push(d)
          groups.set(key, group)
        }
        let sent = 0
        for (const { mine, list } of groups.values())
          sent += await to(list, mine.length === 1 ? alertMessage(mine[0] as Opened) : summaryOf(mine))
        marks.push([taken, sent > 0 ? 'summary' : 'failed'])
      }
    } else {
      for (const a of high) {
        const takers = devices.filter((d) => decide(d, a) === 'send')
        if (takers.length === 0) marks.push([[a], unsent(devices.map((d) => decide(d, a)))])
        else marks.push([[a], (await to(takers, alertMessage(a))) > 0 ? 'pushed' : 'failed'])
      }
    }
  }
  await withTenant(db, tenantId, async (trx) => {
    for (const [alerts, notify] of marks) await mark(trx, alerts, notify, now)
  })
}
