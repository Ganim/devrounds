import type {
  FlowBoardRunJson,
  FlowDocumentJson,
  FlowRunJson,
  FlowRunSummaryJson,
  PlanVersionJson,
  PullRequestJson,
  TaskView,
  TriageSummaryJson,
} from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// The work board (P5 design §2.3 rows 26 and 28, cx-env `kanbanScreen`/`boardTaskPanel`/`architectScreen`): every
// task the delivery flow (task-to-pr) or its pull request flow (pr-round) ran on, placed by where its newest run is,
// plus the T- tasks no run has picked up yet. Nothing here is stored: the column is read from the runs, the pull
// request and the task each time, so the board can never disagree with `devrounds flow runs`.

/** The flow the board follows unless the URL names another (`?flow=`). */
export const DEFAULT_FLOW = 'task-to-pr'
/** The project flow a triage turn runs (planning/triage.ts TRIAGE_FLOW); a project without one triages by hand. */
export const TRIAGE_FLOW = 'triage'
/** Work tasks (planning/findings.ts WORK_KEY_PREFIX): the ones the triage column offers to start. */
export const WORK_PREFIX = 'T-'

export type Column = 'triage' | 'implementing' | 'shipping' | 'pr' | 'parked' | 'done'

export const COLUMNS: { key: Column; title: string; tone: Tone }[] = [
  { key: 'triage', title: 'Triage', tone: 'neutral' },
  { key: 'implementing', title: 'Implementing', tone: 'info' },
  { key: 'shipping', title: 'Shipping', tone: 'info' },
  { key: 'pr', title: 'PR open', tone: 'ok' },
  { key: 'parked', title: 'Needs a person', tone: 'warn' },
  { key: 'done', title: 'Done', tone: 'idle' },
]

type FlowNode = FlowDocumentJson['nodes'][string]

const edgesOf = (node: FlowNode | undefined): Record<string, string> =>
  node && 'next' in node && node.next ? node.next : {}

/**
 * The job nodes that open the pull request: those with an edge into a pull_request node (task-to-pr's `ship`). Read
 * from the document instead of a node name, so a flow that calls its nodes otherwise still gets a Shipping column.
 */
export function shipNodes(doc: FlowDocumentJson): Set<string> {
  const found = new Set<string>()
  for (const [key, node] of Object.entries(doc.nodes)) {
    if (node.kind !== 'job') continue
    if (Object.values(edgesOf(node)).some((to) => doc.nodes[to]?.kind === 'pull_request')) found.add(key)
  }
  return found
}

/** The flow the delivery flow's pull_request node starts for the pull request (task-to-pr's `pr-round`), or null. */
export function roundFlowOf(doc: FlowDocumentJson): string | null {
  for (const node of Object.values(doc.nodes)) if (node.kind === 'pull_request' && node.flow) return node.flow
  return null
}

/** The run input the document's templates read (`{{input.repo}}`), in order of first use: what a start must give. */
export function inputNamesOf(doc: FlowDocumentJson): string[] {
  const names = new Set<string>()
  for (const [, name] of JSON.stringify(doc.nodes).matchAll(/\{\{\s*input\.([A-Za-z0-9_]{1,64})\s*\}\}/g))
    names.add(name)
  return [...names]
}

/**
 * The path the stepper draws: from the start, each node's first edge, until a finish, a node with no edge or a node
 * already on the path (a loop such as pr-round's recheck). Nodes a run visits off this path show in its history only.
 */
export function plannedPath(doc: FlowDocumentJson): string[] {
  const path: string[] = []
  let at: string | undefined = doc.start
  while (at !== undefined && doc.nodes[at] && !path.includes(at)) {
    path.push(at)
    at = Object.values(edgesOf(doc.nodes[at]))[0]
  }
  return path
}

export type WorkCard = {
  task: TaskView
  column: Column
  /** The task's newest run of the board's flows; null for a work task no run picked up. */
  run: FlowBoardRunJson | null
  /** The task's open pull request, else its most recently changed one. */
  pr: PullRequestJson | null
  /** What the card says under the title: where a live run is, why a run parked. */
  note: string | null
}

const newest = <T>(items: T[], at: (item: T) => string): T | null =>
  items.reduce<T | null>((best, item) => (best === null || at(item) > at(best) ? item : best), null)

const ENDED_TASK = new Set(['done', 'cancelled'])

/**
 * Where each task sits. `runs` are the runs of the delivery flow and of its round flow (the board's server read sends
 * only each task's newest); `pulls` any state, most recently changed first. A parked run needs a person whatever else
 * is true; a finished task or a merged or closed pull request is done; a live run of the delivery flow is implementing
 * until its ship node, then shipping; any other live run, or an ended one with an open pull request, is in PR rounds.
 * A cancelled run needs no one (placeOf). A T- task no run picked up is in triage.
 */
