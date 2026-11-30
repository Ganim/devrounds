import { randomBytes } from 'node:crypto'
import { fail } from '../../errors/error.ts'
import { type Ctx, run } from '../../planning/resolve.ts'
import { storeManagedSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { findHubProvider, findUserLoginSource, listUserLoginSources } from '../registry.ts'
import { intakeIo } from '../webhooks/io.ts'
import type { UserGrant, UserLoginSource } from './contract.ts'

// A human member's device-flow login (contract.ts), in two calls: `startUserLogin` asks the service for a code and
// returns it with a login id; `pollUserLogin` asks the service whether the human approved it, no more often than the
// service's interval, and on approval stores the token and refresh token in the vault. The device code never leaves
// the control plane (whoever holds it takes the token once the human approves): it waits here, in memory, under the
// login id, which only the member who started the login may poll. A restarted control plane forgets pending logins;
// the human starts again.

const MAX_PENDING = 256
// RFC 8628 §3.5: each slow_down adds 5 s to the interval.
const SLOW_DOWN_STEP_S = 5

type Pending = {
  tenantId: string
  memberId: string
  source: UserLoginSource
  deviceCode: string
  intervalS: number
  nextPollAt: number
  expiresAt: number
}

const pending = new Map<string, Pending>()

export type LoginStart = {
  login: string
  provider: string
  userCode: string
  verificationUri: string
  intervalS: number
  expiresAt: string
}

export type LoginAnswer =
  | { status: 'pending'; intervalS: number }
  | { status: 'done'; provider: string; account: string | null; secret: string; expiresAt: string | null }

function requireHuman(ctx: Ctx): void {
  // A login acts as a person on the service, so only that person starts or completes it.
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'log in to a provider' })
}

function sourceOf(id: string): UserLoginSource {
  return (
    findUserLoginSource(id) ??
    fail('DR101', {
      path: '/provider',
      reason: `no user login for ${id}; known: ${listUserLoginSources()
        .map((s) => s.id)
        .join(', ')}`,
    })
  )
}

async function loginIo(ctx: Ctx, vault: Vault, source: UserLoginSource) {
  const provider = findHubProvider(source.id) ?? fail('DR201', { kind: 'provider', key: source.id })
  const io = await intakeIo(ctx.db, vault, ctx.tenantId, provider, 'user-login')
  const notReady = source.notReady(io.io.config)
  if (notReady !== null) fail('DR315', { provider: source.id, reason: notReady })
  return io
}

/** Starts a login of the calling human member to `provider`'s service. DR453 for a non-human, DR315 unconfigured. */
export async function startUserLogin(ctx: Ctx, vault: Vault, provider: string, now = Date.now()): Promise<LoginStart> {
  requireHuman(ctx)
  const source = sourceOf(provider)
  const { io } = await loginIo(ctx, vault, source)
  const device = await source.start(io)
  const login = `drl_${randomBytes(16).toString('base64url')}`
  const expiresAt = now + device.expiresInS * 1000
  for (const [id, entry] of pending) if (entry.expiresAt <= now) pending.delete(id)
  if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string)
  pending.set(login, {
    tenantId: ctx.tenantId,
    memberId: ctx.actor.id,
    source,
    deviceCode: device.deviceCode,
    intervalS: device.intervalS,
    nextPollAt: now + device.intervalS * 1000,
    expiresAt,
  })
  return {
    login,
    provider: source.id,
    userCode: device.userCode,
    verificationUri: device.verificationUri,
    intervalS: device.intervalS,
    expiresAt: new Date(expiresAt).toISOString(),
  }
}

// The token and, when the service gave one, its refresh token, as provider-kept tenant-wide secrets. The refresh
// token is granted to the provider (its refresh reads it); the token is granted by a human to the job types that
// need it, like any secret.
async function storeGrant(ctx: Ctx, vault: Vault, source: UserLoginSource, grant: UserGrant): Promise<void> {
  await run(ctx, async (trx) => {
    const managed = { managedBy: source.id, memberId: ctx.actor.id }
    await storeManagedSecret(trx, vault, ctx.tenantId, {
      ...managed,
      name: source.token,
      value: grant.token,
      expiresAt: grant.expiresAt,
    })
    if (grant.refreshToken !== null) {
      await storeManagedSecret(trx, vault, ctx.tenantId, {
        ...managed,
        name: source.refresh,
        value: grant.refreshToken,
        expiresAt: grant.refreshExpiresAt,
        grantProvider: true,
      })
    }
  })
}

/**
 * Whether login `login` was approved: pending (poll again after `intervalS`), or done with the token stored as vault
 * secret `secret`. DR201 for a login of another member or tenant, or one this control plane does not hold; DR321 when
 * it ended (expired, denied, the service refused it).
 */
export async function pollUserLogin(ctx: Ctx, vault: Vault, login: string, now = Date.now()): Promise<LoginAnswer> {
  requireHuman(ctx)
  const entry = pending.get(login)
  if (!entry || entry.tenantId !== ctx.tenantId || entry.memberId !== ctx.actor.id) {
    fail('DR201', { kind: 'login', key: login })
  }
  if (now >= entry.expiresAt) {
    pending.delete(login)
    fail('DR321', { login, reason: 'the code expired before it was approved' })
  }
  if (now < entry.nextPollAt) return { status: 'pending', intervalS: entry.intervalS }
  const { source } = entry
  const { io } = await loginIo(ctx, vault, source)
  const answer = await source.poll(io, entry.deviceCode)
  if (answer.status === 'pending' || answer.status === 'slow_down') {
    if (answer.status === 'slow_down') entry.intervalS += SLOW_DOWN_STEP_S
    entry.nextPollAt = now + entry.intervalS * 1000
    return { status: 'pending', intervalS: entry.intervalS }
  }
  pending.delete(login)
  if (answer.status === 'ended') fail('DR321', { login, reason: answer.reason })
  const { grant } = answer
  // The device code is spent: the token is stored before anything else can fail, and the account name is only for
  // the answer, so a failed lookup leaves it unknown instead of losing an approved login (or rolling back its write).
  await storeGrant(ctx, vault, source, grant)
  const account = await source.whoami(io, grant.token).catch(() => null)
  return {
    status: 'done',
    provider: source.id,
    account,
    secret: source.token,
    expiresAt: grant.expiresAt === null ? null : grant.expiresAt.toISOString(),
  }
}
