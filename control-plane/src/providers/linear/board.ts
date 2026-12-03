import { Type } from '@sinclair/typebox'
import { type HubIo, tool } from '../../engines/hub/contract.ts'
import { graphql } from './graphql.ts'

// The Projetos screen's reads (P5-T54): cx-env's Linear section (hub/integrations/linear-client.ts @7d69dd2 `mine`,
// `looseIssues`, `projectsOverview`, `issueDetail`, `projectDetail`, `search`) as read tools of this provider, in the
// same shapes, so the web draws them as the V1 panel does. Each read is a member's audited hub call (POST
// /api/hub/reads); the web keeps an answer a minute and asks again only on "Atualizar". Filters are constants of the
// queries: only ids, a TAG, a scope from a fixed list or a search term travel as variables.

type Raw = Record<string, unknown>
const obj = (value: unknown): Raw | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Raw) : null
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const nodes = (connection: Raw | null): Raw[] =>
  Array.isArray(connection?.nodes)
    ? (connection.nodes as unknown[]).flatMap((n) => {
        const o = obj(n)
        return o === null ? [] : [o]
      })
    : []
const nameOf = (user: unknown): string | null => {
  const name = obj(user)?.name
  return typeof name === 'string' ? name : null
}

export const MINE_PAGE = 50
export const COMMENTS_PAGE = 20
export const PROJECT_ISSUES_PAGE = 50
export const SEARCH_PAGE = 10
// Linear refuses a query over 10,000 complexity points; 25 projects x 100 tasks is about 5,400 (cx-env's estimate).
export const OVERVIEW_PAGE = 25
const OVERVIEW_PAGE_SMALL = 20
const OVERVIEW_MAX_PAGES = 2
const OVERVIEW_ISSUES_PAGE = 100
const OVERVIEW_TEAMS = 3
const LABELS_PAGE = 50

const STAGES = ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const
type Stage = (typeof STAGES)[number]
const SCOPES = ['relevant', 'teams'] as const

const OPEN_STATE = 'state: { type: { nin: ["completed", "canceled"] } }'
// `relevant`: the viewer leads it, created it or has an open task in it; `teams`: every active project of their teams.
const SCOPE_FILTER: Record<(typeof SCOPES)[number], string> = {
  teams: 'accessibleTeams: { some: { members: { some: { isMe: { eq: true } } } } }',
  relevant: `or: [
    { lead: { isMe: { eq: true } } }
    { creator: { isMe: { eq: true } } }
    { issues: { some: { assignee: { isMe: { eq: true } } ${OPEN_STATE} } } }
  ]`,
}
const ISSUE_CORE = 'identifier title url state { name type color }'
const PROJECT_REF = 'id name progress status { name type color }'

function readIssue(raw: Raw) {
  if (typeof raw.identifier !== 'string' || typeof raw.title !== 'string') return null
  const state = obj(raw.state)
  return {
    tag: raw.identifier,
    title: raw.title,
    url: str(raw.url),
    state: str(state?.name),
    stateType: str(state?.type),
    stateColor: str(state?.color),
  }
}

function readProject(value: unknown) {
  const raw = obj(value)
  if (raw === null || typeof raw.id !== 'string' || typeof raw.name !== 'string') return null
  const status = obj(raw.status)
  return {
    id: raw.id,
    name: raw.name,
    state: str(status?.name),
    stateType: str(status?.type),
    stateColor: str(status?.color),
    progress: Math.min(1, Math.max(0, num(raw.progress))),
  }
}

const readLabels = (connection: unknown) =>
  nodes(obj(connection)).flatMap((l) =>
    typeof l.name === 'string'
      ? [{ ...(typeof l.id === 'string' ? { id: l.id } : {}), name: l.name, color: str(l.color) }]
      : [],
  )

// Triage and any state type Linear adds later count as backlog, so the stages always add up to the total.
const stageOf = (type: unknown): Stage =>
  (STAGES as readonly string[]).includes(String(type)) ? (type as Stage) : 'backlog'
const emptyCounts = (): Record<Stage, number> => ({ backlog: 0, unstarted: 0, started: 0, completed: 0, canceled: 0 })

function countStages(connection: Raw | null) {
  const counts = emptyCounts()
  let total = 0
  for (const issue of nodes(connection)) {
    counts[stageOf(obj(issue.state)?.type)]++
    total++
  }
  return { counts, total, partial: obj(connection?.pageInfo)?.hasNextPage === true }
}

