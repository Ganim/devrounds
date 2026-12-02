import { type Static, Type } from '@sinclair/typebox'
import { HUB_CONTRACT, type HubProvider, tool } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'
import { apiBase, apiHeaders, DEFAULT_API_URL, PRIVATE_KEY_SECRET } from './app.ts'
import { rest, TOKEN_SECRET } from './rest.ts'
import { CLIENT_SECRET, USER_REFRESH_SECRET, USER_TOKEN_SECRET } from './user-token.ts'
import { WEBHOOK_SECRET } from './webhooks.ts'

// GitHub's REST API as hub tools: reading pull requests and their checks, and the label swap of a PR round. The
// credential is the tenant's GitHub App (config `app_id`, its key in vault secret `github-app-private-key`): each call
// gets an installation token for its repository with the App's permissions only (app.ts). Without an App it is vault
// secret `github-token`, a fine-grained personal token. Both are granted to provider `github` and stay in the control
// plane (rest.ts). Commenting on a PR is publish-external: other people read it, so a job type needs a human to list it
// in hub.allow_publish. Merging a pull request is publish-external too, and goes out as the human whose login the
// tenant holds (user-token.ts), never as the App: the web's merge box (engines/webhooks/merge.ts) lets only that member
// click it. The same provider id is the webhook source (webhooks.ts), so its webhook secret is listed here.

// owner/name, the characters GitHub allows, so a value can never add a path segment.
const Repo = Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$', description: 'owner/name' })
const IssueNumber = Type.Integer({ minimum: 1, maximum: 2147483647 })
const Label = Type.String({ minLength: 1, maxLength: 100 })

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
    pullOut(
      (await rest(io, args.repo, { method: 'GET', path: `/repos/${args.repo}/pulls/${args.number}` })) as Json,
      true,
    ),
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
    const pulls = (await rest(io, args.repo, { method: 'GET', path: `/repos/${args.repo}/pulls?${query}` })) as Json[]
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
    const body = (await rest(io, args.repo, { method: 'GET', path })) as { total_count?: number; check_runs?: Json[] }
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
      await rest(io, args.repo, { method: 'POST', path: `${issuePath(args)}/labels`, body: { labels: args.labels } }),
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
      await rest(io, args.repo, {
        method: 'DELETE',
        path: `${issuePath(args)}/labels/${encodeURIComponent(args.label)}`,
      }),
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
    const created = (await rest(io, args.repo, {
      method: 'POST',
      path: `${issuePath(args)}/comments`,
      body: { body: args.body },
    })) as Json
    return { id: created.id, url: created.html_url }
  },
})

// GitHub's page size cap; past MAX_FILE_PAGES pages the list says it was cut, so an overlap check knows it is partial.
const FILES_PER_PAGE = 100
const MAX_FILE_PAGES = 3

const listFiles = tool({
  name: 'github_list_pull_request_files',
  risk: 'read',
  description: 'The files a pull request changes (path, status and the old path of a rename), up to 300.',
  input: PullArgs,
  call: async (args, io) => {
    const files: { path: string; status: string; previous: string | null }[] = []
    let truncated = false
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const query = new URLSearchParams({ per_page: String(FILES_PER_PAGE), page: String(page) })
      const path = `/repos/${args.repo}/pulls/${args.number}/files?${query}`
      const body = (await rest(io, args.repo, { method: 'GET', path })) as Json[]
      for (const file of body) {
        files.push({
          path: String(file.filename),
          status: String(file.status),
          previous: typeof file.previous_filename === 'string' ? file.previous_filename : null,
        })
      }
      if (body.length < FILES_PER_PAGE) break
      if (page === MAX_FILE_PAGES) truncated = true
    }
    return { files, truncated }
  },
})

const merge = tool({
  name: 'github_merge_pull_request',
  risk: 'publish-external',
  description:
    'Merges a pull request at the given head commit, as the person whose GitHub login the tenant holds. GitHub refuses when the head moved, a required check or review is missing, or there is a conflict.',
  input: Type.Object(
    {
      repo: Repo,
      number: IssueNumber,
      // The head the person saw: GitHub answers 409 when the branch moved since, so a newer commit is never merged
      // unseen.
      sha: Type.String({ pattern: '^[0-9a-f]{40}$' }),
      method: Type.Union([Type.Literal('merge'), Type.Literal('squash'), Type.Literal('rebase')]),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    // The user-to-server token (user-token.ts), not rest()'s installation token: the merge is the human's, like the
    // pull request /ship opened, where the App's own token would merge it as the bot.
    const answer = await io.http({
      method: 'PUT',
      url: `${apiBase(io)}/repos/${args.repo}/pulls/${args.number}/merge`,
      headers: apiHeaders(await io.secret(USER_TOKEN_SECRET)),
      body: { sha: args.sha, merge_method: args.method },
    })
    // GitHub's word for a user-to-server token whose App lacks the permission (merging needs `contents: write`, which
    // APP_PERMISSIONS does not hold yet, app.ts): said plainly, as it is a decision to take, not a token to fix.
    if (answer.status === 403 && /not accessible by integration/i.test(statusReason(answer.status, answer.body))) {
      io.failure(
        'GitHub refused (HTTP 403): merging needs the DevRounds GitHub App to hold the contents: write permission, ' +
          'which is waiting on a decision',
      )
    }
    if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
    const body = (answer.body ?? {}) as Json
    return { merged: body.merged === true, sha: typeof body.sha === 'string' ? body.sha : null }
  },
})

const TOOLS = [getPull, listPulls, listChecks, listFiles, addLabels, removeLabel, comment, merge]

export const github: HubProvider = {
  manifest: {
    id: 'github',
    engine: 'vcs',
    version: '1.0.0',
    contract: HUB_CONTRACT,
    capabilities: ['pull-requests', 'checks', 'labels', 'comments', 'merge'],
    secrets: [
      { name: TOKEN_SECRET },
      { name: PRIVATE_KEY_SECRET },
      { name: WEBHOOK_SECRET },
      // The user login (user-token.ts): read only by the refresh, in the control plane; a tenant that never runs
      // `vcs login` has neither, and is not short of them.
      { name: USER_REFRESH_SECRET, optional: true },
      { name: CLIENT_SECRET, optional: true },
      // The login's token itself, read only by the merge tool: a human grants it to the provider
      // (`devrounds secret grant github-user --provider github`) for the web to merge as them.
      { name: USER_TOKEN_SECRET, optional: true },
    ],
    tools: TOOLS.map(({ name, risk }) => ({ name, risk })),
  },
  where: 'control-plane',
  configSchema: Type.Object(
    {
      url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      // The App's id (GitHub's App settings page); set, every call uses an installation token instead of github-token.
      app_id: Type.Optional(Type.String({ pattern: '^[0-9]{1,20}$' })),
      // The App's client id (public) for the user login's device flow (user-token.ts), and GitHub's OAuth address.
      client_id: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._-]{1,100}$' })),
      oauth_url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    },
    { additionalProperties: false },
  ),
  defaults: { url: DEFAULT_API_URL },
  tools: TOOLS,
}
