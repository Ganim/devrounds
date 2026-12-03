import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { type DirectoryPerson, messagingDirectory } from '../engines/messaging/service.ts'
import { DevRoundsError, fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type Trx } from '../planning/resolve.ts'
import type { Vault } from '../secrets/vault.ts'

// Where a project's RFRs go and who they mention (P5-T111; cx-env pr-store.ts PrSlackSettings and pr-panel.ts
// saveSettings), set on the PRs screen at #prs/ajustes. One row per project: the team shares where its reviews are
// asked. People are typed by name (as in the chat service, or a handle) and turned into person ids on save when
// messaging is ready; a name that stays unresolved is kept and named in the answer, and the composer resolves it again
// against the people list it already holds.
//
// The channel of a pull request is its task key's prefix in `channels` (FLOWS-12 → FLOWS); cx-env's second rule, a
// channel per touched path, is Clickmax's own table and stays out: without a prefix the person picks in the composer.

export type MentionRef = { name: string; id: string | null }
export type ReviewSettings = {
  channels: Record<string, string>
  mentions: MentionRef[]
  channelMentions: Record<string, MentionRef[]>
}
export type ReviewSettingsInput = {
  channels: Record<string, string>
  mentions: string[]
  channelMentions: Record<string, string[]>
}
export type SavedReviewSettings = {
  settings: ReviewSettings
  unresolved: { name: string; reason: string }[]
  // Why no name could be looked up (messaging not set up, the service down); null when the lookup ran.
  lookupError: string | null
}

const EMPTY: ReviewSettings = { channels: {}, mentions: [], channelMentions: {} }
const PREFIX = /^[A-Z][A-Z0-9]{0,19}$/
const CHANNEL = /^[a-z0-9][a-z0-9._-]{0,79}$/
const MAX_ENTRIES = 50
const MAX_NAME = 120

/** Lowercase without accents or spaces at the ends: "João Cabral" matches "joao cabral" (cx-env prFold). */
export const fold = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase()

/** A channel as typed in the settings: without the leading `#`, lowercase. */
export const channelName = (s: string): string => s.trim().replace(/^#/, '').toLowerCase()

/** The task key's prefix: FLOWS of FLOWS-2347, P5 of P5-T23; null for anything else. */
export const keyPrefix = (key: string | null): string | null =>
  /^([A-Z][A-Z0-9]*)-[A-Z0-9-]*\d$/.exec(key ?? '')?.[1] ?? null

/** The channel the settings route a task key to, or null. */
export const channelForKey = (settings: ReviewSettings, key: string | null): string | null => {
  const prefix = keyPrefix(key)
  return prefix === null ? null : (settings.channels[prefix] ?? null)
}

/** Who an RFR mentions in `channel`: the channel's override, else the default list (cx-env mentionsFor). */
export const mentionsFor = (settings: ReviewSettings, channel: string): MentionRef[] =>
  settings.channelMentions[channel] ?? settings.mentions

/** The one person whose name, real name or handle is `name` (accents and case ignored), else null. */
export function personNamed(people: DirectoryPerson[], name: string): DirectoryPerson | null {
  const want = fold(name)
  const hits = people.filter((p) => [p.name, p.realName ?? '', p.handle].some((n) => n !== '' && fold(n) === want))
  return hits.length === 1 ? (hits[0] as DirectoryPerson) : null
}

function names(path: string, list: unknown): string[] {
  if (!Array.isArray(list) || list.length > MAX_ENTRIES)
    fail('DR101', { path, reason: `must be up to ${MAX_ENTRIES} names` })
  const out: string[] = []
  for (const raw of list) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name === '' || name.length > MAX_NAME)
      fail('DR101', { path, reason: `a name must be 1..${MAX_NAME} characters` })
    if (!out.some((n) => fold(n) === fold(name))) out.push(name)
  }
  return out
}