export function placeCards({
  tasks,
  runs,
  pulls,
  flow,
  ship,
}: {
  tasks: TaskView[]
  runs: FlowBoardRunJson[]
  pulls: PullRequestJson[]
  flow: string
  ship: Set<string>
}): WorkCard[] {
  const runsOf = new Map<string, FlowBoardRunJson[]>()
  for (const run of runs) runsOf.set(run.task, [...(runsOf.get(run.task) ?? []), run])
  const pullsOf = new Map<string, PullRequestJson[]>()
  for (const pr of pulls) if (pr.task) pullsOf.set(pr.task, [...(pullsOf.get(pr.task) ?? []), pr])

  const cards: WorkCard[] = []
  for (const task of tasks) {
    const run = newest(runsOf.get(task.key) ?? [], (r) => r.startedAt)
    const taskPulls = pullsOf.get(task.key) ?? []
    const pr = taskPulls.find((p) => p.state === 'open') ?? taskPulls[0] ?? null
    if (run === null) {
      if (task.key.startsWith(WORK_PREFIX) && !ENDED_TASK.has(task.state)) {
        cards.push({ task, column: pr?.state === 'open' ? 'pr' : 'triage', run, pr, note: null })
      }
      continue
    }
    cards.push({ task, run, pr, ...placeOf(task, run, pr, flow, ship) })
  }
  return cards
}

function placeOf(
  task: TaskView,
  run: FlowRunSummaryJson,
  pr: PullRequestJson | null,
  flow: string,
  ship: Set<string>,
): { column: Column; note: string | null } {
  if (run.state === 'parked') return { column: 'parked', note: run.reason ?? 'parked' }
  if (ENDED_TASK.has(task.state)) return { column: 'done', note: null }
  if (pr && pr.state !== 'open') return { column: 'done', note: null }
  const at = run.node ? `at ${run.node.split(',').join(', ')}` : null
  if (run.state === 'running') {
    if (run.flow !== flow || pr) return { column: 'pr', note: at }
    const nodes = run.node?.split(',') ?? []
    return { column: nodes.some((n) => ship.has(n)) ? 'shipping' : 'implementing', note: at }
  }
  // A cancelled run (stopped, or a parked one a person dismissed) no longer waits for anyone (cx-env: it leaves the
  // board or follows its PR): an open PR keeps the card in PR rounds; a work task without one goes back to triage,
  // where Start sends it again; any other task is done with it.
  if (run.state === 'cancelled') {
    const note = run.reason ? `cancelled: ${run.reason}` : 'cancelled'
    if (pr) return { column: 'pr', note }
    return { column: task.key.startsWith(WORK_PREFIX) ? 'triage' : 'done', note }
  }
  return pr ? { column: 'pr', note: null } : { column: 'done', note: null }
}

/**
 * The input a start of the delivery flow on a task with no run gives: each name the document reads, from the newest
 * board run that has it, and `repo` from `fallbackRepo` (a linked pull request's repository) when no run has one.
 * `missing` names what stays unset, so the start is refused with a reason instead of a DR101 from the server.
 */
export function startInput(
  names: string[],
  runs: { input: Record<string, string> }[],
  fallbackRepo: string | null,
): { input: Record<string, string>; missing: string[] } {
  const input: Record<string, string> = {}
  const missing: string[] = []
  for (const name of names) {
    const value = runs.find((r) => r.input[name])?.input[name] ?? (name === 'repo' ? fallbackRepo : null)
    if (value) input[name] = value
    else missing.push(name)
  }
  return { input, missing }
}

/** The repository a run works on: its `repo` input (task-to-pr's), or null for a flow that takes none. */
export const repoOf = (run: FlowBoardRunJson | null): string | null => run?.input.repo ?? null

/** The board's filters (`?repo=` and `?assignee=`, NO_ASSIGNEE for tasks without one); '' keeps every card. */
export type CardFilter = { repo: string; assignee: string }
export const NO_ASSIGNEE = '-'

/**
 * The cards `filter` keeps. A card with no run (triage) has no repository yet, so a repository filter hides it.
 */
export function filterCards(cards: WorkCard[], filter: CardFilter): WorkCard[] {
  return cards.filter(
    (c) =>
      (filter.repo === '' || repoOf(c.run) === filter.repo) &&
      (filter.assignee === '' || (c.task.assignee ?? NO_ASSIGNEE) === filter.assignee),
  )
}

