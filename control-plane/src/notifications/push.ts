import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { type Ctx, run, type Trx } from '../planning/resolve.ts'
import { resolveProviderSecret, storeManagedSecret } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { isDesktopDevice, sendToasts, toastMachines } from './toast.ts'
import {
  endpointAllowed,
  generateVapid,
  type PushFetch,
  type PushMessage,
  parseVapid,
  sendPush,
  type VapidKeys,
} from './web-push.ts'

// Web push for members (P5-T23, parity row 8): a member's browsers subscribe from the web, and the push loop
// (loop.ts) tells them what the dock shows (dock.ts sources) while no tab is open.
//
// The install's VAPID key pair is a vault secret, PUSH_SECRET, kept by PUSH_PROVIDER (secrets.managed_by): created
// the first time a human opens the push settings, never typed by anyone, readable only by that subject. Why the vault
// and not server.json: it is tenant data (P6 runs one control plane for many tenants, each with its own pair), it is
// encrypted under the KEK like every other credential, and each read leaves a secret_uses row. A process reads it once
// and keeps it in memory. Losing it (the secret removed) means every device subscribes again: the push services
// refuse a different key, and the settings page offers the subscribe button again.

export const PUSH_SECRET = 'web-push-vapid'
export const PUSH_PROVIDER = 'web-push'

/** The dock's sources a member may have pushed (dock.ts); the pref lists those turned on, all of them when unset. */
export const PUSH_SOURCES = ['messages', 'flow-runs', 'questions'] as const
export type PushSource = (typeof PUSH_SOURCES)[number]
export const PUSH_PREF = 'push.sources'
/**
 * The Fluxo Alertas "Pausar alertas" (P5-T86): a member's pause of their pushes in one project, `{ reason, by, at }`;
 * null or unset is not paused. The push loop sends them nothing from that project while it is set; toasts go too.
 */
export const PUSH_PAUSE_PREF = 'push.paused'
export type PushPause = { reason: string; by: string; at: number }

export function pushPauseOf(value: unknown): PushPause | null {
  if (value === null || typeof value !== 'object') return null
  const v = value as Partial<PushPause>
  return typeof v.reason === 'string' && typeof v.by === 'string' && typeof v.at === 'number'
    ? { reason: v.reason, by: v.by, at: v.at }
    : null
}

// Sends that fail in a row (not a 404/410) before the device is dropped: a browser uninstalled without telling.
const MAX_FAILURES = 5
// A member's devices; more is a leak of old subscriptions, not more people.
const MAX_DEVICES = 20
const DEFAULT_SUBJECT = 'https://devrounds.localhost'

type StoredKeys = VapidKeys & { subject: string }

const keyCache = new Map<string, StoredKeys>()

async function readKeys(trx: Trx, vault: Vault, tenantId: string, memberId: string | null): Promise<StoredKeys | null> {
  try {
    const secret = await resolveProviderSecret(trx, vault, tenantId, {
      name: PUSH_SECRET,
      provider: PUSH_PROVIDER,
      tool: 'push-keys',
      runId: null,
      projectId: null,
      taskId: null,
      memberId,
    })
    const keys = parseVapid(secret.value) as StoredKeys | null
    return keys ? { ...keys, subject: typeof keys.subject === 'string' ? keys.subject : DEFAULT_SUBJECT } : null
  } catch (err) {
    if (err instanceof DevRoundsError && err.code === 'DR201') return null
    throw err
  }
}

/**
 * The tenant's key pair, or null when none exists yet. With `create` (a human member, `origin` the web's https origin
 * when it has one), a missing pair is generated and stored. Two first visits at once both try; the second insert
 * loses on the secret's unique name and reads the winner's pair instead.
 */
export async function pushKeys(
  db: Kysely<Database>,
  vault: Vault,
  tenantId: string,
  create: { memberId: string; origin: string | null } | null,
): Promise<StoredKeys | null> {
  const cached = keyCache.get(tenantId)
  if (cached) return cached
  const found = await withTenant(db, tenantId, (trx) => readKeys(trx, vault, tenantId, create?.memberId ?? null))
  if (found || !create) {
    if (found) keyCache.set(tenantId, found)
    return found
  }
  const generated: StoredKeys = {
    ...(await generateVapid()),
    subject: create.origin?.startsWith('https://') ? create.origin : DEFAULT_SUBJECT,
  }
  try {
    await withTenant(db, tenantId, (trx) =>
      storeManagedSecret(trx, vault, tenantId, {
        name: PUSH_SECRET,
        value: JSON.stringify(generated),
        expiresAt: null,
        managedBy: PUSH_PROVIDER,
        memberId: create.memberId,
        grantProvider: true,
      }),
    )
  } catch (err) {
    const raced = await withTenant(db, tenantId, (trx) => readKeys(trx, vault, tenantId, create.memberId))
    if (!raced) throw err
    keyCache.set(tenantId, raced)
    return raced
  }
  keyCache.set(tenantId, generated)
  return generated
}