/** The settings as sent by the screen, checked; channel names lose their `#`, prefixes are upper case. */
export function parseSettings(input: ReviewSettingsInput): ReviewSettingsInput {
  const channels: Record<string, string> = {}
  const pairs = Object.entries(input.channels ?? {})
  if (pairs.length > MAX_ENTRIES) fail('DR101', { path: '/channels', reason: `must be up to ${MAX_ENTRIES} prefixes` })
  for (const [rawPrefix, rawChannel] of pairs) {
    const prefix = rawPrefix.trim().toUpperCase()
    const channel = channelName(String(rawChannel))
    if (!PREFIX.test(prefix)) fail('DR101', { path: '/channels', reason: `${rawPrefix} is not a task key prefix` })
    if (!CHANNEL.test(channel)) fail('DR101', { path: '/channels', reason: `${rawChannel} is not a channel name` })
    channels[prefix] = channel
  }
  const overrides = Object.entries(input.channelMentions ?? {})
  if (overrides.length > MAX_ENTRIES) {
    fail('DR101', { path: '/channelMentions', reason: `must be up to ${MAX_ENTRIES} channels` })
  }
  const channelMentions: Record<string, string[]> = {}
  for (const [rawChannel, list] of overrides) {
    const channel = channelName(rawChannel)
    if (!CHANNEL.test(channel))
      fail('DR101', { path: '/channelMentions', reason: `${rawChannel} is not a channel name` })
    channelMentions[channel] = names('/channelMentions', list)
  }
  return { channels, mentions: names('/mentions', input.mentions), channelMentions }
}

function stored(value: unknown): ReviewSettings {
  const v = (value ?? {}) as Partial<ReviewSettings>
  return {
    channels: v.channels ?? {},
    mentions: v.mentions ?? [],
    channelMentions: v.channelMentions ?? {},
  }
}

export async function settingsOf(trx: Trx, projectId: string): Promise<ReviewSettings> {
  const row = await trx
    .selectFrom('pull_request_review_settings')
    .select('settings')
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  return row ? stored(row.settings) : EMPTY
}

/** The project's settings; any member reads them. */
export function reviewSettings(ctx: Ctx, projectKey: string): Promise<{ settings: ReviewSettings }> {
  return run(ctx, async (trx) => ({ settings: await settingsOf(trx, (await findProject(trx, projectKey)).id) }))
}

/**
 * Saves the settings (a human's change, DR453). A name that did not change keeps the id already learnt; the new names
 * are looked up in the chat service's people list, and the ones that match nobody or several people are saved anyway
 * and listed in `unresolved`.
 */
export async function saveReviewSettings(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  input: ReviewSettingsInput,
): Promise<SavedReviewSettings> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'change where review requests are posted' })
  const parsed = parseSettings(input)
  const old = await reviewSettings(ctx, projectKey)
  const known = new Map<string, string>()
  for (const m of [...old.settings.mentions, ...Object.values(old.settings.channelMentions).flat()]) {
    if (m.id !== null) known.set(fold(m.name), m.id)
  }
  const all = [...parsed.mentions, ...Object.values(parsed.channelMentions).flat()]
  let people: DirectoryPerson[] | null = null
  let lookupError: string | null = null
  if (all.some((name) => !known.has(fold(name)))) {
    try {
      people = (await messagingDirectory(db, vault, ctx)).people
    } catch (err) {
      if (!(err instanceof DevRoundsError)) throw err
      lookupError = err.message
    }
  }
  const unresolved: { name: string; reason: string }[] = []
  const ref = (name: string): MentionRef => {
    const id = known.get(fold(name)) ?? (people === null ? null : (personNamed(people, name)?.id ?? null))
    if (id === null && people !== null && !unresolved.some((u) => fold(u.name) === fold(name))) {
      const several = people.filter((p) =>
        [p.name, p.realName ?? '', p.handle].some((n) => n !== '' && fold(n) === fold(name)),
      ).length
      unresolved.push({ name, reason: several > 1 ? 'more than one person has this name' : 'nobody has this name' })
    }
    return { name, id }
  }
  const settings: ReviewSettings = {
    channels: parsed.channels,
    mentions: parsed.mentions.map(ref),
    channelMentions: Object.fromEntries(
      Object.entries(parsed.channelMentions).map(([channel, list]) => [channel, list.map(ref)]),
    ),
  }
  await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const json = JSON.stringify(settings)
    await trx
      .insertInto('pull_request_review_settings')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, settings: json, updated_by: ctx.actor.id })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'project_id'])
          .doUpdateSet({ settings: json, updated_by: ctx.actor.id, updated_at: new Date() }),
      )
      .execute()
  })
  return { settings, unresolved, lookupError }
}
