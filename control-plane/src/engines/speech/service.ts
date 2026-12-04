import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type Ctx, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { type Resolved, redactor } from '../../secrets/redact.ts'
import { missingProviderSecrets, resolveProviderSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import type { HubIo, ProviderRequest } from '../hub/contract.ts'
import { httpFor } from '../hub/http.ts'
import { type ProviderSettings, providerSettings } from '../hub/settings.ts'
import { speechProvidersFor } from '../registry.ts'
import type { SpeechProvider, SpeechStep } from './contract.ts'

// Voice input (contract.ts): which provider serves each step for a tenant, and the two calls. A step is served by the
// first provider, in the registry's order, that is enabled, has its settings and has every secret set and granted to
// it; none ready is DR315 naming the first enabled one and what it lacks, which is what the composer shows as "not
// configured". Only a human member dictates (DR453): a run has no microphone, and each call is billed by a provider.
// Nothing is stored: the recording and the text pass through, and only the secret read leaves a secret_uses row.

const WAV_HEADER_BYTES = 44
const SAMPLE_RATE = 16_000
const BYTES_PER_SECOND = SAMPLE_RATE * 2
export const MIN_SECONDS = 0.5
// cx-env's limit: a longer note is better split, and five minutes of this WAV is 9.6 MB, which a provider takes whole.
export const MAX_SECONDS = 300
export const MAX_WAV_BYTES = WAV_HEADER_BYTES + MAX_SECONDS * BYTES_PER_SECOND
export const MAX_TRANSCRIPT_CHARS = 20_000

export type StepStatus = { provider: string; ready: boolean; reason: string | null }
// transcribers: every transcriber, ready or not, for the composer's voice picker (P5-T47); the member's pick is sent
// as /transcribe?provider=<id> and kept in their prefs by the web, never here.
export type SpeechStatus = {
  transcribe: StepStatus
  polish: StepStatus
  transcribers: Array<StepStatus & { local: boolean; usage: { used: number; limit: number } | null }>
}

/** `2026-12-03` for the UTC day of `now`: the day a vendor's daily free tier resets on. */
export const utcDay = (now: Date): string => now.toISOString().slice(0, 10)

async function usedToday(trx: Trx, provider: SpeechProvider): Promise<{ used: number; limit: number } | null> {
  if (!provider.dailyLimit) return null
  const row = await trx
    .selectFrom('speech_usage')
    .select('units')
    .where('provider', '=', provider.manifest.id)
    .where('day', '=', utcDay(new Date()))
    .executeTakeFirst()
  return { used: Math.round(row?.units ?? 0), limit: provider.dailyLimit.units }
}

/** The duration of `wav`, or DR101 when it is not the 16 kHz mono 16-bit PCM WAV the contract promises a provider. */
export function wavSeconds(wav: Buffer): number {
  const shape = 'must be 16 kHz mono 16-bit PCM WAV with a 44-byte header'
  const ascii = (at: number) => wav.toString('latin1', at, at + 4)
  const fits =
    wav.length >= WAV_HEADER_BYTES &&
    ascii(0) === 'RIFF' &&
    ascii(8) === 'WAVE' &&
    ascii(12) === 'fmt ' &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt32LE(24) === SAMPLE_RATE &&
    wav.readUInt16LE(34) === 16 &&
    ascii(36) === 'data' &&
    wav.readUInt32LE(40) === wav.length - WAV_HEADER_BYTES
  if (!fits) fail('DR101', { path: '/', reason: shape })
  const seconds = (wav.length - WAV_HEADER_BYTES) / BYTES_PER_SECOND
  if (seconds < MIN_SECONDS) fail('DR101', { path: '/', reason: `is shorter than ${MIN_SECONDS} s` })
  if (seconds > MAX_SECONDS) fail('DR101', { path: '/', reason: `is longer than ${MAX_SECONDS} s` })
  return seconds
}

type Pick = { provider: SpeechProvider; settings: ProviderSettings; reason: string | null }

// `only`: the member's pick, the one provider tried; without it the first ready one.
async function pick(trx: Trx, step: SpeechStep, only?: string): Promise<Pick> {
  let first: Pick | null = null
  const candidates = speechProvidersFor(step).filter((provider) => only === undefined || provider.manifest.id === only)
  if (candidates.length === 0) fail('DR101', { path: '/provider', reason: `no ${step} provider ${only}` })
  for (const provider of candidates) {
    const settings = await providerSettings(trx, provider)
    if (!settings.enabled) continue
    const required = provider.manifest.secrets.filter((s) => s.optional !== true).map((s) => s.name)
    const missing = await missingProviderSecrets(trx, provider.manifest.id, required, null)
    const reason =
      provider.notReady?.(settings.config) ??
      (missing.length === 0
        ? null
        : `vault secret ${missing.join(', ')} is not set or not granted to provider ${provider.manifest.id}`)
    if (reason === null) return { provider, settings, reason }
    first ??= { provider, settings, reason }
  }
  // Every provider of the step is registered; all of them disabled reads as the first one disabled.
  return (
    first ?? {
      provider: candidates[0],
      settings: { enabled: false, config: {} },
      reason: 'it is disabled',
    }
  )
}

const view = ({ provider, reason }: Pick): StepStatus => ({
  provider: provider.manifest.id,
  ready: reason === null,
  reason,
})

/** Whether each step has a provider ready, for the composer's mic. Any member reads it; no value is read. */
export function speechStatus(ctx: TenantCtx): Promise<SpeechStatus> {
  return run(ctx, async (trx) => {
    const transcribers = []
    for (const provider of speechProvidersFor('transcribe')) {
      const picked = await pick(trx, 'transcribe', provider.manifest.id)
      transcribers.push({ ...view(picked), local: provider.local === true, usage: await usedToday(trx, provider) })
    }
    return {
      transcribe: view(await pick(trx, 'transcribe')),
      polish: view(await pick(trx, 'polish')),
      transcribers,
    }
  })
}

const requireHuman = (ctx: Ctx) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'dictate' })
}