/** Forgets the cached pairs (tests; a secret removed by hand takes a restart otherwise). */
export function forgetPushKeys(): void {
  keyCache.clear()
}

export type PushDevice = { id: string; label: string; createdAt: Date; lastOkAt: Date | null; failures: number }

export type PushStatus = {
  ready: boolean
  // Why not, when not ready (no key encryption key, the secret set by hand to something else).
  reason: string | null
  publicKey: string | null
  devices: PushDevice[]
}

const deviceColumns = ['id', 'label', 'created_at', 'last_ok_at', 'failures'] as const

const deviceView = (row: {
  id: string
  label: string
  created_at: Date
  last_ok_at: Date | null
  failures: number
}): PushDevice => ({
  id: row.id,
  label: row.label,
  createdAt: row.created_at,
  lastOkAt: row.last_ok_at,
  failures: row.failures,
})

/**
 * Push for the calling member: the public key a browser subscribes with and the member's own devices, never another
 * member's. A human's first visit creates the tenant's pair (pushKeys); an agent only reads.
 */
export async function pushStatus(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  origin: string | null,
): Promise<PushStatus> {
  let keys: StoredKeys | null = null
  let reason: string | null = null
  try {
    keys = await pushKeys(
      db,
      vault,
      ctx.tenantId,
      ctx.actor.kind === 'human' ? { memberId: ctx.actor.id, origin } : null,
    )
    if (!keys) reason = 'no key pair yet: a human member opens the push settings to create it'
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    reason = explain(err.code, err.data).text
  }
  const devices = await run(ctx, (trx) =>
    trx
      .selectFrom('push_subscriptions')
      .select(deviceColumns)
      .where('member_id', '=', ctx.actor.id)
      .orderBy('created_at', 'desc')
      .execute(),
  )
  return { ready: keys !== null, reason, publicKey: keys?.publicKey ?? null, devices: devices.map(deviceView) }
}

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

export type SubscriptionInput = { endpoint: string; p256dh: string; auth: string; label: string }

/**
 * Stores this browser's subscription for the calling member (human only). The endpoint names the browser, so the
 * same browser subscribing again (new keys after the old pair was lost, or another member signed in on it) replaces
 * its row instead of adding one.
 */
export function subscribe(ctx: Ctx, input: SubscriptionInput): Promise<PushDevice> {
  requireHuman(ctx, 'subscribe a device to push')
  if (!endpointAllowed(input.endpoint)) {
    fail('DR101', { path: '/endpoint', reason: 'is not the https address of a known push service' })
  }
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(input.p256dh)) fail('DR101', { path: '/p256dh', reason: 'is not a P-256 key' })
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(input.auth)) fail('DR101', { path: '/auth', reason: 'is not an auth secret' })
  const label = input.label.trim().slice(0, 100) || 'Browser'
  return run(ctx, async (trx) => {
    const { count } = await trx
      .selectFrom('push_subscriptions')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('member_id', '=', ctx.actor.id)
      .where('endpoint', '<>', input.endpoint)
      .executeTakeFirstOrThrow()
    if (Number(count) >= MAX_DEVICES) {
      fail('DR101', { path: '/endpoint', reason: `you have ${MAX_DEVICES} devices; remove one first` })
    }
    const values = { member_id: ctx.actor.id, p256dh: input.p256dh, auth: input.auth, label, failures: 0 }
    const row = await trx
      .insertInto('push_subscriptions')
      .values({ tenant_id: ctx.tenantId, endpoint: input.endpoint, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'endpoint']).doUpdateSet(values))
      .returning(deviceColumns)
      .executeTakeFirstOrThrow()
    return deviceView(row)
  })
}

/** Removes one of the calling member's devices; another member's, or another tenant's, is DR201 like a missing one. */
export function unsubscribe(ctx: Ctx, id: string): Promise<{ id: string }> {
  requireHuman(ctx, 'remove a push device')
  return run(ctx, async (trx) => {
    const removed = /^[0-9a-f-]{36}$/.test(id)
      ? await trx
          .deleteFrom('push_subscriptions')
          .where('id', '=', id)
          .where('member_id', '=', ctx.actor.id)
          .returning('id')
          .executeTakeFirst()
      : undefined
    if (!removed) fail('DR201', { kind: 'push device', key: id })
    return { id }
  })
}

export type DeliveryResult = { sent: number; failed: number; removed: number }

/**
 * Sends `message` to every device of `memberIds` in the tenant and records each outcome: a delivered device's
 * last_ok_at, a failed one's count, a gone one (404/410, or MAX_FAILURES in a row) deleted. No key pair yet: nothing.
 * The desktop devices of the members in `toasted` are skipped: their executor showed the toast (toast.ts).
 */