/** The values the board's filters offer: the repositories and assignees on its cards, sorted. */
export function filterOptions(cards: WorkCard[]): { repos: string[]; assignees: string[] } {
  const repos = new Set<string>()
  const assignees = new Set<string>()
  for (const c of cards) {
    const repo = repoOf(c.run)
    if (repo) repos.add(repo)
    if (c.task.assignee) assignees.add(c.task.assignee)
  }
  return { repos: [...repos].sort(), assignees: [...assignees].sort() }
}

/** The cards of `column`, the most recently moved first (by their newest run's start; triage by key, newest first). */
export function cardsIn(cards: WorkCard[], column: Column): WorkCard[] {
  const at = (c: WorkCard) => c.run?.startedAt ?? ''
  return cards
    .filter((c) => c.column === column)
    .sort((a, b) => (at(a) === at(b) ? b.task.key.localeCompare(a.task.key) : at(b).localeCompare(at(a))))
}

export type Action = { enabled: boolean; why: string | null }

const yes: Action = { enabled: true, why: null }
const no = (why: string): Action => ({ enabled: false, why })

/**
 * What the board-task modal offers on run `run` (its own document `doc`, the version it started on), with the
 * reason a person reads when an action is off. The server decides again on every call; this only spares a click
 * that would be refused. Resume, rerun and dismiss are human-only on the server (DR453); the web view signs in a
 * person. Dismiss is the cancel of a parked run (F-0031), which needs a reason, so it is its own action.
 */
export function runActions(
  run: FlowRunJson,
  doc: FlowDocumentJson | null,
): { cancel: Action; dismiss: Action; resume: Action; rerun: Action } {
  const parkedOrCancelled = run.state === 'parked' || run.state === 'cancelled'
  const last = run.nodes.at(-1)
  const edges = edgesOf(last ? doc?.nodes[last.node] : undefined)
  const resume =
    run.state !== 'parked'
      ? no(`Only a parked run resumes; this one is ${run.state}.`)
      : last?.kind !== 'park' || !('resumed' in edges || 'default' in edges)
        ? no(`It parked at ${last?.node ?? 'its start'} with no resume edge; rerun it from a node instead.`)
        : yes
  return {
    cancel: run.state === 'running' ? yes : no(`Only a running run cancels; this one is ${run.state}.`),
    dismiss: run.state === 'parked' ? yes : no(`Only a parked run is dismissed; this one is ${run.state}.`),
    resume,
    rerun: parkedOrCancelled ? yes : no(`Only a parked or cancelled run reruns; this one is ${run.state}.`),
  }
}

/**
 * The nodes a run may rerun from: those it reached, oldest first, outside any join or race branch (the server refuses
 * a branch node, DR318: the block reruns all its branches).
 */
export function rerunNodes(run: FlowRunJson): string[] {
  return [...new Set(run.nodes.filter((n) => n.branch === null).map((n) => n.node))]
}

/**
 * The agent sessions of a run's job nodes, newest first, one entry per session with the node it ran for: the modal
 * shows the first one's conversation unless the stepper picks another.
 */
export function sessionsOf(run: FlowRunJson): { node: string; session: string }[] {
  const seen = new Set<string>()
  const found: { node: string; session: string }[] = []
  for (const n of [...run.nodes].reverse()) {
    if (n.session === null || seen.has(n.session)) continue
    seen.add(n.session)
    found.push({ node: n.node, session: n.session })
  }
  return found
}

/** Whether `task` may start the delivery flow now, and why not: a live run of it already holds the task (DR314). */
/**
 * What the bulk bar (P5-T31, parity row 25) may do with the picked cards, each action only on the cards it fits: start
 * the flow on the ones no run picked up yet (Triage), cancel the running runs, dismiss the parked ones. A picked card
 * that fits none (done, a cancelled run) is counted, so the bar says why nothing happens to it.
 */
export function bulkTargets(
  cards: WorkCard[],
  picked: ReadonlySet<string>,
): { start: string[]; cancel: string[]; dismiss: string[]; other: number } {
  const targets = { start: [] as string[], cancel: [] as string[], dismiss: [] as string[], other: 0 }
  for (const card of cards) {
    if (!picked.has(card.task.key)) continue
    if (card.column === 'triage' && card.run === null) targets.start.push(card.task.key)
    else if (card.run?.state === 'running') targets.cancel.push(card.run.id)
    else if (card.run?.state === 'parked') targets.dismiss.push(card.run.id)
    else targets.other++
  }
  return targets
}

