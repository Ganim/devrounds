// The only web file that imports server code, and only its types: erased by esbuild, so the bundle never pulls in the
// control plane. The keys of these types are a contract (see planning/view.ts); boundaries.test.ts keeps every other
// file off control-plane/src, and contract.test.ts fails an endpoint below that has no route on the server.

import type { BatchSummary, GateSummary } from '../../../control-plane/src/api/view-routes.ts'
import type { AccountMember, AccountView } from '../../../control-plane/src/auth/account.ts'
import type { CodeFile, CodeRepo, CodeTree, TaskChanges } from '../../../control-plane/src/code/service.ts'
import type { VersionDiff } from '../../../control-plane/src/conventions/diff-versions.ts'
import type { ConventionsSummary, VersionSummary, VersionView } from '../../../control-plane/src/conventions/service.ts'
import type { BudgetView } from '../../../control-plane/src/engines/agent-runtime/budgets.ts'
import type {
  DevToolsMessage,
  ElementRow,
  NetRow,
  RedactedHeader,
} from '../../../control-plane/src/engines/browser/devtools.ts'
import type { DrawerView } from '../../../control-plane/src/engines/browser/drawer.ts'
import type { DrawerViewport, ViewerMessage } from '../../../control-plane/src/engines/browser/drawer-protocol.ts'
import type { StreamStats } from '../../../control-plane/src/engines/browser/drawer-stream.ts'
import type { StreamMode } from '../../../control-plane/src/engines/browser/stream-tuning.ts'
import type { HubCallView } from '../../../control-plane/src/engines/hub/calls.ts'
import type { ProviderView } from '../../../control-plane/src/engines/hub/settings.ts'
import type {
  CalendarEvent,
  MailPage,
  MailThread,
  MailThreadRow,
} from '../../../control-plane/src/engines/mail-calendar/contract.ts'
import type {
  CalendarRange,
  MailboxList,
  MailCalendarStatus,
} from '../../../control-plane/src/engines/mail-calendar/service.ts'
import type {
  ConversationList,
  ConversationPage,
  MessagingDirectory,
  MessagingFeed,
  MessagingStatus,
  ThreadPage,
} from '../../../control-plane/src/engines/messaging/service.ts'
import type { SpeechStatus } from '../../../control-plane/src/engines/speech/service.ts'
import type { ArtifactView } from '../../../control-plane/src/engines/storage/artifacts.ts'
import type { DeliveryIndicators } from '../../../control-plane/src/engines/webhooks/delivery.ts'
import type { ConflictMapView, MergeMethod, MergeResult } from '../../../control-plane/src/engines/webhooks/merge.ts'
import type { PullRequestView, RepoView } from '../../../control-plane/src/engines/webhooks/service.ts'
import type { TriggerDetail, TriggerView } from '../../../control-plane/src/engines/webhooks/triggers.ts'
import type { EnvironmentsView } from '../../../control-plane/src/environments/inventory.ts'
import type { FlowCatalog } from '../../../control-plane/src/flows/catalog.ts'
import type { MeasurementView } from '../../../control-plane/src/flows/correction.ts'
import type { FlowPlan, FlowVersionSummary } from '../../../control-plane/src/flows/editor.ts'
import type { EsteiraFlow, EsteiraFlowItem } from '../../../control-plane/src/flows/esteira.ts'
import type { EsteiraApplied, EsteiraPlan } from '../../../control-plane/src/flows/esteira-plans.ts'
import type {
  FluxoDigest,
  FluxoFlowStats,
  FluxoJobInsight,
  FluxoOverview,
  FluxoRunCard,
  FluxoRunDetail,
} from '../../../control-plane/src/flows/fluxo.ts'
import type {
  FluxoActivityRow,
  FluxoAgent,
  FluxoAgentCard,
  FluxoAlerts,
  FluxoDevice,
  FluxoFlowDefinition,
  FluxoProposal,
  FluxoProposalCard,
  FluxoQueue,
  FluxoQueueCard,
} from '../../../control-plane/src/flows/fluxo-areas.ts'
import type {
  FlowBoard,
  FlowRunSummary,
  FlowRunView,
  FlowSummary,
  FlowView,
} from '../../../control-plane/src/flows/service.ts'
import type { TraceRun, TraceRunSummary, TraceStepStat } from '../../../control-plane/src/flows/trace.ts'
import type { CheckIndicatorRow, GateIndicatorRow } from '../../../control-plane/src/gates/indicators.ts'
import type { GateView } from '../../../control-plane/src/gates/service.ts'
import type { BatchInput } from '../../../control-plane/src/jobs/batch-file.ts'
import type { BatchView, JobSummary } from '../../../control-plane/src/jobs/enqueue.ts'
import type { MachineView } from '../../../control-plane/src/machines/service.ts'
import type { SystemMachine, SystemView } from '../../../control-plane/src/machines/system.ts'
import type { Dock } from '../../../control-plane/src/notifications/dock.ts'
import type { PushDevice, PushStatus, TestResult } from '../../../control-plane/src/notifications/push.ts'
import type {
  PublishResult,
  ReviewRequestResult,
  ReviewRequestView,
} from '../../../control-plane/src/notifications/review-request.ts'
import type { ReviewSettings, SavedReviewSettings } from '../../../control-plane/src/notifications/review-settings.ts'
import type { PatrolMonitorRow, PatrolReview } from '../../../control-plane/src/patrols/monitor.ts'
import type { PatrolVersionView, PatrolView } from '../../../control-plane/src/patrols/service.ts'
import type { ArchitectBoard } from '../../../control-plane/src/planning/architect.ts'
import type { BalanceRow } from '../../../control-plane/src/planning/balance.ts'
import type { OpenedTask } from '../../../control-plane/src/planning/findings.ts'
import type { ProjectInput } from '../../../control-plane/src/planning/project-admin.ts'
import type { ProjectSummary } from '../../../control-plane/src/planning/projects.ts'
import type {
  AttachmentView,
  PlanVersionView,
  TriageBoard,
  TriageItem,
} from '../../../control-plane/src/planning/triage.ts'
import type {
  CriterionView,
  EventView,
  LinkView,
  PhaseView,
  PlanView,
  TaskView,
} from '../../../control-plane/src/planning/view.ts'
import type { Pref } from '../../../control-plane/src/prefs/service.ts'
import type { QueueView } from '../../../control-plane/src/queues/service.ts'
import type { RunFeedback } from '../../../control-plane/src/runs/feedback.ts'
import type { ImprovementReport } from '../../../control-plane/src/runs/improvement.ts'
import type { IndicatorRow, IndicatorsNow } from '../../../control-plane/src/runs/indicators.ts'
import type { LogLine } from '../../../control-plane/src/runs/log-store.ts'
import type { StepBaseline } from '../../../control-plane/src/runs/step-baselines.ts'
import type { RunRow, RunSummary, RunView } from '../../../control-plane/src/runs/view.ts'
import type { Unplaced } from '../../../control-plane/src/scheduler/placeable.ts'
import type { FiredSchedule, ScheduleSettings, ScheduleView } from '../../../control-plane/src/scheduler/schedules.ts'
import type { SecretView, UseView } from '../../../control-plane/src/secrets/service.ts'
import type { SessionFileView } from '../../../control-plane/src/sessions/attachments.ts'
import type { LaunchSource, LaunchTarget, SessionDefaultsInput } from '../../../control-plane/src/sessions/defaults.ts'
import type { SessionDetail, SessionJobType, SessionView } from '../../../control-plane/src/sessions/service.ts'
import type { TurnsPage } from '../../../control-plane/src/sessions/turns.ts'
import type { SlotsView, SlotView } from '../../../control-plane/src/slots/contract.ts'
import type { DeliveryReport } from '../../../control-plane/src/stats/delivery.ts'
import type { Goal } from '../../../control-plane/src/stats/goals.ts'
import type { BaselineView, TargetView } from '../../../control-plane/src/visual/service.ts'

