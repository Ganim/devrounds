import type { endpoints } from './contract.ts'

// Apart from live.ts, which needs the query client (a .tsx node cannot load), so contract.test.ts can check it.

type QueryName = keyof typeof endpoints

/**
 * The queries each live topic refreshes (topics: control-plane migrations/0035_live_notify.ts, the later migrations
 * that add watched tables, and the gateway's `machine`). `reset` (events may have been lost) refreshes everything; `log` feeds the run log tail (live.ts
 * onRunLog); a topic no page shows yet maps to [].
 */
export const TOPIC_QUERIES: Record<string, QueryName[] | 'all'> = {
  reset: 'all',
  // The pull requests view shows the state of each one's task.
  // Triage plans and attachments notify as `plan` too (0049_triage.ts); a triage run as `flow`.
  // Patrols are not watched tables (0052_patrols.ts): the monitors screen (P5-T27) follows what they touch, the state of
  // the findings they opened (here), their sweeps (`flow`), their schedule (`queue`), the pull requests and agent
  // spend of their findings (`pull`, `run`). A compile run ending (`run`) is when the compiler stored a version.
  plan: [
    'plan',
    'balance',
    'events',
    'pullRequests',
    'pullRequest',
    'triageBoard',
    'triageItem',
    'architectBoard',
    'patrolMonitor',
    'patrolReview',
    // Fluxo: a project's dispatch pause on the overview; the agents' activity is plan events (P5-T86).
    'fluxoOverview',
    'fluxoActivity',
  ],
  // A job's state feeds the job counts of the batch and gate lists.
  // A job type's terminal block and agent feed the sessions page's launch dialog and composer.
  // The flow editor's node catalog offers a job node per job type.
  // Agent budgets and their hold notify as `job` (0072_live_operational.ts): Fluxo › Agentes and its kill switch.
  job: [
    'jobs',
    'queues',
    'batches',
    'batch',
    'gates',
    'sessionJobTypes',
    'flowCatalog',
    'agentBudgets',
    'fluxoOverview',
    'fluxoQueues',
    'fluxoQueue',
    'fluxoAgents',
    'fluxoAgent',
    // The Esteira marks agent job nodes by their job type.
    'esteiraFlow',
  ],
  // A check's run is listed in its gate and batch.
  // A run's state and its environment reading feed the worktrees of the environments view. A verdict on a run
  // (run_feedback, 0037_run_feedback.ts) notifies as its run: the run page and the indicators show it.
  // Terminal sessions, their instructions and attaches notify as `run` too (0042_sessions.ts).
  run: [
    'sessions',
    'sessionDetail',
    // A turn is written by the hook that updates its session's row (sessions/service.ts report).
    'sessionTurns',
    'runs',
    'run',
    'runFeedback',
    'jobs',
    'queues',
    'machines',
    'indicators',
    'indicatorsNow',
    'gate',
    'batch',
    'gateIndicators',
    'environments',
    // The work board's stepper shows the state of a flow run's open job node's run.
    'flowRun',
    // A session asking a question is a bubble of the notification dock (P5-T23).
    'notifications',
    'patrolMonitor',
    'patrolReview',
    // The header's project switcher counts each project's live sessions and running runs (P5-T32).
    'projects',
    // A run's recorded cost: today's spend of each agent budget, and a merged pull request's spend (P5-T33).
    'agentBudgets',
    'deliveryIndicators',
    // A work slot's card reads its verb's run (busy, outcome) (P5-T63).
    'slots',
    // Fluxo's run, queue and agent screens count runs and their spend.
    'fluxoOverview',
    'fluxoDigest',
    'fluxoRun',
    'fluxoRunStats',
    'fluxoQueues',
    'fluxoQueue',
    'fluxoAgents',
    'fluxoAgent',
    // The Esteira's lit run shows its job runs as Fluxo's run does.
    'esteiraFlow',
  ],
  log: [],
  // Schedules notify as `queue` (0035_live_notify.ts).
  queue: ['queues', 'jobs', 'schedules', 'patrolMonitor', 'patrolReview', 'fluxoOverview', 'fluxoQueues', 'fluxoQueue'],
  // A machine report rewrites its row: the System page and the header's CPU/RAM rings read it (P5-T32).
  machine: ['machines', 'indicatorsNow', 'system'],
  gate: ['indicators', 'indicatorsNow', 'gates', 'gate', 'gateIndicators', 'environments'],
  // Fluxo's proposals are convention sets awaiting a decision.
  conventions: [
    'conventions',
    'conventionsVersion',
    'conventionsDiff',
    'fluxoOverview',
    'fluxoDigest',
    'fluxoProposals',
    'fluxoProposal',
  ],
  // A pull request lists its flow runs.
  // The work board places each task by its latest flow run (P5-T18).
  // A parked flow run is a bubble of the notification dock (P5-T23).
  // The flow editor lists the flows and a flow's versions (P5-T03).
  flow: [
    'pullRequests',
    'pullRequest',
    'flow',
    'flowBoard',
    'flowRuns',
    'flowRun',
    // Atividade lists the flow runs as cx-env's Rastro (P5-T55).
    'traceRuns',
    'traceRun',
    'traceStats',
    'notifications',
    'flows',
    'flowVersions',
    // A triage run's state shows on its card and in the modal (P5-T29).
    'triageBoard',
    'triageItem',
    'architectBoard',
    'patrolMonitor',
    'patrolReview',
    // A measure node stores its verdict as a flow run moves on; a merged pull request's rework counts flow runs.
    'measurements',
    'deliveryIndicators',
    // A trigger's fires show the state of the flow run each started (P5-T41).
    'trigger',
    // Fluxo reads flows and flow runs on every screen but Alertas.
    'fluxoOverview',
    'fluxoDigest',
    'fluxoRuns',
    'fluxoRun',
    'fluxoRunStats',
    'fluxoFlowStats',
    'fluxoFlowDefinition',
    // The Esteira draws flows, their versions and a run's node states.
    'esteiraFlows',
    'esteiraFlow',
  ],
  // Webhook triggers and their fires (0072_live_operational.ts); Fluxo › Definição and the Esteira list a flow's
  // triggers.
  trigger: ['triggers', 'trigger', 'fluxoOverview', 'fluxoFlowDefinition', 'esteiraFlows', 'esteiraFlow'],
  // Work slots and their settings (0072_live_operational.ts): a verb or a refresh moves a slot's state.
  slot: ['slots'],
  // A delivery or the reconciliation changed a pull request (0043_pull_request_view.ts); a review request posted
  // (0047_notifications.ts) notifies as its pull request.
  // The conflict map re-reads a pull request's files only when its head moved (engines/webhooks/merge.ts).
  pull: [
    'pullRequests',
    'pullRequest',
    'pullRequestConflicts',
    'reviewRequest',
    // The PRs settings (0067_review_settings.ts) notify as a pull request.
    'reviewSettings',
    'patrolMonitor',
    'patrolReview',
    'deliveryIndicators',
    // An item's PR chip on the Agentes board (P5-T53).
    'architectBoard',
    'fluxoDigest',
  ],
  // The vault and the hub (0039_hub_member_reads.ts): secrets, grants and provider settings as `vault`; secret uses and
  // hub calls as `hub`, throttled by the server. Never `hubRead`: each refetch would be a new audited provider call.
  // A secret set or granted, or a provider set, can make voice input, messages or mail ready (speechStatus,
  // messagingStatus, mailCalendarStatus). Never the messages or mail themselves: each refetch is a call to a
  // rate-limited service, so they poll (resources.ts).
  vault: ['secrets', 'secretUses', 'providers', 'speechStatus', 'messagingStatus', 'mailCalendarStatus'],
  hub: ['hubCalls', 'secrets', 'secretUses', 'providers'],
  // A run uploaded an artifact, or the hourly sweep removed expired ones (0048_artifacts.ts).
  artifact: ['artifacts'],
}

/** The queries to refresh for `topics`, 'all' when one of them says so; unknown topics refresh nothing. */
export function queriesOf(topics: Iterable<string>): Set<QueryName> | 'all' {
  const names = new Set<QueryName>()
  for (const topic of topics) {
    const mapped = TOPIC_QUERIES[topic] ?? []
    if (mapped === 'all') return 'all'
    for (const name of mapped) names.add(name)
  }
  return names
}