export async function deliver(
  db: Kysely<Database>,
  vault: Vault,
  tenantId: string,
  memberIds: string[],
  message: PushMessage,
  fetch: PushFetch,
  toasted: ReadonlySet<string> = new Set(),
  // Which of those devices take this message: the alert policy's audience, each device's preferences (alerts/prefs.ts).
  keep: (device: { id: string; prefs: unknown }) => boolean = () => true,
): Promise<DeliveryResult> {
  const result: DeliveryResult = { sent: 0, failed: 0, removed: 0 }
  if (memberIds.length === 0) return result
  const keys = await pushKeys(db, vault, tenantId, null)
  if (!keys) return result
  const rows = await withTenant(db, tenantId, (trx) =>
    trx
      .selectFrom('push_subscriptions')
      .select(['id', 'member_id', 'label', 'endpoint', 'p256dh', 'auth', 'failures', 'prefs'])
      .where('member_id', 'in', memberIds)
      .execute(),
  )
  const devices = rows.filter(
    (device) => keep(device) && !(toasted.has(device.member_id) && isDesktopDevice(device.label)),
  )
  const now = Date.now()
  // One message to a member's handful of devices: sent together, each answer recorded on its own row.
  const outcomes = await Promise.all(
    devices.map(async (device) => ({
      device,
      outcome: await sendPush(device, message, { keys, subject: keys.subject, now, fetch }),
    })),
  )
  await withTenant(db, tenantId, async (trx) => {
    for (const { device, outcome } of outcomes) {
      if (outcome.kind === 'ok') {
        result.sent += 1
        await trx
          .updateTable('push_subscriptions')
          .set({ last_ok_at: new Date(now), failures: 0 })
          .where('id', '=', device.id)
          .execute()
      } else if (outcome.kind === 'gone' || device.failures + 1 >= MAX_FAILURES) {
        result.removed += 1
        await trx.deleteFrom('push_subscriptions').where('id', '=', device.id).execute()
      } else {
        result.failed += 1
        await trx
          .updateTable('push_subscriptions')
          .set({ failures: device.failures + 1 })
          .where('id', '=', device.id)
          .execute()
      }
    }
  })
  return result
}

export type TestResult = DeliveryResult & { toasts: number }

/**
 * A test notification to the calling member (human only), so the settings page proves the setup: a toast on each of
 * their live machines (toast.ts), and the web push to their devices, desktop ones skipped when a toast went out.
 */
export async function sendTestPush(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  fetch: PushFetch,
  toasts: { sessions: Sessions; origin: string } | null = null,
): Promise<TestResult> {
  requireHuman(ctx, 'send a test notification')
  const message = {
    title: 'DevRounds',
    body: 'Notifications reach this device.',
    url: '#/notifications',
    tag: 'push-test',
  }
  let toasted = new Set<string>()
  let sentToasts = 0
  if (toasts) {
    const machines = await toastMachines(db, toasts.sessions, ctx.tenantId)
    toasted = sendToasts(toasts.sessions, machines, [ctx.actor.id], `push-test|${Date.now()}`, message, toasts.origin)
    sentToasts = machines.get(ctx.actor.id)?.length ?? 0
  }
  const delivered = await deliver(db, vault, ctx.tenantId, [ctx.actor.id], message, fetch, toasted)
  return { ...delivered, toasts: toasted.size === 0 ? 0 : sentToasts }
}

/**
 * The Fluxo screen's "Enviar resumo agora" (P5-T80): `message` to every human member of the tenant, as cx-env sends its
 * digest to every activated device; a toast on each of their live machines, the web push to their devices (desktop
 * ones skipped where a toast went out). A human's click (DR453).
 */
export async function sendDigestPush(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  message: PushMessage,
  fetch: PushFetch,
  toasts: { sessions: Sessions; origin: string },
): Promise<TestResult> {
  requireHuman(ctx, 'send the digest')
  const humans = (
    await withTenant(db, ctx.tenantId, (trx) =>
      trx.selectFrom('members').select('id').where('kind', '=', 'human').execute(),
    )
  ).map((m) => m.id)
  const machines = await toastMachines(db, toasts.sessions, ctx.tenantId)
  const toasted = sendToasts(toasts.sessions, machines, humans, `flow-digest|${Date.now()}`, message, toasts.origin)
  const delivered = await deliver(db, vault, ctx.tenantId, humans, message, fetch, toasted)
  return { ...delivered, toasts: [...toasted].reduce((n, id) => n + (machines.get(id)?.length ?? 0), 0) }
}

/** The sources member `memberId` wants pushed in project `projectId`: their `push.sources` pref, every source when unset. */
export function wantedSources(value: unknown): Set<PushSource> {
  if (!Array.isArray(value)) return new Set(PUSH_SOURCES)
  return new Set(PUSH_SOURCES.filter((source) => value.includes(source)))
}