export type {
  BalanceRow,
  CriterionView,
  EventView,
  IndicatorRow,
  IndicatorsNow,
  LinkView,
  PhaseView,
  PlanView,
  TaskView,
}

// A server type as it arrives in JSON: every Date is an ISO string.
type Wire<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T

export type RunSummaryJson = Wire<RunSummary>
export type RunRowJson = Wire<RunRow>
export type RunListJson = { runs: RunRowJson[]; nextCursor: string | null }
export type JobListJson = { jobs: Wire<JobSummary>[]; nextCursor: string | null }
export type QueueJson = Wire<QueueView>
// GET /api/machines adds whether the machine has a live session.
export type MachineJson = Wire<MachineView> & { connected: boolean }
// GET /api/system (machines/system.ts), each machine with whether it has a live session.
// `commands`: the machine commands its executor's session negotiated (machine-commands, reclaim); empty offline.
export type SystemMachineJson = Wire<SystemMachine> & { connected: boolean; commands: string[] }
export type SystemJson = Omit<Wire<SystemView>, 'machines'> & { machines: SystemMachineJson[] }
// GET /api/projects (planning/projects.ts): the tenant's projects with their live counts, for the header switcher.
export type ProjectSummaryJson = Wire<ProjectSummary>
export type ProjectListJson = { projects: ProjectSummaryJson[] }
export type ProjectInputJson = Omit<ProjectInput, 'key'>
export type ProjectSavedJson = { eventId: string; key: string }
export type RunJson = Wire<RunView>
// GET /runs/:id/logs: the cursor is a line seq.
export type LogPageJson = { lines: LogLine[]; nextCursor: number | null }
// GET /conventions, /conventions/:version and /conventions/:version/diff (conventions/service.ts).
export type ConventionsSummaryJson = Wire<ConventionsSummary>
export type ConventionsVersionJson = Wire<VersionView>
export type ConventionsDiffJson = VersionDiff & { version: number; against: number | null }
// POST /conventions/:version/approve|reject: the decided version.
export type ConventionsDecidedJson = Wire<VersionSummary>
// The overview (P5-T33): agent budgets with today's spend, yesterday's improvement report, measured changes.
export type AgentBudgetJson = BudgetView
export type ImprovementReportJson = ImprovementReport
export type MeasurementJson = Wire<MeasurementView>
// GET /indicators/pull-requests (engines/webhooks/delivery.ts): merged, lead time, rework and spend per period.
export type DeliveryIndicatorsJson = DeliveryIndicators
// GET /stats/delivery (stats/delivery.ts): the Métricas screen's report of a period, its goals evaluated (P5-T64).
export type DeliveryReportJson = DeliveryReport
export type GoalJson = Goal
// GET /slots (slots/service.ts): Configurações › Slots de trabalho in cx-env's /api/slots shape (P5-T63).
export type SlotsJson = SlotsView
export type SlotJson = SlotView
// GET/PUT /prefs/:name (prefs/service.ts): an unset pref reads as value null.
export type PrefJson = Wire<Pref>
// What a planning write answers (planning/service.ts Mutation, plus `delivered` on moves that can deliver a phase).
export type MutationJson = { eventId: string; delivered?: string | null }
export type SignedIn = { user: { email: string; name: string } }
// GET /gates, /gates/:id (gates/service.ts; each check adds why a queued one is not placed), /batches, /batches/:id,
// /schedules and /indicators/gates (P5-T13).
export type GateSummaryJson = Wire<GateSummary>
export type GateListJson = { gates: GateSummaryJson[]; nextCursor: string | null }
export type GateJson = Wire<GateView> & {
  checks: (Wire<GateView['checks'][number]> & { unplaced: Unplaced | null })[]
}
export type BatchListJson = { batches: Wire<BatchSummary>[]; nextCursor: string | null }
export type BatchJson = Wire<BatchView>
// The body of POST /batches (jobs/batch-file.ts).
export type BatchInputJson = BatchInput
export type ScheduleJson = Wire<ScheduleView>
export type { ScheduleSettings }
// Run and ops actions (P5-T34): POST /schedules/:schedule/fire, POST /queues/:queue/drain, GET /runs/:id/step-baselines
// and one `data:` of the SSE GET /runs/:id/logs/live.
export type FiredScheduleJson = Wire<FiredSchedule>
export type DrainedQueueJson = { queue: QueueJson; stopped: string[] }
export type StepBaselinesJson = { windowDays: number; steps: StepBaseline[] }
export type LiveLogJson = { stream: 'stdout' | 'stderr'; lines: string[] }
export type GateIndicatorsJson = { gates: GateIndicatorRow[]; checks: CheckIndicatorRow[] }
// GET /environments (environments/inventory.ts, P5-T20).
export type EnvironmentsJson = Wire<EnvironmentsView>
export type WorktreeJson = EnvironmentsJson['worktrees'][number]
// GET/PUT/DELETE /runs/:id/feedback (runs/feedback.ts, P5-T26): the caller's own entry first.
export type RunFeedbackJson = Wire<RunFeedback>
// The integrations, vault, hub audit and issues pages (P5-T21): GET /api/providers (engines/hub/settings.ts), GET
// /api/secrets and /api/secrets/:name/uses (secrets/service.ts: names, grants and uses, never a value), GET
// /api/hub/calls (engines/hub/calls.ts) and POST /api/hub/reads, a human member's read tool call; POST /api/hub/writes,
// a human member's write to an issue tracker (P5-T35), answers the same shape.
export type ProviderJson = Wire<ProviderView>
export type ProviderListJson = { providers: ProviderJson[] }
export type SecretJson = Wire<SecretView>
export type SecretUseJson = Wire<UseView>
export type HubCallJson = Wire<HubCallView>
export type HubCallListJson = { calls: HubCallJson[] }
export type HubReadJson = { result: unknown }
// The pull requests view (P5-T19): GET /pull-requests and /pull-requests/:id (engines/webhooks/service.ts), and the
// tenant's linked repositories (GET /api/vcs/repos) for the repository filter.
export type PullRequestJson = Wire<PullRequestView>
export type PullRequestListJson = { pullRequests: PullRequestJson[] }
// The merge box and the conflict map (P5-T31, engines/webhooks/merge.ts): both a human member's.
export type ConflictMapJson = ConflictMapView
export type MergeResultJson = MergeResult
export type MergeMethodJson = MergeMethod
// The webhook triggers page (P5-T41): GET /triggers, /triggers/:trigger and POST /triggers/:trigger/enabled
// (engines/webhooks/triggers.ts); setting a whole trigger stays `devrounds trigger set`.
export type TriggerJson = Wire<TriggerView>
export type TriggerDetailJson = Wire<TriggerDetail>
export type TriggerFireJson = TriggerDetailJson['fires'][number]
export type RepoJson = Wire<RepoView>
// Terminal sessions (P4-T08 routes, P5-T16 page): the list, one session with its instructions and attaches, and the
// terminal job types with the slash commands and models their runtime offers.
export type SessionJson = Wire<SessionView>
export type SessionListJson = { sessions: SessionJson[] }
export type SessionDetailJson = Wire<SessionDetail>
export type SessionInstructionJson = SessionDetailJson['instructions'][number]
// The session modal's conversation (P5-T46, sessions/turns.ts): a page of turns, oldest first.
export type SessionTurnsJson = Wire<TurnsPage>
export type SessionTurnJson = SessionTurnsJson['turns'][number]
// What the agent's hooks read on its machine (P5-T47, sessions/telemetry.ts): its subagents (Subtarefas) and the slash
// commands its checkout, user and plugins add to the job type's own.
export type SessionSubagentJson = SessionDetailJson['subagentList'][number]
export type SessionCommandJson = SessionDetailJson['slashCommands'][number]
export type SessionJobTypeJson = SessionJobType
export type SessionJobTypesJson = { jobTypes: SessionJobTypeJson[] }
// What "Novo terminal" opens (P5-T45, sessions/defaults.ts): the project's defaults, and what a launch opens now.
export type SessionLaunchJson = LaunchSource
export type SessionDefaultsJson = { defaults: SessionLaunchJson | null; launch?: SessionLaunchJson | null }
export type SessionDefaultsInputJson = SessionDefaultsInput
// What the Projetos screen's ▶ launches (P5-T66): a Linear card's `/work`, or a project's orchestrator.
export type SessionLaunchTargetJson = LaunchTarget
export type SessionFileJson = Wire<SessionFileView>
// Voice input in the composer (P5-T24, api/speech-routes.ts): which provider serves each step, and the two calls.
export type SpeechStatusJson = SpeechStatus
export type SpeechTextJson = { text: string; provider: string }
export type SpeechTranscriberJson = SpeechStatusJson['transcribers'][number]
// The work board (P5-T18): flows and flow runs (flows/service.ts; `devrounds flow show|runs|run|cancel|resume|rerun`)
// and the T- task a dispatch opens (POST /work-tasks; `devrounds task new|from-issue`).
export type FlowJson = Wire<FlowView>
export type FlowDocumentJson = FlowJson['document']
export type FlowRunJson = Wire<FlowRunView>
export type FlowNodeRunJson = FlowRunJson['nodes'][number]
export type FlowRunSummaryJson = Wire<FlowRunSummary>
// The work board's read (P5-T28): each task's newest run of the flow or its pull request flow, with the run's input.
export type FlowBoardJson = Wire<FlowBoard>
export type FlowBoardRunJson = FlowBoardJson['runs'][number]
export type OpenedTaskJson = OpenedTask
// Triage (P5-T29, planning/triage.ts; `devrounds triage show|plan|answer|promote|kind|attach`): what a task is, the
// triager's plan versions with their questions and a person's answers, the files dropped on it and its triage run.
export type TriageBoardJson = Wire<TriageBoard>
export type TriageSummaryJson = TriageBoardJson['items'][number]
export type TriageItemJson = Wire<TriageItem>
// The Agentes screen (P5-T53, planning/architect.ts): cx-env's Architect board in its own words.
export type ArchitectBoardJson = Wire<ArchitectBoard>
export type BoardItemJson = ArchitectBoardJson['items'][number]
export type PlanVersionJson = Wire<PlanVersionView>
export type AttachmentJson = Wire<AttachmentView>
export type AnsweredJson = { plan: PlanVersionJson; run: FlowRunJson | null }
export type PromotedJson = { plan: PlanVersionJson | null; run: FlowRunJson }
// The flow editor (P5-T03, flows/editor.ts): the project's flows, a flow's versions, the plan of a document (its first
// problem as `flow set` reports it, its warnings and its changes against the latest version).
export type FlowSummaryJson = Wire<FlowSummary>
export type FlowVersionJson = Wire<FlowVersionSummary>
export type FlowPlanJson = FlowPlan
export type FlowChangeJson = FlowPlan['changes'][number]
// The node catalog the palette and inspector render (P5-T04, flows/catalog.ts): node kinds with their fields, and the
// project's job types.
export type FlowCatalogJson = FlowCatalog
export type CatalogKindJson = FlowCatalog['kinds'][number]
export type CatalogFieldJson = CatalogKindJson['fields'][number]
export type CatalogValueJson = CatalogFieldJson['value']
export type CatalogJobTypeJson = FlowCatalog['jobTypes'][number]
// Messages (P5-T05, api/messaging-routes.ts): the chat workspace of the credential in the vault, read and written from
// the web. The service answers plain JSON (no dates), so these are its own types.
export type MessagingStatusJson = MessagingStatus
export type MessagingDirectoryJson = MessagingDirectory
export type ConversationListJson = ConversationList
export type ConversationRowJson = ConversationList['conversations'][number]
export type ConversationPageJson = ConversationPage
export type ChatMessageJson = ConversationPage['messages'][number]
export type ThreadPageJson = ThreadPage
export type MessagingFeedJson = MessagingFeed
export type FeedItemJson = MessagingFeed['items'][number]
export type PostedJson = { conversation: string; id: string }

