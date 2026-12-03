import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

/**
 * Whether a provider reads as failing now: its last call failed within the last 24 h. An older failure with no call
 * since says nothing about the service today (F-0055: one failed call on 01/12 kept Sentry in "Erro" for days).
 */
export function failingNow(p: Pick<ProviderJson, 'lastCall'>, now: number = Date.now()): boolean {
  return p.lastCall?.outcome === 'error' && now - Date.parse(p.lastCall.at) < 86_400_000
}

/** One word and tone for what a provider still lacks before its tools can run, in the order a call would fail. */
export function providerState(p: ProviderJson): { tone: Tone; label: string } {
  if (!p.enabled) return { tone: 'idle', label: 'Desligado' }
  if (p.missingSecrets.length > 0) return { tone: 'warn', label: 'Falta segredo' }
  if (p.notReady !== null) return { tone: 'warn', label: 'Incompleto' }
  if (failingNow(p)) return { tone: 'danger', label: 'Com erro' }
  return { tone: 'ok', label: 'Pronto' }
}

/** The engines a person reads in Provedores do hub, by what they do; an engine added later reads as its id. */
const ENGINE_LABEL: Record<string, string> = {
  'issue-tracking': 'Tarefas',
  vcs: 'Código',
  monitoring: 'Monitoramento',
  messaging: 'Mensagens',
  'mail-calendar': 'E-mail e agenda',
  storage: 'Arquivos',
  browser: 'Navegador',
  speech: 'Voz',
  webhooks: 'Webhooks',
  'agent-runtime': 'Agentes',
}
export const engineLabel = (engine: string): string => ENGINE_LABEL[engine] ?? engine

const RISK_LABEL: Record<string, string> = {
  read: 'leitura',
  'write-internal': 'escrita interna',
  'publish-external': 'publicação externa',
}
export const riskLabel = (risk: string | null): string => (risk === null ? 'sem risco' : (RISK_LABEL[risk] ?? risk))

const OUTCOME_LABEL: Record<string, string> = { ok: 'ok', error: 'falhou', refused: 'recusada' }
export const outcomeLabel = (outcome: string): string => OUTCOME_LABEL[outcome] ?? outcome

/** The V2 dot class of a tone (`.dot.live` green, `.dot.down` red, `.dot.warn` amber, plain gray). */
export const dotOf = (tone: Tone): string =>
  tone === 'ok' ? 'live' : tone === 'danger' ? 'down' : tone === 'warn' ? 'warn' : ''

/** Where a secret applies, as the cards read it. */
export const scopeLabel = (s: Pick<SecretJson, 'project' | 'environment'>): string =>
  `${s.project === null ? 'Todo o workspace' : `Projeto ${s.project}`}${s.environment === 'default' ? '' : ` · ${s.environment}`}`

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
  // The tracker's priority number (save_issue's 0..4), null when it answered none.
  priorityValue: number | null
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
    priorityValue: typeof field(raw, 'priority') === 'number' ? (field(raw, 'priority') as number) : null,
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

/**
 * An issue-tracking provider as the issues page uses it: its read tools (`<provider>_list_issues`,
 * `<provider>_get_issue`), and, when the provider has them (else null), `<provider>_list_issue_statuses` (read) and the
 * write tools `<provider>_save_issue` and `<provider>_save_comment` (write-internal, the only risk POST /api/hub/writes
 * takes). A provider without both reads is left out.
 */
export type Tracker = {
  provider: ProviderJson
  list: string
  get: string
  statuses: string | null
  save: string | null
  comment: string | null
}

export function trackersOf(providers: ProviderJson[]): Tracker[] {
  return providers.flatMap((provider) => {
    if (provider.engine !== 'issue-tracking') return []
    const named = (verb: string, risk: string) =>
      provider.tools.find((t) => t.name === `${provider.provider}_${verb}` && t.risk === risk)?.name ?? null
    const list = named('list_issues', 'read')
    const get = named('get_issue', 'read')
    if (list === null || get === null) return []
    const statuses = named('list_issue_statuses', 'read')
    const save = named('save_issue', 'write-internal')
    const comment = named('save_comment', 'write-internal')
    return [{ provider, list, get, statuses, save, comment }]
  })
}

/**
 * What `<provider>_save_issue` takes, the convention of the tracker write tools: `id` to edit (else `team` and `title`
 * open one), `state` as a state name of the issue's team, `priority` 0..4 (none, urgent, high, medium, low), and
 * `assignee` as "me", an email or "none".
 */
export const PRIORITIES = [
  { value: '0', label: 'No priority' },
  { value: '1', label: 'Urgent' },
  { value: '2', label: 'High' },
  { value: '3', label: 'Medium' },
  { value: '4', label: 'Low' },
]

export type IssueForm = { title: string; description: string; state: string; priority: string }

export const formOf = (issue: TrackerIssue): IssueForm => ({
  title: issue.title,
  description: issue.description ?? '',
  state: issue.state?.name ?? '',
  priority: issue.priorityValue === null ? '' : String(issue.priorityValue),
})

/**
 * The save_issue arguments for what the edit form changed, nothing else: a field sent unchanged would still overwrite
 * an edit someone made in the tracker since the panel read it. An emptied title is left as it was (a tracker refuses
 * it); an emptied description clears it.
 */
export function issueEdits(issue: TrackerIssue, form: IssueForm): Record<string, unknown> {
  const before = formOf(issue)
  const edits: Record<string, unknown> = {}
  const title = form.title.trim()
  if (title !== '' && title !== before.title) edits.title = title
  if (form.description !== before.description) edits.description = form.description
  if (form.state !== '' && form.state !== before.state) edits.state = form.state
  if (form.priority !== '' && form.priority !== before.priority) edits.priority = Number(form.priority)
  return edits
}

/** The states of a `<provider>_list_issue_statuses` answer (`{ statuses: [{ name, type }] }`), in its order. */
export function statusesOf(result: unknown): { name: string; type: string }[] {
  const list = field(result, 'statuses')
  if (!Array.isArray(list)) return []
  return list.flatMap((s) => {
    const name = str(field(s, 'name'))
    return name === null ? [] : [{ name, type: str(field(s, 'type')) ?? '' }]
  })
}

/** Issues by tracker project, projects by name and the issues with none ("loose") last, each group in list order. */
export function byProject(issues: TrackerIssue[]): { project: string | null; issues: TrackerIssue[] }[] {
  const groups = new Map<string | null, TrackerIssue[]>()
  for (const issue of issues) groups.set(issue.project, [...(groups.get(issue.project) ?? []), issue])
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([project, list]) => ({ project, issues: list }))
}

/**
 * The work board's "New task" for this issue (`#/work?new=<kind>&ref=<identifier>&title=<title>`, read by
 * features/work): the play of the issue panel opens the task of the issue, prefilled, and the board starts it.
 */
export const dispatchHref = (provider: string, issue: Pick<TrackerIssue, 'identifier' | 'title'>) =>
  `#/work?${new URLSearchParams({ new: provider, ref: issue.identifier, title: issue.title })}`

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
