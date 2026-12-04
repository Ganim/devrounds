import { type Kysely, sql } from 'kysely'
import { deviceDecision, readPrefs } from '../alerts/prefs.ts'
import { alertTick } from '../alerts/service.ts'
import type { Database } from '../db/schema.ts'
import { messagingStatus, readFeed } from '../engines/messaging/service.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import type { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { localSources } from './dock.ts'
import { deliver, PUSH_PAUSE_PREF, PUSH_PREF, type PushSource, pushPauseOf, wantedSources } from './push.ts'
import { sendToasts, toastMachines, toastTenants } from './toast.ts'
import { type PushFetch, type PushMessage, platformPushFetch } from './web-push.ts'

// The push loop of `serve` (P5-T23): every PUSH_EVERY_MS, for each tenant with a subscribed device (push_tenants,
// 0047), what is new in the dock's sources goes to the devices of the members who want that source pushed (pref
// push.sources, per project; every source when unset; none while push.paused is set).
//
// "New" is an item this process has not pushed yet: the first tick only learns what is there (a restart pushes nothing
// old), later ticks push what appeared since. An item dismissed in the dock by a member is not pushed to them. The
// chat source is read as one of the members who want it (the feed is the credential owner's, shared by the tenant,
// and cached 30 s by the engine, so the dock and this loop share one read).
//
// The same items also go out as system toasts to the executors of the members' machines (toast.ts, P5-T43), which
// takes those members' desktop browsers out of the web push.
//
// Outbound only, like the webhook and credential loops: serve still listens on loopback alone.

export const PUSH_EVERY_MS = 30_000
// What one tenant's memory of pushed items holds before the oldest are forgotten.
const SEEN_MAX = 2000
const BODY_MAX = 200

export type PushLoopOptions = {
  db: Kysely<Database>
  vault: Vault
  log: SchedulerLog
  everyMs?: number
  // The push services' fetch; tests pass a fake, so nothing reaches a real push service.
  fetch?: PushFetch
  // Live executor sessions and the web's origin: the same items also go out as system toasts (toast.ts).
  toasts?: { sessions: Sessions; origin: string }
  // Runs the Fluxo alert rules each tick (alerts/service.ts, F-0058); serve turns it on, the dock tests leave it off.
  alerts?: boolean
}

type TenantMemory = { seen: Set<string>; primed: boolean }

const truncate = (text: string) => (text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text)

export class PushLoop {
  readonly #o: PushLoopOptions
  readonly #memory = new Map<string, TenantMemory>()
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #stopped = false

  constructor(o: PushLoopOptions) {
    this.#o = o
  }