// Mail and calendar (P5-T25, api/mail-calendar-routes.ts): the connected account's mailbox and calendar. Plain JSON
// too: instants are epoch ms.
export type MailCalendarStatusJson = MailCalendarStatus
export type MailboxListJson = MailboxList
export type MailBoxJson = MailboxList['boxes'][number]
export type MailPageJson = MailPage
export type MailThreadRowJson = MailThreadRow
export type MailThreadJson = MailThread
export type MailMessageJson = MailThread['messages'][number]
export type CalendarRangeJson = CalendarRange
export type CalendarEventJson = CalendarEvent

// Notifications (P5-T23, api/notification-routes.ts): the dock's sources, web push devices and a pull request's review
// request on chat.
export type DockJson = Dock
export type DockSourceJson = Dock['sources'][number]
export type DockItemJson = DockSourceJson['items'][number]
// Configurações › Conta e acesso (P5-T68, auth/account.ts).
export type AccountJson = Wire<AccountView>
export type AccountMemberJson = Wire<AccountMember>
export type PushStatusJson = Wire<PushStatus>
export type PushDeviceJson = Wire<PushDevice>
export type PushDeliveryJson = TestResult
// Fluxo (P5-T80, P5-T81): already epoch ms, as cx-env.
export type FluxoOverviewJson = FluxoOverview
export type FluxoDigestJson = FluxoDigest
export type FluxoRunCardJson = FluxoRunCard
export type FluxoRunDetailJson = FluxoRunDetail
export type FluxoJobJson = FluxoJobInsight
export type FluxoFlowStatsJson = FluxoFlowStats
// Fluxo areas (P5-T110, P5-T84).
export type FluxoQueuesJson = { queues: FluxoQueueCard[]; dispatchPaused: string | null }
export type FluxoQueueJson = FluxoQueue
export type FluxoAgentsJson = { agents: FluxoAgentCard[]; globalKill: null }
export type FluxoAgentJson = FluxoAgent
// Fluxo Propostas (P5-T85): convention versions in cx-env's proposal shape.
export type FluxoProposalsJson = { proposals: FluxoProposalCard[] }
export type FluxoProposalJson = FluxoProposal
// Fluxo Alertas (P5-T86).
export type FluxoAlertsJson = FluxoAlerts
export type FluxoDeviceJson = FluxoDevice
export type FluxoActivityJson = { audit: FluxoActivityRow[] }
// Fluxo definição (P5-T82).
export type FluxoFlowDefinitionJson = FluxoFlowDefinition
// The Esteira (P5-T114): plain JSON already (epoch ms), so the server types are the wire types.
export type EsteiraFlowsJson = { flows: EsteiraFlowItem[] }
export type EsteiraFlowJson = EsteiraFlow
export type EsteiraPlanJson = EsteiraPlan
export type EsteiraAppliedJson = EsteiraApplied
export type ReviewRequestJson = ReviewRequestView
export type ReviewRequestResultJson = ReviewRequestResult
// The PRs screen's Slack settings (#prs/ajustes, P5-T111) and its composer's answer (P5-T112).
export type ReviewSettingsJson = { settings: ReviewSettings }
export type SavedReviewSettingsJson = SavedReviewSettings
export type PublishReviewsJson = { results: PublishResult[] }

