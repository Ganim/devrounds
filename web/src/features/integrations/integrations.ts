import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

/** One word and tone for what a provider still lacks before its tools can run, in the order a call would fail. */
export function providerState(p: ProviderJson): { tone: Tone; label: string } {
  if (!p.enabled) return { tone: 'idle', label: 'disabled' }
  if (p.missingSecrets.length > 0) return { tone: 'warn', label: 'needs secret' }
  if (p.notReady !== null) return { tone: 'warn', label: 'not ready' }
  if (p.lastCall && p.lastCall.outcome === 'error') return { tone: 'danger', label: 'last call failed' }
  return { tone: 'ok', label: 'ready' }
}

const OUTCOME: Record<string, Tone> = { ok: 'ok', error: 'danger', refused: 'warn' }
export const outcomeTone = (outcome: string): Tone => OUTCOME[outcome] ?? 'neutral'

const RISK: Record<string, Tone> = { read: 'neutral', 'write-internal': 'info', 'publish-external': 'warn' }
export const riskTone = (risk: string | null): Tone => (risk === null ? 'idle' : (RISK[risk] ?? 'neutral'))

/**
 * The secret a provider's call would read for `name` in `project`: the project's own in environment default, else the
 * tenant-wide one (secrets/service.ts resolveProviderSecret), or null when neither is set.
 */
export function providerSecretOf(secrets: SecretJson[], name: string, project: string): SecretJson | null {
  const live = secrets.filter((s) => s.name === name && s.environment === 'default')
  return live.find((s) => s.project === project) ?? live.find((s) => s.project === null) ?? null
}

export const grantedTo = (secret: SecretJson, provider: string): boolean =>
  secret.grants.some((g) => g.kind === 'provider' && g.subject === provider)

/**
 * A secret's id in the hash (`#/vault/<id>`): environment and name, then the project key ('' for tenant-wide). The
 * environment and the name never hold `:` (SecretName in job-types/file.ts), so the project key takes the rest.
 */
export const secretIdOf = (s: Pick<SecretJson, 'name' | 'environment' | 'project'>): string =>
  `${s.environment}:${s.name}:${s.project ?? ''}`

export function parseSecretId(id: string): { name: string; environment: string; project: string | null } | null {
  const [environment, name, ...rest] = id.split(':')
  if (!environment || !name || rest.length === 0) return null
  const project = rest.join(':')
  return { name, environment, project: project === '' ? null : project }
}

/**
 * The settings to send for a provider (PUT replaces them all): each field typed and not equal to its default, so a
 * cleared field falls back to the default instead of being stored as an empty string.
 */
export function configChanges(
  fields: readonly string[],
  defaults: Record<string, unknown>,
  values: Record<string, string>,
): Record<string, string> {
  const config: Record<string, string> = {}
  for (const field of fields) {
    const value = (values[field] ?? '').trim()
    if (value !== '' && value !== String(defaults[field] ?? '')) config[field] = value
  }
  return config
}

/**
 * An issue as the issues page shows it: the issue-tracking providers' read tools (`<provider>_list_issues`,
 * `<provider>_get_issue`) answer issues of this shape. Read defensively, since the page cannot know a provider it was
 * not built with: a missing field shows as empty, never as a crash.
 */
export type TrackerIssue = {
  id: string
  identifier: string
  title: string
  url: string | null
  state: { name: string; type: string } | null
  team: string | null
  assignee: string | null
  project: string | null
  priority: string | null
  labels: string[]
  updatedAt: string | null
  description: string | null
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined

export function issueOf(raw: unknown): TrackerIssue | null {
  const id = str(field(raw, 'id'))
  if (id === null) return null
  const state = field(raw, 'state')
  const stateName = str(field(state, 'name'))
  const labels = field(raw, 'labels')
  return {
    id,
    identifier: str(field(raw, 'identifier')) ?? id,
    title: str(field(raw, 'title')) ?? '(no title)',
    url: str(field(raw, 'url')),
    state: stateName === null ? null : { name: stateName, type: str(field(state, 'type')) ?? '' },
    team: str(field(field(raw, 'team'), 'key')),
    assignee: str(field(field(raw, 'assignee'), 'name')),
    project: str(field(field(raw, 'project'), 'name')),
    priority: str(field(raw, 'priorityLabel')),
    labels: Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [],
    updatedAt: str(field(raw, 'updatedAt')),
    description: str(field(raw, 'description')),
  }
}

/** The issues of a `<provider>_list_issues` answer (`{ issues: [...] }`). */
export function issuesOf(result: unknown): TrackerIssue[] {
  const list = field(result, 'issues')
  return Array.isArray(list) ? list.map(issueOf).filter((issue): issue is TrackerIssue => issue !== null) : []
}

// Workflow state types (backlog, unstarted, started, completed, canceled) to tones; another word reads neutral.
const ISSUE_STATE: Record<string, Tone> = {
  started: 'info',
  completed: 'ok',
  canceled: 'idle',
  cancelled: 'idle',
  backlog: 'neutral',
  unstarted: 'neutral',
  triage: 'warn',
}
export const issueTone = (type: string | undefined): Tone => (type ? (ISSUE_STATE[type] ?? 'neutral') : 'neutral')

/** The issue-tracking providers and their read tools for the issues page; a provider without both is left out. */
export function trackersOf(providers: ProviderJson[]): { provider: ProviderJson; list: string; get: string }[] {
  return providers.flatMap((provider) => {
    if (provider.engine !== 'issue-tracking') return []
    const read = (verb: string) =>
      provider.tools.find((t) => t.name === `${provider.provider}_${verb}` && t.risk === 'read')?.name
    const list = read('list_issues')
    const get = read('get_issue')
    return list && get ? [{ provider, list, get }] : []
  })
}

/**
 * The id of an issue in the hash (`#/issues/<id>`): the provider and the issue's identifier. Provider ids never hold
 * `:` (engines/manifest.ts), so the identifier takes the rest.
 */
export const issueIdOf = (provider: string, identifier: string) => `${provider}:${identifier}`

export function parseIssueId(id: string): { provider: string; identifier: string } | null {
  const at = id.indexOf(':')
  if (at <= 0 || at === id.length - 1) return null
  return { provider: id.slice(0, at), identifier: id.slice(at + 1) }
}

/** http(s) only, so a URL a provider answered with never runs script as a link (environments/worktrees.ts safeUrl). */
export function safeLink(url: string | null): string | null {
  if (url === null) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}