  start(): void {
    if (this.#stopped) return
    this.#timer = setInterval(() => void this.tickOnce(), this.#o.everyMs ?? PUSH_EVERY_MS)
    void this.tickOnce()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#timer)
    await this.#running
  }

  /** One pass over every tenant with a device; a pass still running is joined, never doubled. */
  tickOnce(): Promise<void> {
    this.#running ??= this.#tick().finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  async #tick(): Promise<void> {
    const { rows } = await sql<{ tenant_id: string }>`select tenant_id from push_tenants()`.execute(this.#o.db)
    const tenants = new Set(rows.map((row) => row.tenant_id))
    if (this.#o.toasts) for (const tenantId of toastTenants(this.#o.toasts.sessions)) tenants.add(tenantId)
    for (const tenantId of tenants) {
      if (this.#stopped) return
      try {
        await this.#tenant(tenantId)
      } catch (err) {
        this.#o.log.warn({ err, tenantId }, 'push tick failed')
      }
    }
    if (this.#o.alerts) await this.#alerts()
  }

  async #alerts(): Promise<void> {
    const { db, vault } = this.#o
    const fetch = this.#o.fetch ?? platformPushFetch
    const { rows } = await sql<{ tenant_id: string }>`select tenant_id from alert_tenants()`.execute(db)
    for (const { tenant_id: tenantId } of rows) {
      if (this.#stopped) return
      try {
        const { errors } = await alertTick(db, tenantId, async (memberIds, deviceIds, message) => {
          const result = await deliver(db, vault, tenantId, memberIds, message, fetch, new Set(), (d) =>
            deviceIds.has(d.id),
          )
          return result.sent
        })
        for (const error of errors) this.#o.log.warn({ tenantId, error }, 'alert rule failed')
      } catch (err) {
        this.#o.log.warn({ err, tenantId }, 'alert tick failed')
      }
    }
  }

  #memoryOf(tenantId: string): TenantMemory {
    let memory = this.#memory.get(tenantId)
    if (!memory) {
      memory = { seen: new Set(), primed: false }
      this.#memory.set(tenantId, memory)
    }
    return memory
  }

  async #tenant(tenantId: string): Promise<void> {
    const { db } = this.#o
    const memory = this.#memoryOf(tenantId)
    const toasts = this.#o.toasts
    const machines = toasts ? await toastMachines(db, toasts.sessions, tenantId) : new Map<string, string[]>()
    // Who has a device or a machine showing their toasts, and in each project which sources they want.
    const plan = await withTenant(db, tenantId, async (trx) => {
      const members = await trx.selectFrom('push_subscriptions').select('member_id').distinct().execute()
      const ids = [...new Set([...members.map((m) => m.member_id), ...machines.keys()])]
      const projects = await trx.selectFrom('projects').select(['id', 'key']).execute()
      const { timezone } = await trx.selectFrom('tenants').select('timezone').executeTakeFirstOrThrow()
      const prefs =
        ids.length === 0
          ? []
          : await trx
              .selectFrom('member_prefs')
              .select(['member_id', 'project_id', 'name', 'value'])
              .where('name', 'in', [PUSH_PREF, PUSH_PAUSE_PREF])
              .where('member_id', 'in', ids)
              .execute()
      const prefOf = (memberId: string, projectId: string, name: string) =>
        prefs.find((p) => p.member_id === memberId && p.project_id === projectId && p.name === name)?.value ?? null
      // A member who paused their alerts in a project wants nothing from it (Fluxo Alertas, P5-T86).
      const wants = (memberId: string, projectId: string) =>
        pushPauseOf(prefOf(memberId, projectId, PUSH_PAUSE_PREF))
          ? new Set<PushSource>()
          : wantedSources(prefOf(memberId, projectId, PUSH_PREF))
      // Per project and member: the local items they have not dismissed, for the sources they want.
      const local: { projectId: string; memberId: string; source: PushSource; id: string; message: PushMessage }[] = []
      for (const project of projects) {
        for (const memberId of ids) {
          const wanted = wants(memberId, project.id)
          for (const source of await localSources(trx, project.id, memberId)) {
            if (!wanted.has(source.id)) continue
            for (const item of source.items) {
              local.push({
                projectId: project.id,
                memberId,
                source: source.id,
                id: `${source.id}|${item.id}`,
                message: {
                  title: source.id === 'questions' ? `Agent question · ${item.subtitle ?? ''}` : 'Flow run waiting',
                  body: truncate(
                    source.id === 'questions'
                      ? item.title
                      : `${item.title}${item.subtitle ? ` · ${item.subtitle}` : ''}`,
                  ),
                  url: item.url,
                  tag: `${source.id}:${item.id.split('@')[0]}`,
                },
              })
            }
          }
        }
      }
      // Chat: wanted when a member wants it in any project.
      const chatMembers = ids.filter((memberId) => projects.some((p) => wants(memberId, p.id).has('messages')))
      return { local, chatMembers, timezone }
    })

    const sends = new Map<string, { message: PushMessage; members: Set<string> }>()
    const queue = (id: string, memberId: string, message: PushMessage) => {
      const entry = sends.get(id) ?? { message, members: new Set<string>() }
      entry.members.add(memberId)
      sends.set(id, entry)
    }
    for (const item of plan.local) queue(item.id, item.memberId, item.message)

    if (plan.chatMembers.length > 0) {
      const reader = { db, tenantId, actor: { id: plan.chatMembers[0], kind: 'human' as const } }
      try {
        if ((await messagingStatus(reader)).ready) {
          const feed = await readFeed(db, this.#o.vault, reader)
          for (const item of feed.items) {
            const message: PushMessage = {
              title: `${item.author} · ${item.where}`,
              body: truncate(item.text),
              url: `#/messages?${new URLSearchParams({ c: item.conversation })}`,
              tag: `messages:${item.conversation}`,
            }
            for (const memberId of plan.chatMembers)
              queue(`messages|${item.conversation}:${item.message}`, memberId, message)
          }
        }
      } catch (err) {
        this.#o.log.warn({ err, tenantId }, 'push could not read the chat feed')
      }
    }

    const fresh = [...sends].filter(([id]) => !memory.seen.has(id))
    for (const [id] of fresh) memory.seen.add(id)
    while (memory.seen.size > SEEN_MAX) memory.seen.delete(memory.seen.values().next().value as string)
    if (!memory.primed) {
      memory.primed = true
      return
    }
    for (const [id, { message, members }] of fresh) {
      const toasted = toasts
        ? sendToasts(toasts.sessions, machines, members, id, message, toasts.origin)
        : new Set<string>()
      // A parked run is the alert rule run.attention (alerts/rules.ts): each device's preferences for it apply here.
      const keep = id.startsWith('flow-runs|')
        ? (d: { prefs: unknown }) =>
            deviceDecision(
              readPrefs(d.prefs),
              { rule: 'run.attention', severity: 'high' },
              Date.now(),
              plan.timezone,
            ) === 'send'
        : undefined
      await deliver(
        db,
        this.#o.vault,
        tenantId,
        [...members],
        message,
        this.#o.fetch ?? platformPushFetch,
        toasted,
        keep,
      )
    }
  }
}
