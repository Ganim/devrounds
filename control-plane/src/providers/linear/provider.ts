import { Type } from '@sinclair/typebox'
import { HUB_CONTRACT, type HubIo, type HubProvider, tool } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'

// Linear's GraphQL API as hub tools, the set the Clickmax pipeline uses today through the Linear plugin (P4 design
// §2.B 15). The key is a personal API key (`lin_api_...`, sent as is) or an OAuth token (sent as Bearer), stored as
// vault secret `linear-api-key` and granted to provider `linear`. Issues are named by id or identifier (`ENG-123`);
// teams by key; states by name, resolved to ids here so an agent never handles Linear ids it did not read.

const SECRET = 'linear-api-key'
const DEFAULT_URL = 'https://api.linear.app/graphql'

const Text = (max: number) => Type.String({ minLength: 1, maxLength: max })
const IssueRef = Type.String({ minLength: 1, maxLength: 100, description: 'Issue id or identifier, e.g. ENG-123' })
const TeamKey = Type.String({ minLength: 1, maxLength: 20, description: 'Team key, e.g. ENG' })

async function graphql(io: HubIo, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = await io.secret(SECRET)
  const answer = await io.http({
    method: 'POST',
    url: String(io.config.url ?? DEFAULT_URL),
    headers: { authorization: key.startsWith('lin_api_') ? key : `Bearer ${key}` },
    body: { query, variables },
  })
  const body = answer.body as { data?: Record<string, unknown>; errors?: { message?: unknown }[] } | null
  const message = body?.errors?.[0]?.message
  if (answer.status >= 400 || typeof message === 'string' || !body?.data) {
    io.failure(statusReason(answer.status, typeof message === 'string' ? message : answer.body))
  }
  return body.data
}

const ISSUE_FIELDS = `id identifier title description url priority priorityLabel createdAt updatedAt
  state { name type } team { key name } assignee { name email } project { name }
  labels { nodes { name } }`

type Issue = Record<string, unknown> & { labels?: { nodes?: { name: string }[] } }

// Labels as a plain list: an agent reads names, not the connection shape.
function issueOut(issue: Issue | null | undefined) {
  if (!issue) return null
  const { labels, ...rest } = issue
  return { ...rest, labels: (labels?.nodes ?? []).map((label) => label.name) }
}