// The monitors screen (P5-T27, api/patrol-routes.ts): patrols with their totals, one version with its defaults
// resolved, and the routes of `devrounds patrol set|arm|disarm|run`.
export type PatrolMonitorJson = Wire<PatrolMonitorRow>
export type PatrolReviewJson = Wire<PatrolReview>
export type PatrolVersionJson = Wire<PatrolVersionView>
export type PatrolViewJson = Wire<PatrolView>
export type PatrolDocumentJson = PatrolReviewJson['document']

// Artifacts (P4-T07, api/artifact-routes.ts): what runs uploaded through the hub tool artifact_put.
export type ArtifactJson = Wire<ArtifactView>
export type ArtifactListJson = { artifacts: ArtifactJson[] }

// The code viewer (P7-T04, api/code-routes.ts): the project's repositories, a directory, a file, and what a task
// changed. Answered no-store and read from the code host each time; the control plane keeps none of it.
export type CodeRepoJson = CodeRepo
export type CodeTreeJson = CodeTree
export type CodeEntryJson = CodeTree['entries'][number]
export type CodeFileJson = CodeFile
export type TaskChangesJson = Wire<TaskChanges>
export type PullChangesJson = TaskChangesJson['pulls'][number]
export type RepoChangeJson = PullChangesJson['changes'][number]

// The browser drawer (P5-T22, engines/browser/drawer.ts): where the caller can open it, and the socket's messages.
export type DrawerViewJson = DrawerView
// P5-T39: the drawer's DevTools rows and the stream's once-a-second report (engines/browser/devtools.ts, drawer-stream.ts).
export type {
  DevToolsMessage,
  DrawerViewport,
  ElementRow,
  NetRow,
  RedactedHeader,
  StreamMode,
  StreamStats,
  ViewerMessage,
}
// The visual gate (P4-T06, visual/service.ts): targets with their approved baselines and open proposals.
export type BaselineJson = Wire<BaselineView>
export type VisualTargetJson = Wire<TargetView>
export type VisualSummaryJson = { targets: VisualTargetJson[] }

/**
 * One API route the web calls. `path` is the server's route pattern (`:name` params); `project` routes live under
 * `/api/projects/:key` and get the selected project's key. `response` is never set: it only carries the type.
 */
export type Endpoint<T> = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: `/${string}`
  project: boolean
  response?: T
}