/** The viewer's cards under `filter` (a constant of the callers), newest update first. */
async function assigned(io: HubIo, filter: string, first: number) {
  const data = await graphql(
    io,
    `{ viewer { assignedIssues(first: ${first}, orderBy: updatedAt, filter: { ${filter} }) {
      nodes { ${ISSUE_CORE} priority updatedAt project { ${PROJECT_REF} } labels(first: 5) { nodes { name color } } }
      pageInfo { hasNextPage }
    } } }`,
    {},
  )
  const connection = obj(obj(data.viewer)?.assignedIssues)
  return {
    issues: nodes(connection).flatMap((raw) => {
      const issue = readIssue(raw)
      return issue === null
        ? []
        : [
            {
              ...issue,
              priority: num(raw.priority),
              updatedAt: str(raw.updatedAt),
              project: readProject(raw.project),
              labels: readLabels(raw.labels),
            },
          ]
    }),
    hasMore: obj(connection?.pageInfo)?.hasNextPage === true,
  }
}

const Empty = Type.Object({}, { additionalProperties: false })
const Tag = Type.String({ pattern: '^[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?-\\d+$', maxLength: 40 })
const Uuid = Type.String({ pattern: '^[0-9a-fA-F-]{36}$' })

const myOpenIssues = tool({
  name: 'linear_my_open_issues',
  risk: 'read',
  description:
    "The key owner's open Linear issues (every team, completed and canceled left out), newest update first: TAG, title, state, priority, project, labels.",
  input: Empty,
  call: (_args, io) => assigned(io, OPEN_STATE, MINE_PAGE),
})

const looseIssues = tool({
  name: 'linear_loose_issues',
  risk: 'read',
  description: "The key owner's open Linear issues that belong to no project.",
  input: Empty,
  call: (_args, io) => assigned(io, `project: { null: true } ${OPEN_STATE}`, OVERVIEW_ISSUES_PAGE),
})

