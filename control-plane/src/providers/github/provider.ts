import { type Static, Type } from '@sinclair/typebox'
import { type HttpRequest, HUB_CONTRACT, type HubIo, type HubProvider, tool } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'

// GitHub's REST API as hub tools: reading pull requests and their checks, and the label swap of a PR round. The
// token is vault secret `github-token` granted to provider `github`, sent as Bearer: a fine-grained personal token
// today, a GitHub App installation token once P4-T11 mints them (the tools do not change). Commenting on a PR is
// publish-external: other people read it, so a job type needs a human to list it in hub.allow_publish.

const SECRET = 'github-token'
const DEFAULT_URL = 'https://api.github.com'

// owner/name, the characters GitHub allows, so a value can never add a path segment.
const Repo = Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$', description: 'owner/name' })
const IssueNumber = Type.Integer({ minimum: 1, maximum: 2147483647 })
const Label = Type.String({ minLength: 1, maxLength: 100 })

async function rest(io: HubIo, request: Omit<HttpRequest, 'url'> & { path: string }): Promise<unknown> {
  const token = await io.secret(SECRET)
  const base = String(io.config.url ?? DEFAULT_URL).replace(/\/+$/, '')
  const answer = await io.http({
    method: request.method,
    url: `${base}${request.path}`,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'devrounds-hub',
    },
    ...(request.body === undefined ? {} : { body: request.body }),
  })
  if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
  return answer.body
}

type Json = Record<string, unknown>
const login = (user: unknown) => (user as { login?: string } | null)?.login ?? null
const labelNames = (labels: unknown) => ((labels as { name: string }[] | undefined) ?? []).map((label) => label.name)

function pullOut(pull: Json, withBody: boolean) {
  const head = pull.head as Json | undefined
  const base = pull.base as Json | undefined
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state,
    draft: pull.draft,
    merged: pull.merged ?? null,
    mergeable: pull.mergeable ?? null,
    mergeable_state: pull.mergeable_state ?? null,
    author: login(pull.user),
    head: { ref: head?.ref, sha: head?.sha },
    base: { ref: base?.ref },
    labels: labelNames(pull.labels),
    url: pull.html_url,
    updated_at: pull.updated_at,
    ...(withBody ? { body: pull.body ?? null } : {}),
  }
}

const PullArgs = Type.Object({ repo: Repo, number: IssueNumber }, { additionalProperties: false })
const issuePath = (args: Static<typeof PullArgs>) => `/repos/${args.repo}/issues/${args.number}`

const getPull = tool({
  name: 'github_get_pull_request',
  risk: 'read',
  description: 'One pull request: title, body, state, draft, mergeable state, head and base, labels, author, URL.',
  input: PullArgs,
  call: async (args, io) =>
    pullOut((await rest(io, { method: 'GET', path: `/repos/${args.repo}/pulls/${args.number}` })) as Json, true),
})

const listPulls = tool({
  name: 'github_list_pull_requests',
  risk: 'read',
  description: 'Pull requests of a repository, newest update first, by state and optionally by head branch.',
  input: Type.Object(
    {
      repo: Repo,
      state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('all')])),
      head: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.:/-]{1,200}$', description: 'owner:branch' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const query = new URLSearchParams({ state: args.state ?? 'open', sort: 'updated', direction: 'desc' })
    query.set('per_page', String(args.limit ?? 20))
    if (args.head !== undefined) query.set('head', args.head)
    const pulls = (await rest(io, { method: 'GET', path: `/repos/${args.repo}/pulls?${query}` })) as Json[]
    return { pull_requests: pulls.map((pull) => pullOut(pull, false)) }
  },
})

const listChecks = tool({
  name: 'github_list_check_runs',
  risk: 'read',
  description: 'The check runs of a commit, branch or tag: name, status, conclusion, URL.',
  input: Type.Object(
    { repo: Repo, ref: Type.String({ minLength: 1, maxLength: 250, description: 'commit sha, branch or tag' }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const path = `/repos/${args.repo}/commits/${encodeURIComponent(args.ref)}/check-runs?per_page=100`
    const body = (await rest(io, { method: 'GET', path })) as { total_count?: number; check_runs?: Json[] }
    return {
      total: body.total_count ?? 0,
      check_runs: (body.check_runs ?? []).map((check) => ({
        name: check.name,
        status: check.status,
        conclusion: check.conclusion ?? null,
        url: check.html_url,
      })),
    }
  },
})

const addLabels = tool({
  name: 'github_add_labels',
  risk: 'write-internal',
  description: 'Adds labels to a pull request or issue. Returns its labels after the change.',
  input: Type.Object(
    { repo: Repo, number: IssueNumber, labels: Type.Array(Label, { minItems: 1, maxItems: 20 }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => ({
    labels: labelNames(
      await rest(io, { method: 'POST', path: `${issuePath(args)}/labels`, body: { labels: args.labels } }),
    ),
  }),
})

const removeLabel = tool({
  name: 'github_remove_label',
  risk: 'write-internal',
  description: 'Removes one label from a pull request or issue. Returns its labels after the change.',
  input: Type.Object({ repo: Repo, number: IssueNumber, label: Label }, { additionalProperties: false }),
  call: async (args, io) => ({
    labels: labelNames(
      await rest(io, { method: 'DELETE', path: `${issuePath(args)}/labels/${encodeURIComponent(args.label)}` }),
    ),
  }),
})

const comment = tool({
  name: 'github_create_comment',
  risk: 'publish-external',
  description: 'Posts a markdown comment on a pull request or issue, visible to everyone who can read it.',
  input: Type.Object(
    { repo: Repo, number: IssueNumber, body: Type.String({ minLength: 1, maxLength: 65_536 }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const created = (await rest(io, {
      method: 'POST',
      path: `${issuePath(args)}/comments`,
      body: { body: args.body },
    })) as Json
    return { id: created.id, url: created.html_url }
  },
})

const TOOLS = [getPull, listPulls, listChecks, addLabels, removeLabel, comment]

export const github: HubProvider = {
  manifest: {
    id: 'github',
    engine: 'vcs',
    version: '1.0.0',
    contract: HUB_CONTRACT,
    capabilities: ['pull-requests', 'checks', 'labels', 'comments'],
    secrets: [{ name: SECRET }],
    tools: TOOLS.map(({ name, risk }) => ({ name, risk })),
  },
  where: 'control-plane',
  configSchema: Type.Object(
    { url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) },
    { additionalProperties: false },
  ),
  defaults: { url: DEFAULT_URL },
  tools: TOOLS,
}