const get = <T>(path: `/${string}`, project = true): Endpoint<T> => ({ method: 'GET', path, project })
const post = <T>(path: `/${string}`): Endpoint<T> => ({ method: 'POST', path, project: false })
const put = <T>(path: `/${string}`): Endpoint<T> => ({ method: 'PUT', path, project: true })
const del = <T>(path: `/${string}`): Endpoint<T> => ({ method: 'DELETE', path, project: true })
// A POST under the selected project (post above is for /api/auth).
const act = <T>(path: `/${string}`): Endpoint<T> => ({ method: 'POST', path, project: true })
// A tenant route (/api/secrets, /api/providers, /api/hub), outside the selected project.
const tenant = <T>(method: Endpoint<T>['method'], path: `/${string}`): Endpoint<T> => ({ method, path, project: false })
// Project writes of the planning API (api/routes.ts); each answers the event it recorded.
const write = <T>(method: 'POST' | 'PATCH', path: `/${string}`): Endpoint<T> => ({ method, path, project: true })

export const PROJECT_PREFIX = '/api/projects/:key'

export const endpoints = {
  plan: get<PlanView>('/plan'),
  balance: get<BalanceRow[]>('/balance'),
  indicators: get<IndicatorRow[]>('/indicators'),
  indicatorsNow: get<IndicatorsNow>('/indicators/now'),
  events: get<EventView[]>('/events'),
  conventions: get<ConventionsSummaryJson>('/conventions'),
  conventionsVersion: get<ConventionsVersionJson>('/conventions/:version'),
  conventionsDiff: get<ConventionsDiffJson>('/conventions/:version/diff'),
  // Deciding a proposal is a human's (DR453); a rejection needs a reason (DR104). P5-T33.
  approveConventions: act<ConventionsDecidedJson>('/conventions/:version/approve'),
  rejectConventions: act<ConventionsDecidedJson>('/conventions/:version/reject'),
  applyProposal: act<{ status: 'applied' }>('/fluxo/proposals/:id/apply'),
  dismissProposal: act<{ status: 'dismissed' }>('/fluxo/proposals/:id/dismiss'),
  // The overview and metrics (P5-T33): setting a budget is a human's (DR453).
  agentBudgets: get<AgentBudgetJson[]>('/agent-budgets'),
  setAgentBudget: put<{ budget: AgentBudgetJson | null }>('/agent-budgets'),
  improvementReport: get<ImprovementReportJson>('/reports/improvement'),
  measurements: get<{ measurements: MeasurementJson[] }>('/measurements'),
  deliveryIndicators: get<DeliveryIndicatorsJson>('/indicators/pull-requests'),
  deliveryReport: get<DeliveryReportJson>('/stats/delivery'),
  setGoals: put<GoalJson[]>('/stats/goals'),
  // Work slots (P5-T63): a verb answers the run it queued, and the card follows that run (busy, steps, outcome).
  slots: get<SlotsJson>('/slots'),
  createSlot: act<{ name: string; verb: string; run: string }>('/slots'),
  slotSettings: put<{ autoRefreshMinutes: number }>('/slots/settings'),
  slotVerb: act<{ name: string }>('/slots/:name/:verb'),
  queues: get<QueueJson[]>('/queues'),
  jobs: get<JobListJson>('/jobs'),
  runs: get<RunListJson>('/runs'),
  run: get<RunJson>('/runs/:id'),
  runLogs: get<LogPageJson>('/runs/:id/logs'),
  // Server-Sent Events, read by data/live.ts with an EventSource, never fetched as JSON.
  live: get<never>('/live'),
  // A session's terminal (api/session-routes.ts, P4-T08 relay): a WebSocket opened by data/terminal.ts.
  sessionPty: get<never>('/sessions/:id/pty'),
  pref: get<PrefJson>('/prefs/:name'),
  setPref: put<PrefJson>('/prefs/:name'),
  // `devrounds run start`: the environments panel starts a job type pinned to a worktree's machine and cwd (P5-T20).
  startRun: act<RunJson>('/runs'),
  stopRun: act<RunJson>('/runs/:id/stop'),
  retryRun: act<RunJson>('/runs/:id/retry'),
  // Run and ops actions (P5-T34): any member, as the CLI's `run prioritize`, `queue pause|resume|drain`, `schedule fire`.
  prioritizeRun: act<RunJson>('/runs/:id/prioritize'),
  deprioritizeRun: act<RunJson>('/runs/:id/deprioritize'),
  stepBaselines: get<StepBaselinesJson>('/runs/:id/step-baselines'),
  // Server-Sent Events of a running run's new lines, read with an EventSource by useRunLog.
  runLogLive: get<never>('/runs/:id/logs/live'),
  pauseQueue: act<QueueJson>('/queues/:queue/pause'),
  resumeQueue: act<QueueJson>('/queues/:queue/resume'),
  drainQueue: act<DrainedQueueJson>('/queues/:queue/drain'),
  fireSchedule: act<FiredScheduleJson>('/schedules/:schedule/fire'),
  runFeedback: get<RunFeedbackJson>('/runs/:id/feedback'),
  setRunFeedback: put<RunFeedbackJson>('/runs/:id/feedback'),
  clearRunFeedback: del<RunFeedbackJson>('/runs/:id/feedback'),
  setQueue: put<QueueJson>('/queues/:queue'),
  gates: get<GateListJson>('/gates'),
  gate: get<GateJson>('/gates/:id'),
  gateIndicators: get<GateIndicatorsJson>('/indicators/gates'),
  batches: get<BatchListJson>('/batches'),
  batch: get<BatchJson>('/batches/:id'),
  // `devrounds batch submit`: the Worktrees screen's Excluir sends one worktree-delete job per folder (P5-T91).
  submitBatch: act<BatchJson>('/batches'),
  schedules: get<ScheduleJson[]>('/schedules'),
  environments: get<EnvironmentsJson>('/environments'),
  setSchedule: put<ScheduleJson>('/schedules/:schedule'),
  // The plan board (P5-T14): the same routes and rules as `devrounds task start|done|block|edit`, criterion check, link add.
  transitionTask: write<MutationJson>('POST', '/tasks/:task/transition'),
  editTask: write<MutationJson>('PATCH', '/tasks/:task'),
  checkCriterion: write<MutationJson>('POST', '/criteria/check'),
  addLink: write<MutationJson>('POST', '/links'),
  // The Plano screen (P5-T73): new task, criterion, finding and dependency, the routes of `task add`, `criterion add`,
  // `task open-finding` and `dep add|rm`.
  createTask: write<MutationJson>('POST', '/tasks'),
  addCriterion: write<MutationJson>('POST', '/criteria'),
  openFinding: write<MutationJson>('POST', '/findings'),
  addTaskDependency: write<MutationJson>('POST', '/tasks/:task/dependencies'),
  removeTaskDependency: del<MutationJson>('/tasks/:task/dependencies'),
  // Terminal sessions: the routes of `devrounds session list|show|open|send|close|resume` (P5-T16).
  sessions: get<SessionListJson>('/sessions'),
  sessionJobTypes: get<SessionJobTypesJson>('/sessions/job-types'),
  sessionDetail: get<SessionDetailJson>('/sessions/:id'),
  // The session modal's conversation (P5-T46), paged by `limit` from the newest back.
  sessionTurns: get<SessionTurnsJson>('/sessions/:id/turns'),
  openSession: act<SessionJson>('/sessions'),
  // One-click open (P5-T45): `devrounds session launch|defaults`.
  launchSession: act<SessionJson>('/sessions/launch'),
  sessionDefaults: get<SessionDefaultsJson>('/sessions/defaults'),
  setSessionDefaults: put<SessionDefaultsJson>('/sessions/defaults'),
  clearSessionDefaults: del<SessionDefaultsJson>('/sessions/defaults'),
  instructSession: act<SessionJson>('/sessions/:id/instructions'),
  closeSession: act<SessionDetailJson>('/sessions/:id/close'),
  resumeSession: act<SessionJson>('/sessions/:id/resume'),
  // Sessions depth (P5-T30): the composer's queue, unstick, park, reopen and attached files.
  cancelInstruction: del<SessionJson>('/sessions/:id/instructions/:instruction'),
  mergeInstruction: act<SessionJson>('/sessions/:id/instructions/:instruction/merge'),
  sendInstructionNow: act<SessionDetailJson>('/sessions/:id/instructions/:instruction/send-now'),
  interruptSession: act<SessionDetailJson>('/sessions/:id/interrupt'),
  // The question card (P5-T119, sessions/questions.ts): the answers to the AskUserQuestion dialog the agent waits on.
  answerSession: act<SessionJson>('/sessions/:id/answer'),
  closeSessionDialog: act<SessionDetailJson>('/sessions/:id/close-dialog'),
  parkSession: act<SessionDetailJson>('/sessions/:id/park'),
  reopenSession: act<SessionJson>('/sessions/:id/reopen'),
  openSessionAgain: act<SessionJson>('/sessions/:id/again'),
  addSessionFile: act<SessionFileJson>('/sessions/:id/attachments'),
  machines: get<MachineJson[]>('/api/machines', false),
  // Slots › Trava de RAM (P5-T92): a human member's.
  setRamGate: tenant<{ name: string; bypassed: boolean }>('POST', '/api/machines/:name/ram-gate'),
  // Computador's machine commands (P5-T83, P5-T113): a human member's, answered once the executor confirms.
  restartExecutor: tenant<{ name: string; restarting: true }>('POST', '/api/machines/:name/restart'),
  rescanDisk: tenant<{ name: string; rescanning: true }>('POST', '/api/machines/:name/rescan'),
  reclaimMemory: tenant<{ killed: number[]; skipped: number[]; freedBytes: number }>(
    'POST',
    '/api/machines/:name/reclaim',
  ),
  // Voice input (P5-T24): the recording goes up as audio/wav, its text comes back for the composer.
  speechStatus: tenant<SpeechStatusJson>('GET', '/api/speech'),
  transcribe: tenant<SpeechTextJson>('POST', '/api/speech/transcribe'),
  polishTranscript: tenant<SpeechTextJson>('POST', '/api/speech/polish'),
  // The integrations, vault, hub audit and issues pages (P5-T21): the routes of `devrounds provider|secret|hub`.
  providers: tenant<ProviderListJson>('GET', '/api/providers'),
  setProvider: tenant<{ provider: ProviderJson }>('PUT', '/api/providers/:engine/:provider'),
  secrets: tenant<SecretJson[]>('GET', '/api/secrets'),
  setSecret: tenant<SecretJson>('PUT', '/api/secrets/:name'),
  rotateSecret: tenant<SecretJson>('POST', '/api/secrets/:name/rotate'),
  removeSecret: tenant<{ name: string }>('DELETE', '/api/secrets/:name'),
  grantSecret: tenant<{ name: string; subject: string }>('POST', '/api/secrets/:name/grants'),
  revokeGrant: tenant<{ name: string; subject: string }>('DELETE', '/api/secrets/:name/grants'),
  secretUses: tenant<SecretUseJson[]>('GET', '/api/secrets/:name/uses'),
  hubCalls: tenant<HubCallListJson>('GET', '/api/hub/calls'),
  hubRead: tenant<HubReadJson>('POST', '/api/hub/reads'),
  hubWrite: tenant<HubReadJson>('POST', '/api/hub/writes'),
  pullRequests: get<PullRequestListJson>('/pull-requests'),
  pullRequest: get<{ pullRequest: PullRequestJson }>('/pull-requests/:id'),
  pullRequestConflicts: get<ConflictMapJson>('/pull-request-conflicts'),
  mergePullRequest: act<MergeResultJson>('/pull-requests/:id/merge'),
  startPullRequestRound: act<FlowRunJson>('/pull-requests/:id/round'),
  repos: tenant<{ repos: RepoJson[] }>('GET', '/api/vcs/repos'),
  // Webhook triggers (P5-T41): resuming one is a human member's (DR453), pausing any member's.
  triggers: get<{ triggers: TriggerJson[] }>('/triggers'),
  trigger: get<TriggerDetailJson>('/triggers/:trigger'),
  setTriggerEnabled: act<TriggerJson>('/triggers/:trigger/enabled'),
  // "Disparar agora" (P5-T79): a human's, while the trigger is on and has seen an event (DR338, DR339).
  fireTrigger: act<{ fire: string; subject: string }>('/triggers/:trigger/fire'),
  system: get<SystemJson>('/api/system', false),
  // Conta e acesso (P5-T68): members and tokens are a human's to see and change; a new token's plaintext comes once.
  account: tenant<AccountJson>('GET', '/api/account'),
  createToken: tenant<{ id: string; token: string }>('POST', '/api/account/tokens'),
  revokeToken: tenant<{ id: string }>('DELETE', '/api/account/tokens/:id'),
  projects: get<ProjectListJson>('/api/projects', false),
  // The header picker's "Criar projeto" / "Gerenciar projetos" (P5-T124): human only (DR453).
  createProject: tenant<ProjectSavedJson>('POST', '/api/projects'),
  saveProject: tenant<ProjectSavedJson>('PUT', '/api/projects/:project/launcher'),
  removeProject: tenant<{ eventId: string }>('DELETE', '/api/projects/:project'),
  // The work board (P5-T18).
  flow: get<FlowJson>('/flows/:flow'),
  flowBoard: get<FlowBoardJson>('/flows/:flow/board'),
  flowRuns: get<FlowRunSummaryJson[]>('/flow-runs'),
  flowRun: get<FlowRunJson>('/flow-runs/:id'),
  // Atividade (P5-T55): cx-env's Rastro reads off the flow runs.
  traceRuns: get<{ runs: Wire<TraceRunSummary>[] }>('/trace/runs'),
  traceRun: get<Wire<TraceRun>>('/trace/runs/:id'),
  traceStats: get<{ stats: Wire<TraceStepStat>[] }>('/trace/stats'),
  // Fluxo (P5-T80, P5-T81): cx-env's `/api/flow/*` and `/api/stats/{run,flow}` shapes, flows/fluxo.ts.
  fluxoOverview: get<FluxoOverviewJson>('/fluxo/overview'),
  fluxoDigest: get<{ digest: FluxoDigestJson; sentAt: number | null }>('/fluxo/digest'),
  fluxoRuns: get<{ runs: FluxoRunCardJson[] }>('/fluxo/runs'),
  fluxoRun: get<FluxoRunDetailJson>('/fluxo/runs/:id'),
  fluxoRunStats: get<{ runId: string; jobs: FluxoJobJson[] }>('/fluxo/runs/:id/stats'),
  fluxoFlowStats: get<FluxoFlowStatsJson>('/fluxo/flows/:flow/stats'),
  pauseDispatch: act<{ dispatchPaused: string | null }>('/fluxo/dispatch/pause'),
  resumeDispatch: act<{ dispatchPaused: string | null }>('/fluxo/dispatch/resume'),
  sendDigest: act<PushDeliveryJson>('/fluxo/digest/send'),
  fluxoQueues: get<FluxoQueuesJson>('/fluxo/queues'),
  fluxoQueue: get<FluxoQueueJson>('/fluxo/queues/:queue'),
  cancelParkedItem: act<{ cancelled: true }>('/fluxo/items/:id/cancel'),
  fluxoAgents: get<FluxoAgentsJson>('/fluxo/agents'),
  fluxoAgent: get<FluxoAgentJson>('/fluxo/agents/:agent'),
  killAgent: act<{ held: boolean }>('/fluxo/agents/:agent/kill'),
  liftAgent: act<{ held: boolean }>('/fluxo/agents/:agent/lift'),
  fluxoProposals: get<FluxoProposalsJson>('/fluxo/proposals'),
  fluxoProposal: get<FluxoProposalJson>('/fluxo/proposals/:id'),
  fluxoAlerts: get<FluxoAlertsJson>('/fluxo/alerts'),
  fluxoActivity: get<FluxoActivityJson>('/fluxo/activity'),
  pauseAlerts: act<{ paused: boolean }>('/fluxo/alerts/pause'),
  setDevicePrefs: act<{ device: FluxoDevice }>('/fluxo/alerts/devices/:id/prefs'),
  fluxoFlowDefinition: get<FluxoFlowDefinitionJson>('/fluxo/flows/:flow'),
  esteiraFlows: get<EsteiraFlowsJson>('/fluxo/esteira'),
  esteiraFlow: get<EsteiraFlowJson>('/fluxo/esteira/:flow'),
  // Its writes (P5-T116): a human member's; plan and rollback answer the stored plan, apply the version stored.
  planEsteira: act<{ plan: EsteiraPlanJson }>('/fluxo/esteira/:flow/plan'),
  applyEsteira: act<EsteiraAppliedJson>('/fluxo/esteira/:flow/apply'),
  rollbackEsteira: act<{ plan: EsteiraPlanJson }>('/fluxo/esteira/:flow/rollback'),
  startFlowRun: act<FlowRunJson>('/flows/:flow/runs'),
  cancelFlowRun: act<FlowRunJson>('/flow-runs/:id/cancel'),
  resumeFlowRun: act<FlowRunJson>('/flow-runs/:id/resume'),
  rerunFlowRun: act<FlowRunJson>('/flow-runs/:id/rerun'),
  // An open approval node's answer (F-0066): a human member's (DR453), before its deadline (DR319).
  approveFlowRun: act<FlowRunJson>('/flow-runs/:id/approve'),
  rejectFlowRun: act<FlowRunJson>('/flow-runs/:id/reject'),
  openWorkTask: act<OpenedTaskJson>('/work-tasks'),
  // Triage (P5-T29): answers, promote and removing an attachment are a human member's (DR453). `attachment` is the
  // file itself (an image shown in the modal, anything else downloaded), never fetched as JSON.
  triageBoard: get<TriageBoardJson>('/triage'),
  triageItem: get<TriageItemJson>('/tasks/:task/triage'),
  setItemKind: act<{ task: string; itemKind: string | null }>('/tasks/:task/item-kind'),
  writePlan: act<PlanVersionJson>('/tasks/:task/plans'),
  answerPlan: act<AnsweredJson>('/tasks/:task/plans/:version/answers'),
  promoteTask: act<PromotedJson>('/tasks/:task/promote'),
  addAttachment: act<AttachmentJson>('/tasks/:task/attachments'),
  attachment: get<never>('/tasks/:task/attachments/:id'),
  removeAttachment: del<{ removed: string }>('/tasks/:task/attachments/:id'),
  // The Agentes board (P5-T53): the Auto switch, discard and resolve are a human member's (DR453).
  architectBoard: get<ArchitectBoardJson>('/architect'),
  addBoardItem: act<{ task: string; triageRun: string | null }>('/architect/items'),
  launchTriager: act<{ started: string[] }>('/architect/launch'),
  setAutoRun: act<{ autoRun: boolean }>('/architect/auto-run'),
  closeBoardItem: act<{ task: string; state: string }>('/tasks/:task/board/:verb'),
  // The flow editor (P5-T03): plan is a dry run that writes nothing; apply and rollback are a human member's.
  flows: get<FlowSummaryJson[]>('/flows'),
  flowVersions: get<FlowVersionJson[]>('/flows/:flow/versions'),
  planFlow: act<FlowPlanJson>('/flows/:flow/plan'),
  applyFlow: act<FlowJson>('/flows/:flow/apply'),
  rollbackFlow: act<FlowJson>('/flows/:flow/rollback'),
  flowCatalog: get<FlowCatalogJson>('/flow-catalog'),
  // Messages (P5-T05): reads are any member's, writes a human's; the feed is the notification dock's source (P5-T23).
  messagingStatus: tenant<MessagingStatusJson>('GET', '/api/messaging'),
  conversations: tenant<ConversationListJson>('GET', '/api/messaging/conversations'),
  messagingDirectory: tenant<MessagingDirectoryJson>('GET', '/api/messaging/directory'),
  conversation: tenant<ConversationPageJson>('GET', '/api/messaging/conversations/:id'),
  chatThread: tenant<ThreadPageJson>('GET', '/api/messaging/conversations/:id/threads/:thread'),
  messagingFeed: tenant<MessagingFeedJson>('GET', '/api/messaging/feed'),
  sendChatMessage: tenant<PostedJson>('POST', '/api/messaging/conversations/:id/messages'),
  editChatMessage: tenant<PostedJson>('PUT', '/api/messaging/conversations/:id/messages/:message'),
  deleteChatMessage: tenant<{ ok: true }>('DELETE', '/api/messaging/conversations/:id/messages/:message'),
  chatMessageLink: tenant<{ url: string }>('GET', '/api/messaging/conversations/:id/messages/:message/permalink'),
  uploadChatFile: tenant<{ ok: true }>('POST', '/api/messaging/conversations/:id/files'),
  reactChatMessage: tenant<{ ok: true }>('POST', '/api/messaging/conversations/:id/messages/:message/reactions'),
  forwardChatMessage: tenant<PostedJson>('POST', '/api/messaging/conversations/:id/messages/:message/forward'),
  markConversationRead: tenant<{ ok: true }>('POST', '/api/messaging/conversations/:id/read'),
  // Mail and calendar (P5-T25): reads are any member's; the consent and every change to the mailbox a human's.
  mailCalendarStatus: tenant<MailCalendarStatusJson>('GET', '/api/mail-calendar'),
  startMailConsent: tenant<{ url: string }>('POST', '/api/mail-calendar/consent'),
  disconnectMail: tenant<{ ok: true }>('DELETE', '/api/mail-calendar/consent'),
  mailboxes: tenant<MailboxListJson>('GET', '/api/mail-calendar/mail/boxes'),
  mailThreads: tenant<MailPageJson>('GET', '/api/mail-calendar/mail/threads'),
  mailThread: tenant<MailThreadJson>('GET', '/api/mail-calendar/mail/threads/:id'),
  changeMailThread: tenant<{ id: string; change: string }>('POST', '/api/mail-calendar/mail/threads/:id/changes'),
  replyMailThread: tenant<{ id: string; message: string }>('POST', '/api/mail-calendar/mail/threads/:id/replies'),
  forwardMailThread: tenant<{ id: string; message: string }>('POST', '/api/mail-calendar/mail/threads/:id/forwards'),
  calendarEvents: tenant<CalendarRangeJson>('GET', '/api/mail-calendar/calendar/events'),
  // Notifications (P5-T23): the dock is any member's, its reads and the review request a human's; push devices are the
  // calling member's own.
  notifications: get<DockJson>('/notifications'),
  markNotificationRead: act<{ ok: true }>('/notifications/:source/read'),
  markNotificationsRead: act<{ ok: true }>('/notifications/:source/read-all'),
  reviewRequest: get<ReviewRequestJson>('/pull-requests/:id/review-request'),
  requestReview: act<ReviewRequestResultJson>('/pull-requests/:id/review-request'),
  reviewSettings: get<ReviewSettingsJson>('/review-settings'),
  saveReviewSettings: put<SavedReviewSettingsJson>('/review-settings'),
  publishReviews: act<PublishReviewsJson>('/review-posts'),
  pushStatus: tenant<PushStatusJson>('GET', '/api/push'),
  subscribePush: tenant<PushDeviceJson>('PUT', '/api/push/subscriptions'),
  unsubscribePush: tenant<{ id: string }>('DELETE', '/api/push/subscriptions/:id'),
  testPush: tenant<PushDeliveryJson>('POST', '/api/push/test'),
  // Artifacts (P4-T07): the gallery's list, and the bytes an <img>, <video> or download link loads with the session
  // cookie (an unlisted one redirects to its public address).
  // Patrols (P5-T27): storing a version is any member's; arming one a human's, with the version and sha shown.
  patrolMonitor: get<PatrolMonitorJson[]>('/patrol-monitor'),
  patrolReview: get<PatrolReviewJson>('/patrol-reviews/:patrol'),
  putPatrol: act<PatrolVersionJson>('/patrols'),
  armPatrol: act<PatrolViewJson>('/patrols/:patrol/arm'),
  disarmPatrol: act<PatrolViewJson>('/patrols/:patrol/disarm'),
  runPatrol: act<{ flowRun: string }>('/patrols/:patrol/runs'),
  artifacts: get<ArtifactListJson>('/artifacts'),
  artifact: get<never>('/artifacts/:id'),
  // The code viewer (P7-T04): any member's reads, never cached (the routes answer no-store).
  codeRepos: get<{ repos: CodeRepoJson[] }>('/code/repos'),
  codeTree: get<CodeTreeJson>('/code/tree'),
  codeFile: get<CodeFileJson>('/code/file'),
  taskChanges: get<TaskChangesJson>('/tasks/:task/changes'),
  // The browser drawer (P5-T22): machines and granted logins, and the drawer itself, a WebSocket (data/drawer.ts).
  browser: get<DrawerViewJson>('/browser'),
  browserDrawer: get<never>('/browser/drawer'),
  // Visual baselines (P4-T06): `devrounds visual show|approve|reject`; deciding is a human's (DR453).
  visual: get<VisualSummaryJson>('/visual'),
  approveBaseline: act<BaselineJson>('/visual/baselines/:id/approve'),
  rejectBaseline: act<BaselineJson>('/visual/baselines/:id/reject'),
  // Better Auth's routes (auth/session.ts), mounted under /api/auth/*.
  session: get<SignedIn | null>('/api/auth/get-session', false),
  signIn: post<unknown>('/api/auth/sign-in/email'),
  signOut: post<unknown>('/api/auth/sign-out'),
} satisfies Record<string, Endpoint<unknown>>