async function issueOf(io: HubIo, ref: string): Promise<Issue> {
  const data = await graphql(io, `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id: ref })
  return (data.issue as Issue | null) ?? io.failure(`no issue ${ref}`)
}

async function teamId(io: HubIo, key: string): Promise<string> {
  const data = await graphql(io, 'query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }', {
    key,
  })
  const nodes = (data.teams as { nodes: { id: string }[] }).nodes
  return nodes[0]?.id ?? io.failure(`no team ${key}`)
}

async function stateId(io: HubIo, team: string, name: string): Promise<string> {
  const data = await graphql(
    io,
    `query($team: String!, $name: String!) {
      workflowStates(filter: { team: { key: { eq: $team } }, name: { eqIgnoreCase: $name } }) { nodes { id } }
    }`,
    { team, name },
  )
  const nodes = (data.workflowStates as { nodes: { id: string }[] }).nodes
  return nodes[0]?.id ?? io.failure(`team ${team} has no state ${name}`)
}

const getIssue = tool({
  name: 'linear_get_issue',
  risk: 'read',
  description: 'One Linear issue by id or identifier: title, description, state, team, assignee, labels, project, URL.',
  input: Type.Object({ id: IssueRef }, { additionalProperties: false }),
  call: async (args, io) => issueOut(await issueOf(io, args.id)),
})

const listIssues = tool({
  name: 'linear_list_issues',
  risk: 'read',
  description:
    'Linear issues, newest update first, filtered by team key, state name, assignee ("me" or an email) and a title substring.',
  input: Type.Object(
    {
      team: Type.Optional(TeamKey),
      state: Type.Optional(Text(100)),
      assignee: Type.Optional(Text(200)),
      query: Type.Optional(Text(200)),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const filter: Record<string, unknown> = {}
    if (args.team !== undefined) filter.team = { key: { eq: args.team } }
    if (args.state !== undefined) filter.state = { name: { eqIgnoreCase: args.state } }
    if (args.assignee === 'me') filter.assignee = { isMe: { eq: true } }
    else if (args.assignee !== undefined) filter.assignee = { email: { eqIgnoreCase: args.assignee } }
    if (args.query !== undefined) filter.title = { containsIgnoreCase: args.query }
    const data = await graphql(
      io,
      `query($filter: IssueFilter, $first: Int) {
        issues(filter: $filter, first: $first, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } }
      }`,
      { filter, first: args.limit ?? 25 },
    )
    return { issues: (data.issues as { nodes: Issue[] }).nodes.map(issueOut) }
  },
})

const listStatuses = tool({
  name: 'linear_list_issue_statuses',
  risk: 'read',
  description: "A Linear team's workflow states, in board order: name, type (backlog, started, completed...).",
  input: Type.Object({ team: TeamKey }, { additionalProperties: false }),
  call: async (args, io) => {
    const data = await graphql(
      io,
      'query($team: String!) { workflowStates(filter: { team: { key: { eq: $team } } }) { nodes { name type position } } }',
      { team: args.team },
    )
    const nodes = (data.workflowStates as { nodes: { name: string; type: string; position: number }[] }).nodes
    return { statuses: [...nodes].sort((a, b) => a.position - b.position).map(({ name, type }) => ({ name, type })) }
  },
})

// An assignee as save_issue takes it: 'me' (the key's person), an email, or 'none', which Linear reads as a null id.
async function assigneeId(io: HubIo, who: string): Promise<string | null> {
  if (who === 'none') return null
  if (who === 'me') {
    const data = await graphql(io, 'query { viewer { id } }', {})
    return (data.viewer as { id: string } | null)?.id ?? io.failure('the key has no user')
  }
  const data = await graphql(
    io,
    'query($email: String!) { users(filter: { email: { eqIgnoreCase: $email } }) { nodes { id } } }',
    { email: who },
  )
  return (data.users as { nodes: { id: string }[] }).nodes[0]?.id ?? io.failure(`no user ${who}`)
}

const saveIssue = tool({
  name: 'linear_save_issue',
  risk: 'write-internal',
  description:
    'Creates a Linear issue (give team and title) or updates one (give id); state is a state name of its team, assignee "me", an email or "none". Returns the issue.',
  input: Type.Object(
    {
      id: Type.Optional(IssueRef),
      team: Type.Optional(TeamKey),
      title: Type.Optional(Text(500)),
      description: Type.Optional(Type.String({ maxLength: 100_000 })),
      state: Type.Optional(Text(100)),
      priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 })),
      assignee: Type.Optional(Text(200)),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const input: Record<string, unknown> = {}
    if (args.title !== undefined) input.title = args.title
    if (args.description !== undefined) input.description = args.description
    if (args.priority !== undefined) input.priority = args.priority
    if (args.assignee !== undefined) input.assigneeId = await assigneeId(io, args.assignee)
    if (args.id === undefined) {
      if (args.team === undefined || args.title === undefined) return io.failure('a new issue needs team and title')
      input.teamId = await teamId(io, args.team)
      if (args.state !== undefined) input.stateId = await stateId(io, args.team, args.state)
      const data = await graphql(
        io,
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { input },
      )
      return issueOut((data.issueCreate as { issue: Issue }).issue)
    }
    const current = await issueOf(io, args.id)
    if (args.state !== undefined) {
      const team = (current.team as { key: string } | null)?.key ?? io.failure(`issue ${args.id} has no team`)
      input.stateId = await stateId(io, team, args.state)
    }
    const data = await graphql(
      io,
      `mutation($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } }
      }`,
      { id: current.id, input },
    )
    return issueOut((data.issueUpdate as { issue: Issue }).issue)
  },
})

const saveComment = tool({
  name: 'linear_save_comment',
  risk: 'write-internal',
  description: 'Adds a markdown comment to a Linear issue, or edits comment `id`. Returns the comment id and URL.',
  input: Type.Object(
    {
      issue: Type.Optional(IssueRef),
      id: Type.Optional(Text(100)),
      body: Type.String({ minLength: 1, maxLength: 100_000 }),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    if (args.id !== undefined) {
      const data = await graphql(
        io,
        'mutation($id: String!, $body: String!) { commentUpdate(id: $id, input: { body: $body }) { comment { id url } } }',
        { id: args.id, body: args.body },
      )
      return (data.commentUpdate as { comment: unknown }).comment
    }
    if (args.issue === undefined) return io.failure('give the issue to comment on, or the comment id to edit')
    const issue = await issueOf(io, args.issue)
    const data = await graphql(
      io,
      'mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { comment { id url } } }',
      { issueId: issue.id, body: args.body },
    )
    return (data.commentCreate as { comment: unknown }).comment
  },
})

const TOOLS = [getIssue, listIssues, listStatuses, saveIssue, saveComment]

export const linear: HubProvider = {
  manifest: {
    id: 'linear',
    engine: 'issue-tracking',
    version: '1.0.0',
    contract: HUB_CONTRACT,
    capabilities: ['issues', 'comments'],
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
