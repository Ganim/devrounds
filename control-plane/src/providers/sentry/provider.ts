import { Type } from '@sinclair/typebox'
import { HUB_CONTRACT, type HubIo, type HubProvider, tool } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'

// Sentry's REST API as read-only hub tools, the two cx-env exposes (search and one issue). The token is vault secret
// `sentry-token` (an auth token with event:read and project:read) granted to provider `sentry`, sent as Bearer. The
// organization is a setting (`devrounds provider set sentry --config organization=<slug>`), and `url` points at a
// self-hosted Sentry when there is one.

const SECRET = 'sentry-token'
const DEFAULT_URL = 'https://sentry.io/api/0'
const Slug = Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,99}$' })

async function rest(io: HubIo, path: string): Promise<unknown> {
  // Set: notReady refuses a call without it (DR315) before any tool runs.
  const organization = String(io.config.organization)
  const token = await io.secret(SECRET)
  const base = String(io.config.url ?? DEFAULT_URL).replace(/\/+$/, '')
  const answer = await io.http({
    method: 'GET',
    url: `${base}/organizations/${organization}${path}`,
    headers: { authorization: `Bearer ${token}` },
  })
  if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
  return answer.body
}

type Json = Record<string, unknown>

function issueOut(issue: Json) {
  const project = issue.project as Json | undefined
  return {
    id: issue.id,
    short_id: issue.shortId,
    title: issue.title,
    culprit: issue.culprit ?? null,
    level: issue.level,
    status: issue.status,
    project: project?.slug ?? null,
    count: issue.count,
    users: issue.userCount,
    first_seen: issue.firstSeen,
    last_seen: issue.lastSeen,
    url: issue.permalink,
  }
}

// The latest event's exception: its type, message and the innermost frames, which is what a fix starts from.
function exceptionOut(event: Json | null) {
  const entries = (event?.entries as { type: string; data: Json }[] | undefined) ?? []
  const values = (entries.find((entry) => entry.type === 'exception')?.data.values as Json[] | undefined) ?? []
  return values.map((value) => {
    const frames = ((value.stacktrace as Json | null)?.frames as Json[] | undefined) ?? []
    return {
      type: value.type,
      value: value.value,
      frames: frames
        .slice(-10)
        .reverse()
        .map((frame) => ({ file: frame.filename, function: frame.function, line: frame.lineNo, in_app: frame.inApp })),
    }
  })
}

const searchIssues = tool({
  name: 'sentry_search_issues',
  risk: 'read',
  description:
    'Sentry issues of the organization matching a Sentry search query (default is:unresolved), optionally in one project.',
  input: Type.Object(
    {
      query: Type.Optional(Type.String({ maxLength: 500 })),
      project: Type.Optional(Slug),
      period: Type.Optional(Type.String({ pattern: '^[0-9]{1,3}[hdw]$', description: 'e.g. 24h, 14d' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const terms = [args.query ?? 'is:unresolved', ...(args.project === undefined ? [] : [`project:${args.project}`])]
    const query = new URLSearchParams({ query: terms.join(' '), limit: String(args.limit ?? 25) })
    if (args.period !== undefined) query.set('statsPeriod', args.period)
    const issues = (await rest(io, `/issues/?${query}`)) as Json[]
    return { issues: issues.map(issueOut) }
  },
})

const getIssue = tool({
  name: 'sentry_get_issue',
  risk: 'read',
  description: 'One Sentry issue by id or short id, with the exception and innermost stack frames of its latest event.',
  input: Type.Object(
    { id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,100}$', description: 'issue id or short id, e.g. WEB-1A2' }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const issue = (await rest(io, `/issues/${args.id}/`)) as Json
    const latest = (await rest(io, `/issues/${String(issue.id)}/events/latest/`)) as Json | null
    return { ...issueOut(issue), exception: exceptionOut(latest) }
  },
})

const TOOLS = [searchIssues, getIssue]

export const sentry: HubProvider = {
  manifest: {
    id: 'sentry',
    engine: 'monitoring',
    version: '1.0.0',
    contract: HUB_CONTRACT,
    capabilities: ['issues'],
    secrets: [{ name: SECRET }],
    tools: TOOLS.map(({ name, risk }) => ({ name, risk })),
  },
  where: 'control-plane',
  configSchema: Type.Object(
    { url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })), organization: Type.Optional(Slug) },
    { additionalProperties: false },
  ),
  defaults: { url: DEFAULT_URL },
  notReady: (config) => (typeof config.organization === 'string' ? null : 'no organization is set'),
  tools: TOOLS,
}