const projectsOverview = tool({
  name: 'linear_projects_overview',
  risk: 'read',
  description:
    'Active Linear projects with their tasks counted per stage, and the count of the key owner\'s open issues without a project. Scope "relevant" (they lead, created or work in it) or "teams" (every project of their teams).',
  input: Type.Object(
    { scope: Type.Optional(Type.Union(SCOPES.map((s) => Type.Literal(s)))) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const scope = args.scope ?? 'relevant'
    const projects = new Map<string, unknown>()
    let loose = { counts: emptyCounts(), total: 0, partial: false }
    let after: string | null = null
    let hasMore = false
    let size = OVERVIEW_PAGE
    const pages = scope === 'relevant' ? 1 : OVERVIEW_MAX_PAGES
    for (let page = 0; page < pages; page++) {
      const ask = (first: number) =>
        graphql(
          io,
          `query($after: String, $loose: Boolean!) {
            loose: viewer @include(if: $loose) { assignedIssues(first: ${OVERVIEW_ISSUES_PAGE}, filter: { project: { null: true } ${OPEN_STATE} }) { nodes { state { type } } pageInfo { hasNextPage } } }
            projects(first: ${first}, after: $after, orderBy: updatedAt, filter: {
              status: { type: { nin: ["completed", "canceled"] } }
              ${SCOPE_FILTER[scope]}
            }) {
              nodes { ${PROJECT_REF} targetDate teams(first: ${OVERVIEW_TEAMS}) { nodes { id key name } } issues(first: ${OVERVIEW_ISSUES_PAGE}) { nodes { state { type } } pageInfo { hasNextPage } } }
              pageInfo { hasNextPage endCursor }
            } }`,
          { after, loose: page === 0 },
        )
      let data: Record<string, unknown>
      try {
        data = await ask(size)
      } catch (err) {
        // Linear refused the page for complexity: once more with fewer projects.
        if (size === OVERVIEW_PAGE_SMALL || !/complex/i.test(JSON.stringify(err) ?? '')) throw err
        size = OVERVIEW_PAGE_SMALL
        data = await ask(size)
      }
      const connection = obj(data.projects)
      if (page === 0) loose = countStages(obj(obj(data.loose)?.assignedIssues))
      for (const raw of nodes(connection)) {
        const project = readProject(raw)
        if (project === null || projects.has(project.id)) continue
        const teams = nodes(obj(raw.teams)).flatMap((t) =>
          typeof t.id === 'string' ? [{ id: t.id, key: str(t.key), name: str(t.name) }] : [],
        )
        projects.set(project.id, {
          ...project,
          targetDate: typeof raw.targetDate === 'string' ? raw.targetDate : null,
          ...countStages(obj(raw.issues)),
          teams,
        })
      }
      const info = obj(connection?.pageInfo)
      const cursor = info?.endCursor
      hasMore = info?.hasNextPage === true && typeof cursor === 'string'
      if (!hasMore) break
      after = cursor as string
    }
    return { scope, projects: [...projects.values()], hasMore, loose }
  },
})

const issueDetail = tool({
  name: 'linear_issue_detail',
  risk: 'read',
  description:
    'One Linear issue by TAG with its description, state, priority, assignee, labels, project and first comments; null when Linear does not know it.',
  input: Type.Object({ id: Tag }, { additionalProperties: false }),
  call: async (args, io) => {
    const data = await graphql(
      io,
      `query($id: String!) { issue(id: $id) {
        ${ISSUE_CORE} stateId: state { id } team { id key } description priority priorityLabel assignee { id name } project { ${PROJECT_REF} } labels(first: ${LABELS_PAGE}) { nodes { id name color } }
        comments(first: ${COMMENTS_PAGE}) { nodes { body createdAt user { name } } pageInfo { hasNextPage } }
      } }`,
      { id: args.id },
    )
    const raw = obj(data.issue)
    const issue = raw === null ? null : readIssue(raw)
    if (raw === null || issue === null) return null
    const comments = obj(raw.comments)
    const assignee = obj(raw.assignee)
    return {
      ...issue,
      description: str(raw.description),
      priority: num(raw.priority),
      priorityLabel: str(raw.priorityLabel),
      stateId: str(obj(raw.stateId)?.id),
      teamId: str(obj(raw.team)?.id),
      teamKey: str(obj(raw.team)?.key),
      assigneeId: typeof assignee?.id === 'string' ? assignee.id : null,
      assignee: nameOf(raw.assignee),
      labels: readLabels(raw.labels),
      project: readProject(raw.project),
      comments: nodes(comments).map((c) => ({
        author: nameOf(c.user) ?? '',
        body: str(c.body),
        createdAt: str(c.createdAt),
      })),
      hasMoreComments: obj(comments?.pageInfo)?.hasNextPage === true,
    }
  },
})

const projectDetail = tool({
  name: 'linear_project_detail',
  risk: 'read',
  description:
    'One Linear project by id with its description, lead, target date and issues; null when Linear does not know it.',
  input: Type.Object({ id: Uuid }, { additionalProperties: false }),
  call: async (args, io) => {
    const data = await graphql(
      io,
      `query($id: String!) { project(id: $id) {
        ${PROJECT_REF} url description targetDate lead { name }
        issues(first: ${PROJECT_ISSUES_PAGE}, orderBy: updatedAt) { nodes { ${ISSUE_CORE} priority assignee { name } } pageInfo { hasNextPage } }
      } }`,
      { id: args.id },
    )
    const raw = obj(data.project)
    const project = raw === null ? null : readProject(raw)
    if (raw === null || project === null) return null
    const issues = obj(raw.issues)
    return {
      ...project,
      url: str(raw.url),
      description: str(raw.description),
      lead: nameOf(raw.lead),
      targetDate: typeof raw.targetDate === 'string' ? raw.targetDate : null,
      issues: nodes(issues).flatMap((i) => {
        const issue = readIssue(i)
        return issue === null ? [] : [{ ...issue, priority: num(i.priority), assignee: nameOf(i.assignee) }]
      }),
      hasMoreIssues: obj(issues?.pageInfo)?.hasNextPage === true,
    }
  },
})

const search = tool({
  name: 'linear_search',
  risk: 'read',
  description:
    'Linear issues and projects matching a term (2 to 80 characters, one line); a TAG finds that issue first.',
  input: Type.Object(
    { term: Type.String({ minLength: 2, maxLength: 80, pattern: '^[^\\r\\n]*$' }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const term = args.term.trim()
    const tag = term.toUpperCase()
    const byTag = /^[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?-\d+$/.test(tag)
    const data = await graphql(
      io,
      `query($term: String!${byTag ? ', $tag: String!' : ''}) {
        ${byTag ? `byTag: issue(id: $tag) { ${ISSUE_CORE} priority project { id name } }` : ''}
        searchIssues(term: $term, first: ${SEARCH_PAGE}) { nodes { ${ISSUE_CORE} priority project { id name } } }
        searchProjects(term: $term, first: ${SEARCH_PAGE}) { nodes { ${PROJECT_REF} url } }
      }`,
      byTag ? { term, tag } : { term },
    )
    const issues = new Map<string, unknown>()
    const hit = obj(data.byTag)
    for (const raw of [...(hit === null ? [] : [hit]), ...nodes(obj(data.searchIssues))]) {
      const issue = readIssue(raw)
      if (issue === null || issues.has(issue.tag)) continue
      const project = obj(raw.project)
      issues.set(issue.tag, {
        ...issue,
        priority: num(raw.priority),
        project: typeof project?.id === 'string' ? { id: project.id, name: str(project.name) } : null,
      })
    }
    return {
      issues: [...issues.values()],
      projects: nodes(obj(data.searchProjects)).flatMap((raw) => {
        const project = readProject(raw)
        return project === null ? [] : [{ ...project, url: str(raw.url) }]
      }),
    }
  },
})

// ---------------------------------------------------------------------------------------------------- writes (P5-T66)

// cx-env's Linear writes (linear-client.ts @7d69dd2 `teamOptions`, `updateIssue`, `createComment`, `createIssue`) as
// this provider's tools. The panel's click is the approval: each write is one member's audited call through POST
// /api/hub/writes (memberTrackerWriteCaller takes only an issue tracker's write-internal tool), under the key's person.
// Only the fields cx-env's panel changes travel; ids are Linear's own, read back from linear_team_options.

export const COMMENT_MAX = 10_000
export const TITLE_MAX = 255
export const DESCRIPTION_MAX = 100_000
const LABELS_PER_PATCH = 50
const TEAM_PAGE = 100
const TeamKey = Type.String({ pattern: '^[A-Z][A-Z0-9]{0,9}$' })
const PriorityValue = Type.Integer({ minimum: 0, maximum: 4 })
// Triage is a state Linear moves cards into by itself, not one a person picks; the rest in workflow order.
const STATE_RANK = ['backlog', 'unstarted', 'started', 'completed', 'canceled']
const stateRank = (type: unknown) => {
  const i = STATE_RANK.indexOf(String(type))
  return i === -1 ? STATE_RANK.length : i
}
const idOf = (value: unknown): string | null => {
  const id = obj(value)?.id
  return typeof id === 'string' ? id : null
}

const teamOptions = tool({
  name: 'linear_team_options',
  risk: 'read',
  description:
    'What the write controls offer for the team of an issue (a TAG) or of a team (its id): its states in workflow order, its people (the key owner first, isMe), its labels and its open projects.',
  input: Type.Object({ ref: Type.Union([Tag, Uuid]) }, { additionalProperties: false }),
  call: async (args, io) => {
    const byTag = !/^[0-9a-fA-F-]{36}$/.test(args.ref)
    const fields = `id states(first: ${TEAM_PAGE}) { nodes { id name type color position } } labels(first: ${TEAM_PAGE}) { nodes { id name color isGroup } } members(first: ${TEAM_PAGE}) { nodes { id name active } } projects(first: ${TEAM_PAGE}) { nodes { id name color status { type } } }`
    const data = await graphql(
      io,
      byTag
        ? `query($ref: String!) { viewer { id } issue(id: $ref) { team { ${fields} } } }`
        : `query($ref: String!) { viewer { id } team(id: $ref) { ${fields} } }`,
      { ref: args.ref },
    )
    const team = obj(byTag ? obj(data.issue)?.team : data.team)
    if (team === null || typeof team.id !== 'string') return null
    const me = idOf(data.viewer)
    return {
      teamId: team.id,
      states: nodes(obj(team.states))
        .filter((s) => typeof s.id === 'string' && typeof s.name === 'string' && s.type !== 'triage')
        .sort((a, b) => stateRank(a.type) - stateRank(b.type) || num(a.position) - num(b.position))
        .map((s) => ({ id: s.id as string, name: s.name as string, type: str(s.type), color: str(s.color) })),
      people: nodes(obj(team.members))
        .filter((u) => typeof u.id === 'string' && typeof u.name === 'string' && u.active !== false)
        .map((u) => ({ id: u.id as string, name: u.name as string, isMe: u.id === me }))
        .sort((a, b) => Number(b.isMe) - Number(a.isMe) || a.name.localeCompare(b.name)),
      // A label group only organises its children: it cannot be put on a card.
      labels: nodes(obj(team.labels))
        .filter((l) => typeof l.id === 'string' && typeof l.name === 'string' && l.isGroup !== true)
        .map((l) => ({ id: l.id as string, name: l.name as string, color: str(l.color) })),
      projects: nodes(obj(team.projects))
        .filter(
          (p) =>
            typeof p.id === 'string' &&
            typeof p.name === 'string' &&
            !['completed', 'canceled'].includes(str(obj(p.status)?.type)),
        )
        .map((p) => ({ id: p.id as string, name: p.name as string, color: str(p.color) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    }
  },
})

const updateIssue = tool({
  name: 'linear_update_issue',
  risk: 'write-internal',
  description:
    "Changes an issue's state, assignee (null clears it), priority (0 none, 1 urgent .. 4 low) or labels (the full set) by TAG, with Linear ids read from linear_team_options. Returns the issue's new values.",
  input: Type.Object(
    {
      tag: Tag,
      patch: Type.Object(
        {
          stateId: Type.Optional(Uuid),
          assigneeId: Type.Optional(Type.Union([Uuid, Type.Null()])),
          priority: Type.Optional(PriorityValue),
          labelIds: Type.Optional(Type.Array(Uuid, { maxItems: LABELS_PER_PATCH, uniqueItems: true })),
        },
        { additionalProperties: false, minProperties: 1 },
      ),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const data = await graphql(
      io,
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue {
        ${ISSUE_CORE} stateId: state { id } priority priorityLabel assignee { id name } labels(first: ${LABELS_PER_PATCH}) { nodes { id name color } }
      } } }`,
      { id: args.tag, input: args.patch },
    )
    const payload = obj(data.issueUpdate)
    const raw = obj(payload?.issue)
    const issue = raw === null ? null : readIssue(raw)
    if (payload?.success !== true || raw === null || issue === null)
      return io.failure('Linear did not apply the change')
    return {
      issue: {
        ...issue,
        priority: num(raw.priority),
        priorityLabel: str(raw.priorityLabel),
        stateId: str(obj(raw.stateId)?.id),
        assigneeId: idOf(raw.assignee),
        assignee: nameOf(raw.assignee),
        labels: readLabels(raw.labels),
      },
    }
  },
})

const createComment = tool({
  name: 'linear_create_comment',
  risk: 'write-internal',
  description: `Posts a markdown comment (1 to ${COMMENT_MAX} characters) on an issue by TAG as the key's owner.`,
  input: Type.Object(
    { tag: Tag, body: Type.String({ minLength: 1, maxLength: COMMENT_MAX }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const body = args.body.trim()
    if (body === '') return io.failure('a comment needs text')
    const data = await graphql(
      io,
      'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body createdAt user { name } } } }',
      { input: { issueId: args.tag, body } },
    )
    const payload = obj(data.commentCreate)
    const comment = obj(payload?.comment)
    if (payload?.success !== true || comment === null || typeof comment.id !== 'string') {
      return io.failure('Linear did not post the comment')
    }
    return {
      comment: {
        id: comment.id,
        author: nameOf(comment.user) ?? '',
        body: str(comment.body),
        createdAt: str(comment.createdAt),
      },
    }
  },
})

const createIssue = tool({
  name: 'linear_create_issue',
  risk: 'write-internal',
  description:
    'Creates an issue in team `teamKey` with a title and a markdown description, and optionally a state, assignee, priority and project (Linear ids from linear_team_options). Returns its TAG and URL.',
  input: Type.Object(
    {
      teamKey: TeamKey,
      title: Type.String({ minLength: 1, maxLength: TITLE_MAX }),
      description: Type.String({ maxLength: DESCRIPTION_MAX }),
      stateId: Type.Optional(Uuid),
      assigneeId: Type.Optional(Uuid),
      priority: Type.Optional(PriorityValue),
      projectId: Type.Optional(Uuid),
    },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    const title = args.title.trim()
    if (title === '') return io.failure('a new issue needs a title')
    const teams = await graphql(
      io,
      'query($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { id } } }',
      { key: args.teamKey },
    )
    const teamId = idOf(nodes(obj(teams.teams))[0]) ?? io.failure(`no team ${args.teamKey}`)
    const { teamKey: _key, ...rest } = args
    const data = await graphql(
      io,
      'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
      { input: { ...rest, title, teamId } },
    )
    const payload = obj(data.issueCreate)
    const raw = obj(payload?.issue)
    if (payload?.success !== true || typeof raw?.identifier !== 'string') {
      return io.failure('Linear did not create the issue')
    }
    return { issue: { tag: raw.identifier, url: str(raw.url) } }
  },
})

export const BOARD_TOOLS = [
  myOpenIssues,
  looseIssues,
  projectsOverview,
  issueDetail,
  projectDetail,
  search,
  teamOptions,
  updateIssue,
  createComment,
  createIssue,
]