export function startAction(task: TaskView, runs: FlowRunSummaryJson[]): Action {
  if (ENDED_TASK.has(task.state)) return no(`${task.key} is ${task.state}.`)
  // Any live run of the task, its pull request flow's included: a second delivery while a round works the PR would
  // race it, though the server only refuses one per source (DR314).
  const live = runs.find((r) => r.task === task.key && r.state === 'running')
  return live ? no(`A ${live.flow} run of ${task.key} is running.`) : yes
}

const RUN_TONE: Record<string, Tone> = { running: 'info', done: 'ok', parked: 'warn', cancelled: 'idle' }
export const flowRunTone = (state: string): Tone => RUN_TONE[state] ?? 'neutral'

const CI: Record<string, { tone: Tone; label: string }> = {
  success: { tone: 'ok', label: 'CI passed' },
  failure: { tone: 'danger', label: 'CI failed' },
  pending: { tone: 'info', label: 'CI running' },
}
/** The pull request's CI as a badge (the pull requests view words it the same way). */
export const ciOf = (pr: PullRequestJson): { tone: Tone; label: string } =>
  CI[pr.ci ?? ''] ?? { tone: 'idle', label: 'no CI' }

/** What a task is (planning/triage.ts ITEM_KINDS), offered by the dispatch form and the triage modal. */
export const ITEM_KINDS = ['bug', 'idea', 'feature', 'chore', 'question', 'other'] as const

const KIND_TONE: Record<string, Tone> = { bug: 'danger', idea: 'info', feature: 'ok', chore: 'idle', question: 'warn' }
export const kindTone = (kind: string): Tone => KIND_TONE[kind] ?? 'neutral'

/**
 * Where a triage card's conversation with the triager is, as one badge: the triager working, questions waiting for a
 * person, a plan ready to promote. Null when nothing happened yet. A running triage run wins: a new version is coming.
 */
export function triageState(s: TriageSummaryJson | undefined): { tone: Tone; label: string } | null {
  if (!s) return null
  if (s.run?.state === 'running') return { tone: 'info', label: 'triager working' }
  if (s.run?.state === 'parked') return { tone: 'warn', label: 'triager needs a person' }
  const plan = s.plan
  if (!plan) return null
  if (plan.questions > 0 && !plan.answered)
    return { tone: 'warn', label: `plan v${plan.version} · ${plan.questions} questions` }
  return { tone: 'ok', label: `plan v${plan.version}${plan.answered ? ' · answered' : ''}` }
}

/**
 * The link kind promote must ask for: the delivery flow's requires_link when the task has no link of that kind (the
 * start would refuse it, DR322). Null when nothing is missing.
 */
export function missingLink(doc: FlowDocumentJson | null, task: TaskView): string | null {
  const kind = doc?.requires_link
  return kind && !task.links.some((l) => l.kind === kind) ? kind : null
}

/** Whether the newest plan waits for answers: it has questions and nobody answered them. */
export const awaitsAnswers = (plan: PlanVersionJson | undefined): boolean =>
  plan !== undefined && plan.questions.length > 0 && plan.answers === null

/**
 * One answer per question from the card's single reply box (F-0063): cx-env V1 has one box and its triager reads the
 * reply whole, but a DevRounds plan takes one answer per question. A reply numbered like the questions ("1. …",
 * "2. …", lines up to the next number belong to it) answers each on its own; any other reply answers all of them.
 */
export function answersOf(reply: string, questions: number): string[] {
  const parts = new Map<number, string[]>()
  let at: number | null = null
  for (const line of reply.split('\n')) {
    const head = /^\s*(\d+)[.)]\s+(.*)$/.exec(line)
    if (head && Number(head[1]) >= 1 && Number(head[1]) <= questions && !parts.has(Number(head[1]))) {
      at = Number(head[1])
      parts.set(at, [head[2]])
    } else if (at !== null) parts.get(at)?.push(line)
  }
  const each = Array.from({ length: questions }, (_, i) => (parts.get(i + 1) ?? []).join('\n').trim())
  return each.every((a) => a !== '') ? each : Array.from({ length: questions }, () => reply)
}

/** An attachment the modal shows as an image (the server serves these inline, everything else as a download). */
export const isImage = (mediaType: string): boolean =>
  ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mediaType)

/** An https link the host gave, or null. */
export const safeHostLink = (url: string | null): string | null => (url?.startsWith('https://') ? url : null)

/** The issue page of a link (`#/issues/<provider>:<ref>`, features/integrations); the page says when no provider reads it. */
export const issueHref = (link: { kind: string; ref: string }): string =>
  `#/issues/${encodeURIComponent(`${link.kind}:${link.ref}`)}`