/**
 * Runs `step` on the tenant's ready provider: its io reads only the provider's manifest secrets (secret_uses rows
 * naming the member), sends through the hub's bounded HTTP (no transaction is open meanwhile), and every value it read
 * is redacted from the error it may end with.
 */
async function callStep<T>(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  step: SpeechStep,
  call: (provider: SpeechProvider, io: HubIo) => Promise<T>,
  only?: string,
): Promise<T> {
  requireHuman(ctx)
  const picked = await run(ctx, (trx) => pick(trx, step, only))
  const id = picked.provider.manifest.id
  if (picked.reason !== null) fail('DR315', { provider: id, reason: picked.reason })
  const resolved: Resolved[] = []
  const requests: ProviderRequest[] = []
  const failure = (reason: string): never => fail('DR506', { provider: id, tool: step, reason })
  const io: HubIo = {
    config: picked.settings.config,
    secret: async (name) => {
      if (!picked.provider.manifest.secrets.some((secret) => secret.name === name)) {
        fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
      }
      const secret = await withTenant(db, ctx.tenantId, (trx) =>
        resolveProviderSecret(trx, vault, ctx.tenantId, {
          name,
          provider: id,
          tool: step,
          runId: null,
          projectId: null,
          taskId: null,
          memberId: ctx.actor.id,
        }),
      )
      resolved.push(secret)
      return secret.value
    },
    http: httpFor(requests, failure),
    failure,
  }
  try {
    return await call(picked.provider, io)
  } catch (err) {
    if (err instanceof DevRoundsError) {
      const redact = redactor(resolved)
      throw new DevRoundsError(err.code, JSON.parse(redact(JSON.stringify(err.data) ?? 'null')))
    }
    throw err
  }
}

/** The text of a recording (wavSeconds checks it first); empty when the provider heard no speech. */
export async function transcribe(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  wav: Buffer,
  provider?: string,
): Promise<{ text: string; provider: string }> {
  // Before the audio is read: an agent is DR453 whatever it sent.
  requireHuman(ctx)
  const seconds = wavSeconds(wav)
  return callStep(
    db,
    vault,
    ctx,
    'transcribe',
    async (provider, io) => {
      const text = await (provider.transcribe as NonNullable<SpeechProvider['transcribe']>)({ wav, seconds }, io)
      const limit = provider.dailyLimit
      if (limit) {
        const units = (seconds / 60) * limit.perAudioMinute
        await run(ctx, (trx) =>
          trx
            .insertInto('speech_usage')
            .values({ tenant_id: ctx.tenantId, provider: provider.manifest.id, day: utcDay(new Date()), units })
            .onConflict((oc) =>
              oc
                .columns(['tenant_id', 'provider', 'day'])
                .doUpdateSet((eb) => ({ units: eb('speech_usage.units', '+', units) })),
            )
            .execute(),
        )
      }
      return { text, provider: provider.manifest.id }
    },
    provider,
  )
}

/** A raw transcript cleaned up for the composer. */
export function polish(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  transcript: string,
): Promise<{ text: string; provider: string }> {
  if (transcript.trim() === '') fail('DR101', { path: '/text', reason: 'is empty' })
  return callStep(db, vault, ctx, 'polish', async (provider, io) => ({
    text: await (provider.polish as NonNullable<SpeechProvider['polish']>)(transcript, io),
    provider: provider.manifest.id,
  }))
}
