import { type QueryKey, useMutation, useQueries, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { formatBytes, shortId, when } from '../lib/format.ts'
import { MERGE_METHOD_PREF, type MergeFacts, type MergeMethodName, mergeReadiness, methodOf } from '../lib/merge.ts'
import {
  type AgentBudgetJson,
  type ArtifactJson,
  type BaselineJson,
  type BatchInputJson,
  type BatchJson,
  type ChatMessageJson,
  type CodeFileJson,
  type CodeRepoJson,
  type CodeTreeJson,
  type ConventionsDecidedJson,
  type ConversationPageJson,
  type DrainedQueueJson,
  type Endpoint,
  endpoints,
  type FiredScheduleJson,
  type FlowRunJson,
  type GoalJson,
  type HubReadJson,
  type LiveLogJson,
  type LogPageJson,
  type MailPageJson,
  type MergeMethodJson,
  type MergeResultJson,
  type PatrolDocumentJson,
  type PatrolVersionJson,
  type PatrolViewJson,
  type PostedJson,
  type PrefJson,
  type ProjectInputJson,
  type ProjectSavedJson,
  type ProviderJson,
  type PublishReviewsJson,
  type PushDeliveryJson,
  type PushDeviceJson,
  type QueueJson,
  type ReviewRequestResultJson,
  type RunFeedbackJson,
  type RunJson,
  type RunListJson,
  type SavedReviewSettingsJson,
  type ScheduleJson,
  type ScheduleSettings,
  type SecretJson,
  type SessionDefaultsInputJson,
  type SessionDefaultsJson,
  type SessionDetailJson,
  type SessionFileJson,
  type SessionInstructionJson,
  type SessionJson,
  type SessionLaunchTargetJson,
  type SignedIn,
  type SpeechTextJson,
  type TaskChangesJson,
  type TriggerJson,
} from './contract.ts'
import { type ApiError, request, requestText, urlOf, write } from './http.ts'
import { onRunLog, useLiveConnected } from './live.ts'
import { appendLive, settleLive } from './live-log.ts'
import { getProject } from './prefs.ts'
import { queryClient, queryKeyOf } from './query.tsx'

// Features read and write the API only through the hooks below; they never import the query library (checked by
// boundaries.test.ts), so the cache can change without touching a page.

export type Remote<T> = { data: T | null; error: ApiError | null }

/**
 * Keyset paging of a list route (api/view-routes.ts): `older` follows the answer's nextCursor, `newer` goes back one
 * page. The cursors belong to `filters`: other filters start over at the newest page, in the same render.
 */
export function usePages(filters: string) {
  const [state, setState] = useState<{ filters: string; stack: string[] }>({ filters, stack: [] })
  const stack = state.filters === filters ? state.stack : []
  return {
    cursor: stack.at(-1),
    page: stack.length + 1,
    older: (next: string) => setState({ filters, stack: [...stack, next] }),
    newer: () => setState({ filters, stack: stack.slice(0, -1) }),
  }
}

type Endpoints = typeof endpoints
type ResponseOf<E> = E extends Endpoint<infer T> ? T : never

// While the live stream is down (live.ts), queries poll this often, so a lost stream leaves the view at most this
// stale; while it is up they refetch only when it says so.
const DISCONNECTED_POLL_MS = 30_000

// One GET endpoint through the cache, refreshed by the live stream.
function useEndpoint<N extends keyof Endpoints>(
  name: N,
  params: Record<string, string | number> = {},
  query?: URLSearchParams,
  pollMs?: number,
): Remote<ResponseOf<Endpoints[N]>> {
  const url = urlOf(endpoints[name], params, query)
  const live = useLiveConnected()
  const result = useQuery({
    queryKey: queryKeyOf(name, params, query?.toString()),
    queryFn: () => request<ResponseOf<Endpoints[N]>>(url),
    refetchInterval: pollMs ?? (live ? false : DISCONNECTED_POLL_MS),
  })
  return { data: result.data ?? null, error: result.error as ApiError | null }
}

/**
 * A read the live stream refreshes (topics.ts), polled only while the stream is down; `refresh` reads it now (a
 * screen's "Ler de novo"). Nothing is read while `enabled` is false.
 */
function useLiveRead<N extends keyof Endpoints>(
  name: N,
  params: Record<string, string> = {},
  enabled = true,
  query?: URLSearchParams,
): Remote<ResponseOf<Endpoints[N]>> & { refresh: () => void } {
  const live = useLiveConnected()
  const result = useQuery({
    queryKey: queryKeyOf(name, params, query?.toString()),
    queryFn: () => request<ResponseOf<Endpoints[N]>>(urlOf(endpoints[name], params, query)),
    enabled,
    refetchInterval: live ? false : DISCONNECTED_POLL_MS,
  })
  return { data: result.data ?? null, error: result.error as ApiError | null, refresh: () => void result.refetch() }
}

export const usePlan = () => useEndpoint('plan')
export const useBalance = (period: string) => useEndpoint('balance', {}, new URLSearchParams({ period }))
export const useIndicators = (period: string) => useEndpoint('indicators', {}, new URLSearchParams({ period }))
export const useIndicatorsNow = () => useEndpoint('indicatorsNow')
export const useEvents = (query: URLSearchParams) => useEndpoint('events', {}, query)
export const useConventions = () => useEndpoint('conventions')
export const useConventionsVersion = (version: string | number) => useEndpoint('conventionsVersion', { version })
export const useConventionsDiff = (version: string | number) => useEndpoint('conventionsDiff', { version })
export const useQueues = () => useEndpoint('queues')
export const useJobs = (query: URLSearchParams) => useEndpoint('jobs', {}, query)
export const useRuns = (query: URLSearchParams) => useEndpoint('runs', {}, query)
export const useRun = (id: string) => useEndpoint('run', { id })
export const useMachines = () => useEndpoint('machines')
export const useGates = (query: URLSearchParams) => useEndpoint('gates', {}, query)
export const useGate = (id: string) => useEndpoint('gate', { id })
export const useGateIndicators = (period: string) => useEndpoint('gateIndicators', {}, new URLSearchParams({ period }))
export const useBatches = (query: URLSearchParams) => useEndpoint('batches', {}, query)
export const useBatch = (id: string) => useEndpoint('batch', { id })
export const useSchedules = () => useEndpoint('schedules')
// Each machine report rewrites its machine's row, which notifies `machine` (topics.ts): Computador, its rescan's
// "relendo…" and the header rings follow the reports live.
export const useSystem = () => useEndpoint('system')
// The live stream carries only the selected project's events (its `run` topic refreshes this list), so the other
// projects' counts in the switcher are polled.
const PROJECTS_POLL_MS = 30_000
export const useProjects = () => usePolled('projects', PROJECTS_POLL_MS)

/** The header picker's project writes (P5-T124, cx-env V2 `/api/project`): create, edit or make default, remove. */
export function useProjectActions() {
  const refresh = [queryKeyOf('projects').slice(0, 2)]
  const save = useWrite<{ key: string | null; body: ProjectInputJson }, ProjectSavedJson, never>({
    send: ({ key, body }) =>
      key === null
        ? write(urlOf(endpoints.createProject), { method: 'POST', action: 'project.create', body })
        : write(urlOf(endpoints.saveProject, { project: key }), { method: 'PUT', action: 'project.save', body }),
    refresh,
  })
  const remove = useWrite<{ key: string }, { eventId: string }, never>({
    send: ({ key }) =>
      write(urlOf(endpoints.removeProject, { project: key }), { method: 'DELETE', action: 'project.remove' }),
    refresh,
  })
  return { save: save.write, remove: remove.write, pending: save.pending || remove.pending }
}
export const useEnvironments = () => useEndpoint('environments')
export const usePullRequests = (query: URLSearchParams) => useEndpoint('pullRequests', {}, query)
export const usePullRequest = (id: string) => useEndpoint('pullRequest', { id })
/** The V1 PRs screen's "Ler de novo" (P5-T56): every pull request list and detail read again. */
export const refreshPullRequests = (): Promise<unknown> =>
  Promise.all(
    (['pullRequests', 'pullRequest'] as const).map((name) =>
      queryClient.invalidateQueries({ queryKey: queryKeyOf(name).slice(0, 2) }),
    ),
  )
/** Posts the review request of pull request `id` to the member's chosen conversation (one click on the V1 PRs screen). */
export const requestReviewOf = (id: string) =>
  write<ReviewRequestResultJson>(urlOf(endpoints.requestReview, { id }), {
    method: 'POST',
    action: 'pulls.request-review',
    body: {},
  })
/** Saves the project's PR Slack settings (#prs/ajustes): names in, the stored settings and the names not found out. */
export const saveReviewSettingsOf = (body: {
  channels: Record<string, string>
  mentions: string[]
  channelMentions: Record<string, string[]>
}) =>
  write<SavedReviewSettingsJson>(urlOf(endpoints.saveReviewSettings, {}), {
    method: 'PUT',
    action: 'pulls.review-settings',
    body,
  })
/** The PRs composer's publish (P5-T112): one message per item; per item posted or the error. */
export const publishReviewsOf = (body: {
  items: { pullRequest: string; to: string; text?: string; mentions?: { name: string; id: string }[] }[]
  again?: boolean
}) => write<PublishReviewsJson>(urlOf(endpoints.publishReviews, {}), { method: 'POST', action: 'pulls.publish', body })
/** Merges pull request `id` at `sha` with the member's last method (the V1 PRs screen's "Mergear"). */
export const mergePullRequestOf = (id: string, body: { method: MergeMethodJson; sha: string }) =>
  write<MergeResultJson>(urlOf(endpoints.mergePullRequest, { id }), { method: 'POST', action: 'pulls.merge', body })
/** Starts a round of the triggers' flow on pull request `id` for its task ("Solicitar correção"). */
export const startPullRequestRoundOf = (id: string) =>
  write<FlowRunJson>(urlOf(endpoints.startPullRequestRound, { id }), {
    method: 'POST',
    action: 'pulls.round',
    body: {},
  })
export const useRepos = () => useEndpoint('repos')
// Webhook triggers (P5-T41). A trigger or a fire notifies `trigger` (0072_live_operational.ts) and a fire's flow run
// changing state `flow` (topics.ts).
export const useTriggers = () => useLiveRead('triggers')
// The detail's numbers are over the period the screen shows (7, 14 or 30 days).
export const useTrigger = (trigger: string, days = 14) =>
  useLiveRead('trigger', { trigger }, true, new URLSearchParams({ days: String(days) }))
// The work board (P5-T18, P5-T28): a flow's latest version (or `version`), each task's newest run of it or its pull
// request flow (one server query, its first page: the board's cap), one task's runs, one run with its node runs.
const FLOW_BOARD_LIMIT = 500
// A task rarely has more runs than this; the modal's run picker shows the newest ones.
const TASK_RUNS_LIMIT = 50
export const useFlow = (flow: string, version?: number) =>
  useEndpoint('flow', { flow }, version === undefined ? undefined : new URLSearchParams({ version: String(version) }))
export const useFlowBoard = (flow: string) =>
  useEndpoint('flowBoard', { flow }, new URLSearchParams({ limit: String(FLOW_BOARD_LIMIT) }))
export const useTaskFlowRuns = (task: string) =>
  useEndpoint('flowRuns', {}, new URLSearchParams({ task, limit: String(TASK_RUNS_LIMIT) }))
export const useFlowRun = (id: string) => useEndpoint('flowRun', { id })
// Atividade (P5-T55): the runs list (cx-env reads 200), one run and the last 7 days' step stats.
const TRACE_LIST = new URLSearchParams({ limit: '200' })
export const useTraceRuns = () => useEndpoint('traceRuns', {}, TRACE_LIST)
/**
 * The list as last read, without reading it: a run opened from the list shows its task chip, one opened cold does
 * not, as in cx-env (its run screen looks the row up in `traceList` and never loads it).
 */
export function useTraceRunsRead() {
  const query = TRACE_LIST.toString()
  return useQuery({
    queryKey: queryKeyOf('traceRuns', {}, query),
    queryFn: () => request<ResponseOf<Endpoints['traceRuns']>>(urlOf(endpoints.traceRuns, {}, TRACE_LIST)),
    enabled: false,
  }).data
}
export const useTraceTagRuns = (tag: string) =>
  useEndpoint('traceRuns', {}, new URLSearchParams({ tag: tag || '-', limit: '20' }))
export const useTraceRun = (id: string) => useEndpoint('traceRun', { id })
export const useTraceStats = () => useEndpoint('traceStats', {}, new URLSearchParams({ days: '7' }))
export const useRefreshTrace = () => () =>
  Promise.all(
    (['traceRuns', 'traceRun', 'traceStats'] as const).map((n) =>
      queryClient.invalidateQueries({ queryKey: projectKeyOf(n) }),
    ),
  )
// Fluxo (P5-T80, P5-T81): cx-env reads its flow screens every 15 s (FLOW_REFRESH_MS); here the live stream refreshes
// them (topics.ts), except the reads with no server event, which keep cx-env's 15 s. The writes are one click each.
const FLUXO_POLL_MS = 15_000
const FLUXO_READS = [
  'fluxoOverview',
  'fluxoDigest',
  'fluxoRuns',
  'fluxoRun',
  'fluxoRunStats',
  'fluxoFlowStats',
  'fluxoQueues',
  'fluxoQueue',
  'fluxoAgents',
  'fluxoAgent',
  'fluxoProposals',
  'fluxoProposal',
  'conventions',
  'conventionsVersion',
  'fluxoAlerts',
  'fluxoActivity',
  'pushStatus',
  'fluxoFlowDefinition',
  'esteiraFlows',
  'esteiraFlow',
] as const
// The Fluxo areas (P5-T110 Filas, P5-T84 Agentes).
export const useFluxoQueues = () => useLiveRead('fluxoQueues')
export const useFluxoQueue = (queue: string) => useLiveRead('fluxoQueue', { queue }, queue !== '')
export const useFluxoAgents = () => useLiveRead('fluxoAgents')
export const useFluxoAgent = (agent: string) => useLiveRead('fluxoAgent', { agent }, agent !== '')
// Propostas (P5-T85): `status` is open or all, as cx-env's segment.
export const useFluxoProposals = (status: string) =>
  useLiveRead('fluxoProposals', {}, true, new URLSearchParams({ status }))
export const useFluxoProposal = (id: string) => useLiveRead('fluxoProposal', { id }, id !== '')
// Alertas (P5-T86). The devices and the pause are the calling member's push subscriptions and pref, which no table
// trigger reports (and a device's last delivery moves with every push sent), so they keep cx-env's 15 s; the member's
// own writes refresh it at once. The agent activity is plan events, live.
export const useFluxoAlerts = () => usePolled('fluxoAlerts', FLUXO_POLL_MS)
export const useFluxoActivity = () => useLiveRead('fluxoActivity')
// Definição (P5-T82): one flow over `days` (cx-env's 7/14/30 window).
export const useFluxoFlowDefinition = (flow: string, days: number) =>
  useLiveRead('fluxoFlowDefinition', { flow }, flow !== '', new URLSearchParams({ days: String(days) }))
// Esteira (P5-T114): the flows, and one with a run lit on it when `run` is set. Every table they read notifies
// (flows, runs and node runs as `flow`, triggers as `trigger`, job types as `job`, the lit run's job runs as `run`).
export const useEsteiraFlows = () => useLiveRead('esteiraFlows')
export const useEsteiraFlow = (flow: string, run: string | null) =>
  useLiveRead('esteiraFlow', { flow }, flow !== '', new URLSearchParams(run ? { run } : {}))
/** The endpoints a Fluxo button may call (cx-env `flowAct` paths). */
export type FluxoActPath =
  | 'pauseDispatch'
  | 'resumeDispatch'
  | 'sendDigest'
  | 'cancelFlowRun'
  | 'rerunFlowRun'
  | 'pauseQueue'
  | 'resumeQueue'
  | 'drainQueue'
  | 'retryRun'
  | 'stopRun'
  | 'cancelParkedItem'
  | 'killAgent'
  | 'liftAgent'
  | 'approveConventions'
  | 'rejectConventions'
  | 'applyProposal'
  | 'dismissProposal'
  | 'pauseAlerts'
  | 'setDevicePrefs'
  | 'testPush'
export const useFluxoOverview = () => useLiveRead('fluxoOverview')
export const useFluxoDigest = () => useLiveRead('fluxoDigest')
export const useFluxoRuns = (status: string) =>
  useLiveRead('fluxoRuns', {}, true, new URLSearchParams(status ? { status } : {}))
export const useFluxoRun = (id: string) => useLiveRead('fluxoRun', { id }, id !== '')
export const useFluxoRunStats = (id: string) => useLiveRead('fluxoRunStats', { id }, id !== '')
export const useFluxoFlowStats = (flow: string, days = 14) =>
  useLiveRead('fluxoFlowStats', { flow }, flow !== '', new URLSearchParams({ days: String(days) }))
/** "Ler de novo" and the end of every Fluxo write: every Fluxo read again. */
export const refreshFluxo = (): Promise<unknown> =>
  Promise.all(FLUXO_READS.map((n) => queryClient.invalidateQueries({ queryKey: projectKeyOf(n) })))
/** A Fluxo write (cx-env `flowAct`): `path` names the endpoint, `params` fill it; every Fluxo read refreshes after. */
export async function fluxoAct(
  path: FluxoActPath,
  params: Record<string, string> = {},
  body: unknown = {},
): Promise<unknown> {
  const out = await write<unknown>(urlOf(endpoints[path], params), { method: 'POST', action: `fluxo.${path}`, body })
  await refreshFluxo()
  return out
}
// The flow editor (P5-T03): the project's flows, a flow's versions and runs (its observe mode's run picker, newest
// first), and the node catalog its palette and inspector render.
const FLOW_RUNS_LIMIT = 50
export const useFlows = () => useEndpoint('flows')
export const useFlowVersions = (flow: string) => useEndpoint('flowVersions', { flow })
export const useFlowRunsOf = (flow: string) =>
  useEndpoint('flowRuns', {}, new URLSearchParams({ flow, limit: String(FLOW_RUNS_LIMIT) }))
export const useFlowCatalog = () => useEndpoint('flowCatalog')
// Triage (P5-T29): each triaged task's kind, plan state and triage run for the board's cards; one task's whole thread.
export const useTriageBoard = () => useEndpoint('triageBoard')
export const useTriageItem = (task: string) => useEndpoint('triageItem', { task })
// The Agentes screen (P5-T53): the same triage as cx-env's Architect board.
export const useArchitectBoard = () => useEndpoint('architectBoard')

// Ops actions (P5-T13, P5-T34). Each runs the route the CLI runs (`run stop|prioritize`, `queue set|pause|resume|drain`,
// `schedule set|fire`; retry has no CLI verb yet) and refetches what it changed once it settles; the live stream would
// too, this only makes it immediate.
const projectKeyOf = (name: keyof Endpoints) => queryKeyOf(name).slice(0, 2)

const RUN_VERBS = {
  stop: endpoints.stopRun,
  retry: endpoints.retryRun,
  prioritize: endpoints.prioritizeRun,
  deprioritize: endpoints.deprioritizeRun,
}

/** Stop a live run, retry an ended one (a new attempt of the same job) or put a queued one first in its queue. */
export function useRunAction() {
  const action = useWrite<{ id: string; verb: keyof typeof RUN_VERBS }, RunJson, never>({
    send: ({ id, verb }) =>
      write<RunJson>(urlOf(RUN_VERBS[verb], { id }), {
        method: 'POST',
        action: `run.${verb}`,
      }),
    refresh: [projectKeyOf('run'), projectKeyOf('runs'), projectKeyOf('jobs')],
  })
  return { run: action.write, pending: action.pending, error: action.error }
}

export const useStepBaselines = (id: string) => useEndpoint('stepBaselines', { id })

const QUEUE_VERBS = { pause: endpoints.pauseQueue, resume: endpoints.resumeQueue, drain: endpoints.drainQueue }

/** Pause, resume or drain a queue; a drain answers the runs it stopped. */
export function useQueueAction() {
  const action = useWrite<{ key: string; verb: keyof typeof QUEUE_VERBS }, QueueJson | DrainedQueueJson, never>({
    send: ({ key, verb }) =>
      write<QueueJson | DrainedQueueJson>(urlOf(QUEUE_VERBS[verb], { queue: key }), {
        method: 'POST',
        action: `queue.${verb}`,
      }),
    refresh: [projectKeyOf('queues'), projectKeyOf('runs'), projectKeyOf('jobs')],
  })
  return { run: action.write, pending: action.pending, error: action.error }
}

/** Fire a schedule once now, as the member; its clock stays. */
export function useFireSchedule() {
  const action = useWrite<string, FiredScheduleJson, never>({
    send: (key) =>
      write<FiredScheduleJson>(urlOf(endpoints.fireSchedule, { schedule: key }), {
        method: 'POST',
        action: 'schedule.fire',
      }),
    refresh: [projectKeyOf('schedules'), projectKeyOf('runs'), projectKeyOf('jobs')],
  })
  return { fire: action.write, pending: action.pending, error: action.error }
}

/** Change a queue's priority and caps, as `devrounds queue set` does; omitted fields keep their value. */
export function useQueueSettings() {
  const action = useWrite<
    { key: string; settings: { priority?: number; concurrency?: number | null; machineConcurrency?: number | null } },
    QueueJson,
    never
  >({
    send: ({ key, settings }) =>
      write<QueueJson>(urlOf(endpoints.setQueue, { queue: key }), {
        method: 'PUT',
        action: 'queue.set',
        body: settings,
      }),
    refresh: [projectKeyOf('queues')],
  })
  return { save: action.write, pending: action.pending, error: action.error }
}

/**
 * Pause or resume a webhook trigger (POST /triggers/:trigger/enabled). Pausing keeps the member its flow runs act as;
 * resuming makes them act as the signed-in member (TriggerToggle confirms it first). The list shows the new state at once
 * and reverts on failure.
 */
export function useTriggerToggle() {
  const key = queryKeyOf('triggers')
  const action = useWrite<TriggerJson, TriggerJson, { triggers: TriggerJson[] }>({
    send: (t) =>
      write<TriggerJson>(urlOf(endpoints.setTriggerEnabled, { trigger: t.key }), {
        method: 'POST',
        action: t.enabled ? 'trigger.resume' : 'trigger.pause',
        body: { enabled: t.enabled },
      }),
    optimistic: {
      key,
      apply: (current, next) => ({
        triggers: (current?.triggers ?? []).map((t) => (t.key === next.key ? next : t)),
      }),
    },
    refresh: [key, projectKeyOf('trigger')],
  })
  return {
    toggle: (t: TriggerJson) => action.write({ ...t, enabled: !t.enabled }),
    pending: action.pending,
    error: action.error,
  }
}

/** "Disparar agora" (P5-T79): the trigger once more for its newest event; the scheduler starts it on its next tick. */
export function useTriggerFire() {
  const action = useWrite<string, { fire: string; subject: string }, never>({
    send: (trigger) =>
      write<{ fire: string; subject: string }>(urlOf(endpoints.fireTrigger, { trigger }), {
        method: 'POST',
        action: 'trigger.fire',
      }),
    refresh: [queryKeyOf('triggers'), projectKeyOf('trigger')],
  })
  return { fire: action.write, pending: action.pending }
}

/**
 * Pause or resume a schedule. PUT /schedules/:schedule replaces the whole definition (`schedule set`), so the listed
 * definition goes back with only `enabled` changed; the list shows the new state at once and reverts on failure.
 */
export function useScheduleToggle() {
  const key = queryKeyOf('schedules')
  const action = useWrite<ScheduleJson, ScheduleJson, ScheduleJson[]>({
    send: (s) =>
      write<ScheduleJson>(urlOf(endpoints.setSchedule, { schedule: s.key }), {
        method: 'PUT',
        action: s.enabled ? 'schedule.resume' : 'schedule.pause',
        body: {
          // A flow schedule goes back with its flow target, a job schedule with its job target.
          ...(s.flow === null
            ? { jobType: s.jobType ?? undefined, cwd: s.cwd ?? undefined, queue: s.queue ?? undefined }
            : {
                flow: s.flow,
                // The version it is pinned to: resuming must not confirm a newer flow on the side.
                flowVersion: s.flowVersion ?? undefined,
                task: s.task ?? undefined,
                input: s.input ?? undefined,
              }),
          ...(s.machine === null ? {} : { machine: s.machine }),
          ...(s.every === null ? {} : { everyS: s.every }),
          ...(s.dailyAt === null ? {} : { dailyAt: s.dailyAt }),
          enabled: s.enabled,
        } satisfies ScheduleSettings,
      }),
    optimistic: {
      key,
      apply: (current, next) => (current ?? []).map((s) => (s.key === next.key ? next : s)),
    },
    refresh: [key],
  })
  return {
    toggle: (s: ScheduleJson) => action.write({ ...s, enabled: !s.enabled }),
    pending: action.pending,
    error: action.error,
  }
}

/**
 * Start a run of `jobType` in a worktree, pinned to its machine (`devrounds run start <jobType> --cwd <cwd> --machine
 * <machine>`). The environments panel's actions are these runs: a lane or worktree action is a tenant job type.
 */
export function useStartRun() {
  const action = useWrite<{ jobType: string; cwd: string; machine: string; args?: string[] }, RunJson, never>({
    send: (body) => write<RunJson>(urlOf(endpoints.startRun), { method: 'POST', action: 'run.start', body }),
    refresh: [projectKeyOf('environments'), projectKeyOf('runs'), projectKeyOf('jobs')],
  })
  return { start: action.write, pending: action.pending, error: action.error }
}

/** Submit a batch (`devrounds batch submit`): the Worktrees screen's cleanup, one job per folder. */
export function useSubmitBatch() {
  const action = useWrite<BatchInputJson, BatchJson, never>({
    send: (body) => write<BatchJson>(urlOf(endpoints.submitBatch), { method: 'POST', action: 'batch.submit', body }),
    refresh: [projectKeyOf('batches'), projectKeyOf('runs'), projectKeyOf('jobs'), projectKeyOf('queues')],
  })
  return { submit: action.write, pending: action.pending, error: action.error }
}

const WORKTREE_RUNS = new URLSearchParams({ jobType: 'worktree-delete', limit: '200' })

/**
 * The batches of one worktree cleanup (POST /batches takes 200 jobs, so a bigger group is several) and the
 * worktree-delete runs, whose failure summary says why a check kept a folder. Nothing is read without `ids`. Each
 * folder's job and run ending notify `job` and `run`, which refresh both (topics.ts), so the bar moves live.
 */
export function useCleanupBatches(ids: string[]): { batches: (BatchJson | null)[]; runs: RunListJson | null } {
  const live = useLiveConnected()
  const refetchInterval = live ? false : DISCONNECTED_POLL_MS
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: queryKeyOf('batch', { id }),
      queryFn: () => request<BatchJson>(urlOf(endpoints.batch, { id })),
      refetchInterval,
    })),
  })
  const runs = useQuery({
    queryKey: queryKeyOf('runs', {}, WORKTREE_RUNS.toString()),
    queryFn: () => request<RunListJson>(urlOf(endpoints.runs, {}, WORKTREE_RUNS)),
    enabled: ids.length > 0,
    refetchInterval,
  })
  return { batches: results.map((r) => r.data ?? null), runs: runs.data ?? null }
}

/** Turn a machine's Trava de RAM off (`bypass`) or back on (Slots, P5-T92); the system view shows the new state. */
export function useRamGate() {
  const action = useWrite<{ machine: string; bypass: boolean }, { name: string; bypassed: boolean }, never>({
    send: ({ machine, bypass }) =>
      write(urlOf(endpoints.setRamGate, { name: machine }), { method: 'POST', action: 'ram-gate', body: { bypass } }),
    refresh: [projectKeyOf('system'), projectKeyOf('machines')],
  })
  return { set: action.write, pending: action.pending, error: action.error }
}

/** Computador's Reiniciar, Otimizar memória and Worktrees' Ler de novo, sent to the machine's executor. */
export function useMachineCommands() {
  const refresh = [projectKeyOf('system')]
  const restart = useWrite<string, { name: string; restarting: true }, never>({
    send: (machine) =>
      write(urlOf(endpoints.restartExecutor, { name: machine }), { method: 'POST', action: 'machine.restart' }),
    refresh,
  })
  const rescan = useWrite<string, { name: string; rescanning: true }, never>({
    send: (machine) =>
      write(urlOf(endpoints.rescanDisk, { name: machine }), { method: 'POST', action: 'machine.rescan' }),
    refresh,
  })
  const reclaim = useWrite<
    { machine: string; pids: number[] },
    { killed: number[]; skipped: number[]; freedBytes: number },
    never
  >({
    send: ({ machine, pids }) =>
      write(urlOf(endpoints.reclaimMemory, { name: machine }), {
        method: 'POST',
        action: 'machine.reclaim',
        body: { pids },
      }),
    refresh,
  })
  return { restart: restart.write, rescan: rescan.write, reclaim: reclaim.write }
}

// Patrols (P5-T27): the monitors screen. A version is read through the review route, which fills the document's
// defaults; arming sends back the version and sha that read showed (DR329 when another version came in between).
export const usePatrolMonitor = () => useEndpoint('patrolMonitor')
export const usePatrolReview = (patrol: string, version?: number) =>
  useEndpoint(
    'patrolReview',
    { patrol },
    version === undefined ? undefined : new URLSearchParams({ version: String(version) }),
  )

const patrolKeys = () => [projectKeyOf('patrolMonitor'), projectKeyOf('patrolReview'), projectKeyOf('schedules')]

/** Where the patrol compiler runs: the checkout it reads the schema in, and optionally its queue and machine. */
export type CompilerSettings = { cwd: string; queue: string; machine: string }

/**
 * Starts the patrol compiler on a sentence (`devrounds run start patrol-compiler --input request=...`). The agent
 * stores a version and reports `compiled {patrol, version}`; it never arms one.
 */
export function usePatrolCompile() {
  const action = useWrite<{ request: string; settings: CompilerSettings }, RunJson, never>({
    send: ({ request, settings }) =>
      write<RunJson>(urlOf(endpoints.startRun), {
        method: 'POST',
        action: 'patrol.compile',
        body: {
          jobType: 'patrol-compiler',
          cwd: settings.cwd,
          ...(settings.queue ? { queue: settings.queue } : {}),
          ...(settings.machine ? { machine: settings.machine } : {}),
          input: { request },
        },
      }),
    refresh: [projectKeyOf('runs'), projectKeyOf('jobs')],
  })
  return { compile: action.write, pending: action.pending, error: action.error }
}

// Everything the person saw: the version, its sha, and the sweep and act flow versions the sheet showed, which the arm
// pins (P4-T22 round 2; DR329 or DR330 when any of them is no longer the latest).
type ArmFlows = { flowVersion: number; actFlowVersion?: number }
type ArmVars = { patrol: string; version: number; sha: string } & ArmFlows

const armPatrol = ({ patrol, ...body }: ArmVars) =>
  write<PatrolViewJson>(urlOf(endpoints.armPatrol, { patrol }), { method: 'POST', action: 'patrol.arm', body })

/** Arm (a person, the version, sha and flow versions on screen), disarm, run a sweep now. */
export function usePatrolActions() {
  const arm = useWrite<ArmVars, PatrolViewJson, never>({ send: armPatrol, refresh: patrolKeys() })
  const disarm = useWrite<string, PatrolViewJson, never>({
    send: (patrol) =>
      write<PatrolViewJson>(urlOf(endpoints.disarmPatrol, { patrol }), { method: 'POST', action: 'patrol.disarm' }),
    refresh: patrolKeys(),
  })
  const runNow = useWrite<string, { flowRun: string }, never>({
    send: (patrol) =>
      write<{ flowRun: string }>(urlOf(endpoints.runPatrol, { patrol }), { method: 'POST', action: 'patrol.run' }),
    refresh: [...patrolKeys(), projectKeyOf('flowRuns')],
  })
  return {
    arm: arm.write,
    disarm: disarm.write,
    runNow: runNow.write,
    pending: arm.pending || disarm.pending || runNow.pending,
    error: arm.error ?? disarm.error ?? runNow.error,
  }
}

/**
 * Changes the level of the version on screen in one click: the document as shown with only `level` changed is stored
 * as a new version, then armed with the version and sha the store answered and the flow versions on screen when
 * `rearm` is given (the version on screen was the armed one, pinned to those flows), so a running patrol never runs a
 * document or a flow nobody read. Otherwise the new version waits for its arm.
 */
export function usePatrolLevel() {
  const action = useWrite<
    { document: PatrolDocumentJson; level: PatrolDocumentJson['level']; rearm: ArmFlows | null },
    PatrolVersionJson,
    never
  >({
    send: async ({ document, level, rearm }) => {
      const stored = await write<PatrolVersionJson>(urlOf(endpoints.putPatrol), {
        method: 'POST',
        action: 'patrol.level',
        body: { document: { ...document, level }, request: `Set the level to ${level} (monitors screen).` },
      })
      if (rearm) await armPatrol({ patrol: stored.key, version: stored.version, sha: stored.sha, ...rearm })
      return stored
    },
    refresh: patrolKeys(),
  })
  return { setLevel: action.write, pending: action.pending, error: action.error }
}

// Terminal sessions (P5-T16): the routes of `devrounds session list|show|open|send|close|resume`. Their rows notify as
// `run` (topics.ts), so the list and the open session follow the agent's hooks live.
export const useSessions = () => useEndpoint('sessions')
export const useSession = (id: string) => useEndpoint('sessionDetail', { id })
/** The newest `limit` turns of session `id`'s conversation (P5-T46): "mensagens anteriores" raises the limit. */
export const useSessionTurns = (id: string, limit: number) =>
  useEndpoint('sessionTurns', { id }, new URLSearchParams({ limit: String(limit) }))
export const useSessionJobTypes = () => useEndpoint('sessionJobTypes')

const sessionKeys = () => [projectKeyOf('sessions'), projectKeyOf('sessionDetail'), projectKeyOf('sessionTurns')]

/**
 * "Novo terminal" in one click (`devrounds session launch`): the project's defaults open, no form (P5-T45). A Linear
 * `target` is the Projetos screen's ▶ (P5-T66): the control plane builds its first prompt.
 */
export function useLaunchSession() {
  const action = useWrite<SessionLaunchTargetJson | undefined, SessionJson, never>({
    send: (target) =>
      write<SessionJson>(urlOf(endpoints.launchSession), {
        method: 'POST',
        action: 'session.launch',
        ...(target ? { body: target } : {}),
      }),
    refresh: sessionKeys(),
  })
  return { launch: action.write, pending: action.pending, error: action.error }
}

export const useSessionDefaults = () => useEndpoint('sessionDefaults')

/** The project's advanced setting of what a launch opens (`devrounds session defaults`); null forgets it. */
export function useSetSessionDefaults() {
  const action = useWrite<SessionDefaultsInputJson | null, SessionDefaultsJson, never>({
    send: (body) =>
      body === null
        ? write<SessionDefaultsJson>(urlOf(endpoints.clearSessionDefaults), {
            method: 'DELETE',
            action: 'session.defaults',
          })
        : write<SessionDefaultsJson>(urlOf(endpoints.setSessionDefaults), {
            method: 'PUT',
            action: 'session.defaults',
            body,
          }),
    refresh: [projectKeyOf('sessionDefaults')],
  })
  return { save: action.write, pending: action.pending, error: action.error }
}

/**
 * What the open dialog sends (`devrounds session open <jobType> --cwd <path> [--machine] [--task]`). `afterOpen`: an
 * instruction queued right after it opens (the model picker's `/model <id>`: a session cannot open on another model
 * than its job type's, so the switch runs once the first turn ends).
 */
export type OpenSessionInput = {
  jobType: string
  cwd: string
  input?: Record<string, string>
  machine?: string
  task?: string
  afterOpen?: string
}

export function useOpenSession() {
  const action = useWrite<OpenSessionInput, SessionJson, never>({
    send: async ({ afterOpen, ...body }) => {
      const opened = await write<SessionJson>(urlOf(endpoints.openSession), {
        method: 'POST',
        action: 'session.open',
        body: { ...body, mode: 'hidden' },
      })
      if (afterOpen) {
        await write(urlOf(endpoints.instructSession, { id: opened.id }), {
          method: 'POST',
          action: 'session.send',
          body: { kind: 'prompt', body: afterOpen },
        })
      }
      return opened
    },
    refresh: sessionKeys(),
  })
  return { open: action.write, pending: action.pending, error: action.error }
}

/**
 * Send a prompt or an answer to session `id` (`devrounds session send`). The bubble shows at once as waiting in the
 * open session (cx-env optimistic bubbles, src/ui/optimistic.ts) and goes away again when the server refuses it; the
 * refetch after it settles puts the server's row in its place.
 */
export function useInstructSession(id: string) {
  const key = queryKeyOf('sessionDetail', { id })
  const action = useWrite<{ kind: 'prompt' | 'answer'; body: string }, SessionJson, SessionDetailJson | undefined>({
    send: (body) =>
      write<SessionJson>(urlOf(endpoints.instructSession, { id }), { method: 'POST', action: 'session.send', body }),
    optimistic: { key, apply: (current, sent) => withPendingInstruction(current, sent) },
    refresh: sessionKeys(),
  })
  return { send: action.write, pending: action.pending, error: action.error }
}

/** The question card's "Enviar resposta" (P5-T119): one answer per question of the dialog the agent waits on. */
export function useAnswerQuestion(id: string) {
  const action = useWrite<{ questionId: string; answers: Record<string, string> }, SessionJson, never>({
    send: (body) =>
      write<SessionJson>(urlOf(endpoints.answerSession, { id }), { method: 'POST', action: 'session.answer', body }),
    refresh: sessionKeys(),
  })
  return { send: action.write, pending: action.pending }
}

/** The session modal's "Encaminhar" (P5-T46): a bubble's text as a prompt in another session. */
export function useForwardMessage() {
  const action = useWrite<{ to: string; body: string }, SessionJson, never>({
    send: ({ to, body }) =>
      write<SessionJson>(urlOf(endpoints.instructSession, { id: to }), {
        method: 'POST',
        action: 'session.send',
        body: { kind: 'prompt', body },
      }),
    refresh: sessionKeys(),
  })
  return { send: action.write }
}

/** The optimistic row of a just-sent instruction: newest first, as GET /sessions/:id lists them. */
function withPendingInstruction(
  current: SessionDetailJson | undefined,
  sent: { kind: 'prompt' | 'answer'; body: string },
  now = new Date(),
): SessionDetailJson | undefined {
  if (!current) return undefined
  const row: SessionInstructionJson = {
    id: `pending-${now.getTime()}`,
    kind: sent.kind,
    body: sent.body,
    created_by: '',
    by_run_id: null,
    created_at: now.toISOString(),
    delivered_at: null,
    delivered_via: null,
  }
  return { ...current, pending: current.pending + 1, instructions: [row, ...current.instructions] }
}

const SESSION_VERBS = {
  close: endpoints.closeSession,
  resume: endpoints.resumeSession,
  // P5-T30: Esc in its terminal, park now (keeps the conversation), reopen an ended one.
  interrupt: endpoints.interruptSession,
  // P5-T126: Esc for the dialog open in its terminal (/mcp), pressed again if it only went back a level.
  closeDialog: endpoints.closeSessionDialog,
  park: endpoints.parkSession,
  reopen: endpoints.reopenSession,
  // A fresh session with the same inputs (a routine section, "Open again").
  again: endpoints.openSessionAgain,
}
export type SessionVerb = keyof typeof SESSION_VERBS

/** Close, resume, interrupt, park or reopen a session (`devrounds session close|resume` and the P5-T30 routes). */
export function useSessionAction() {
  // Every verb answers the session it acted on; "again" answers the new one.
  const action = useWrite<{ id: string; verb: SessionVerb }, { id: string }, never>({
    send: ({ id, verb }) =>
      write<{ id: string }>(urlOf(SESSION_VERBS[verb], { id }), { method: 'POST', action: `session.${verb}` }),
    refresh: [...sessionKeys(), projectKeyOf('runs')],
  })
  return { run: action.write, pending: action.pending, error: action.error }
}

const INSTRUCTION_VERBS = {
  cancel: { endpoint: endpoints.cancelInstruction, method: 'DELETE' },
  merge: { endpoint: endpoints.mergeInstruction, method: 'POST' },
  now: { endpoint: endpoints.sendInstructionNow, method: 'POST' },
} as const
export type InstructionVerb = keyof typeof INSTRUCTION_VERBS

/**
 * The composer's queue on a waiting instruction (cx-env X / Juntar / Enviar agora): cancel it, merge it into the one
 * queued before it, or type it into the agent now. The instruction leaves or changes in the thread at once and comes
 * back when the server refuses (it was delivered meanwhile: DR333).
 */
export function useInstructionAction(id: string) {
  const key = queryKeyOf('sessionDetail', { id })
  const action = useWrite<{ instruction: string; verb: InstructionVerb }, unknown, SessionDetailJson | undefined>({
    send: ({ instruction, verb }) =>
      write(urlOf(INSTRUCTION_VERBS[verb].endpoint, { id, instruction }), {
        method: INSTRUCTION_VERBS[verb].method,
        action: `session.queue.${verb}`,
      }),
    optimistic: { key, apply: (current, sent) => withInstructionAction(current, sent.instruction, sent.verb) },
    refresh: sessionKeys(),
  })
  return { run: action.write, pending: action.pending, error: action.error }
}

// What the server will do to the waiting rows (sessions/service.ts), shown before it answers.
function withInstructionAction(
  current: SessionDetailJson | undefined,
  instruction: string,
  verb: InstructionVerb,
): SessionDetailJson | undefined {
  if (!current) return undefined
  const rows = current.instructions
  const at = rows.findIndex((i) => i.id === instruction)
  if (at < 0) return current
  if (verb === 'now') {
    const sent = { ...rows[at], delivered_at: new Date().toISOString(), delivered_via: 'typed' as const }
    return { ...current, pending: current.pending - 1, instructions: rows.with(at, sent) }
  }
  const without = rows.filter((i) => i.id !== instruction)
  if (verb === 'cancel') return { ...current, pending: current.pending - 1, instructions: without }
  // Newest first: the one queued before it is the next waiting row down the list.
  const earlier = rows.findIndex((i, n) => n > at && i.delivered_at === null)
  if (earlier < 0) return current
  const joined = { ...rows[earlier], body: `${rows[earlier].body}\n\n${rows[at].body}` }
  return {
    ...current,
    pending: current.pending - 1,
    instructions: without.map((i) => (i.id === joined.id ? joined : i)),
  }
}

/**
 * Stores a file for session `id` (cx-env uploads: paste, picker, drop) and answers what the instruction should say so
 * the agent fetches it on its machine (`devrounds session file`, sessions/attachments.ts).
 */
export async function uploadSessionFile(id: string, file: File): Promise<SessionFileJson> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  // In slices: String.fromCharCode over a whole multi-megabyte array overflows the call stack.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return write<SessionFileJson>(urlOf(endpoints.addSessionFile, { id }), {
    method: 'POST',
    action: 'session.attach',
    body: {
      name: file.name || 'pasted.png',
      mediaType: /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(file.type)
        ? file.type
        : 'application/octet-stream',
      content: btoa(binary),
    },
  })
}

export const useRunFeedback = (id: string) => useEndpoint('runFeedback', { id })

/**
 * Rate an ended run good or bad with an optional note, or take the rating back (`rating: null`). One verdict per member
 * and run: a new one replaces the member's previous verdict. The indicators count the runs rated bad.
 */
export function useRateRun() {
  const action = useWrite<{ id: string; rating: 'good' | 'bad' | null; note?: string }, RunFeedbackJson, never>({
    send: ({ id, rating, note }) =>
      rating === null
        ? write<RunFeedbackJson>(urlOf(endpoints.clearRunFeedback, { id }), {
            method: 'DELETE',
            action: 'run.feedback.clear',
          })
        : write<RunFeedbackJson>(urlOf(endpoints.setRunFeedback, { id }), {
            method: 'PUT',
            action: 'run.feedback.set',
            body: { rating, note: note?.trim() ? note.trim() : null },
          }),
    refresh: [projectKeyOf('runFeedback'), projectKeyOf('indicators')],
  })
  return { rate: action.write, pending: action.pending, error: action.error }
}

// The integrations, vault, hub audit and issues pages (P5-T21). Tenant routes; the selected project only picks which
// secret a provider would resolve (a project's own over the tenant-wide one).
export const useProviders = () => useEndpoint('providers', {}, new URLSearchParams({ project: getProject() }))
export const useSecrets = () => useEndpoint('secrets')
export const useHubCalls = (query: URLSearchParams) => useEndpoint('hubCalls', {}, query)

// Artifacts (P4-T07): a run's, a task's, or the project's, newest first.
export const useArtifacts = (query: URLSearchParams) => useEndpoint('artifacts', {}, query)
/**
 * An artifact as ui's ArtifactGallery shows it (same shape, kept here so the run page, the board's task dialog and the
 * artifacts page agree). Bytes load from an unlisted one's public address, otherwise from the member route.
 */
export const galleryItem = (a: ArtifactJson) => ({
  id: a.id,
  name: a.name,
  kind: a.kind,
  contentType: a.contentType,
  src: a.url ?? urlOf(endpoints.artifact, { id: a.id }),
  caption: [
    `run ${shortId(a.run)}`,
    a.jobType,
    formatBytes(a.bytes),
    when(a.createdAt),
    a.expiresAt === null ? 'kept' : `expires ${when(a.expiresAt)}`,
  ].join(' · '),
  ...(a.visibility === 'unlisted' ? { flag: 'unlisted' } : {}),
})

// The code viewer (P7-T04). Each read goes to the code host through the control plane, so none polls or follows the
// live stream: a file is read when it opens, kept a minute for going back and forth, and "Ler de novo" reads it again.
function useHostRead<T>(queryKey: QueryKey, url: string | null, read: (url: string) => Promise<T> = request<T>) {
  const result = useQuery({
    queryKey,
    queryFn: () => read(url as string),
    enabled: url !== null,
    refetchInterval: false,
    staleTime: 60_000,
  })
  return {
    data: result.data ?? null,
    error: result.error as ApiError | null,
    loading: result.isFetching,
    refresh: () => void result.refetch(),
  }
}
const codeQuery = (repo: string | null, ref: string | null, path: string | null) => {
  const query = new URLSearchParams()
  if (repo) query.set('repo', repo)
  if (ref) query.set('ref', ref)
  if (path) query.set('path', path)
  return query
}
export const useCodeRepos = () => {
  const url = urlOf(endpoints.codeRepos)
  return useHostRead<{ repos: CodeRepoJson[] }>(queryKeyOf('codeRepos'), url)
}
/** One directory; `enabled` false while the screen does not know the repository yet. */
export const useCodeTree = (repo: string | null, ref: string | null, path: string, enabled = true) => {
  const query = codeQuery(repo, ref, path)
  return useHostRead<CodeTreeJson>(
    queryKeyOf('codeTree', {}, query.toString()),
    enabled ? urlOf(endpoints.codeTree, {}, query) : null,
  )
}
export const useCodeFile = (repo: string | null, ref: string | null, path: string | null) => {
  const query = codeQuery(repo, ref, path)
  return useHostRead<CodeFileJson>(
    queryKeyOf('codeFile', {}, query.toString()),
    path ? urlOf(endpoints.codeFile, {}, query) : null,
  )
}
/** What a task changed: its runs' patches and its pull requests' files (read on open, not kept fresh). */
export const useTaskChanges = (task: string) =>
  useHostRead<TaskChangesJson>(queryKeyOf('taskChanges', { task }), urlOf(endpoints.taskChanges, { task }))
/** A patch artifact's text, read only when `open`. */
export const usePatchText = (artifact: ArtifactJson, open: boolean) =>
  useHostRead<string>(
    queryKeyOf('artifact', { id: artifact.id }),
    open ? (artifact.url ?? urlOf(endpoints.artifact, { id: artifact.id })) : null,
    requestText,
  )

// The browser drawer (P5-T22): which machines have a hub serving it and which logins the caller may apply there.
export const useBrowserView = () => useEndpoint('browser')

// Visual baselines (P4-T06): the targets with their approved baselines and the proposals waiting for a person.
export const useVisual = () => useEndpoint('visual')
/** Where a private artifact's bytes load from by id (the session cookie goes along), as an <img> src. */
export const artifactSrc = (id: string) => urlOf(endpoints.artifact, { id })

/** Approve a proposed baseline, or reject it with a reason (`devrounds visual approve|reject`); a human's only. */
export function useBaselineDecision() {
  const action = useWrite<{ id: string; decision: 'approve' | 'reject'; reason?: string }, BaselineJson, never>({
    send: ({ id, decision, reason }) =>
      write<BaselineJson>(
        urlOf(decision === 'approve' ? endpoints.approveBaseline : endpoints.rejectBaseline, { id }),
        {
          method: 'POST',
          action: `visual.${decision}`,
          body: reason?.trim() ? { reason: reason.trim() } : {},
        },
      ),
    refresh: [projectKeyOf('visual'), projectKeyOf('artifacts')],
  })
  return { decide: action.write, pending: action.pending, error: action.error }
}

/**
 * Approve or reject a conventions proposal (`devrounds conventions approve|reject`, P5-T33). Deciding is a human's
 * (DR453); a rejection needs a reason (DR104); approving a proposal not based on the active version answers DR310.
 */
export function useConventionsDecision() {
  const action = useWrite<
    { version: number; decision: 'approve' | 'reject'; reason?: string },
    ConventionsDecidedJson,
    never
  >({
    send: ({ version, decision, reason }) =>
      write<ConventionsDecidedJson>(
        urlOf(decision === 'approve' ? endpoints.approveConventions : endpoints.rejectConventions, { version }),
        {
          method: 'POST',
          action: `conventions.${decision}`,
          body: reason?.trim() ? { reason: reason.trim() } : {},
        },
      ),
    refresh: [projectKeyOf('conventions'), projectKeyOf('conventionsVersion'), projectKeyOf('conventionsDiff')],
  })
  return { decide: action.write, pending: action.pending, error: action.error }
}

// The overview (P5-T33): agent budgets, the improvement report of one local day (default yesterday), and measured
// changes. Budgets are not a watched table, so a change made elsewhere shows at the next `run` notification.
export const useAgentBudgets = () => useEndpoint('agentBudgets')
// Parked flow runs: each waits for a person to resume it (the overview's attention list).
export const useParkedFlowRuns = () =>
  useEndpoint('flowRuns', {}, new URLSearchParams({ state: 'parked', limit: String(FLOW_RUNS_LIMIT) }))
export const useImprovementReport = () => useEndpoint('improvementReport')
const MEASUREMENTS_LIMIT = 10
export const useMeasurements = () =>
  useEndpoint('measurements', {}, new URLSearchParams({ limit: String(MEASUREMENTS_LIMIT) }))
export const useDeliveryIndicators = (period: string) =>
  useEndpoint('deliveryIndicators', {}, new URLSearchParams({ period }))
/** The Métricas screen's report (P5-T64): `days` ending today, or a custom `since`/`until` range in ms. */
export const useDeliveryReport = (period: { days: number } | { since: number; until: number }) =>
  useEndpoint(
    'deliveryReport',
    {},
    new URLSearchParams(
      'days' in period ? { days: String(period.days) } : { since: String(period.since), until: String(period.until) },
    ),
  )

/** "Editar metas" (`PUT /stats/goals`): `{ key: target }` saves the project's own, `{ key: null }` the default. */
export function useSaveGoals() {
  const action = useWrite<Record<string, number | null>, GoalJson[], never>({
    send: (goals) =>
      write<GoalJson[]>(urlOf(endpoints.setGoals), { method: 'PUT', action: 'stats.goals', body: { goals } }),
    refresh: [projectKeyOf('deliveryReport')],
  })
  return { save: action.write, pending: action.pending, error: action.error }
}
/** Métricas' "Ler de novo": reads every period's report again. */
export const useRefreshDelivery = () => () =>
  queryClient.invalidateQueries({ queryKey: projectKeyOf('deliveryReport') })
// The task panel's sessions: those opened on the task (`session open --task`).
export const useTaskSessions = (task: string) => useEndpoint('sessions', {}, new URLSearchParams({ task }))

/** What `devrounds budget set` sends: one subject, every cap; all caps null removes the budget. */
export type BudgetInput = {
  jobType?: string
  member?: string
  usdPerDay: number | null
  tokensPerDay: number | null
  usdPerRun: number | null
  // Absent keeps the hold as it was (budgets.ts).
  held?: boolean
}

/** Replace, hold, release or remove the agent budget of one job type or member (`devrounds budget set`); a human's only (DR453). */
export function useSetAgentBudget() {
  const action = useWrite<BudgetInput, { budget: AgentBudgetJson | null }, never>({
    send: (body) =>
      write<{ budget: AgentBudgetJson | null }>(urlOf(endpoints.setAgentBudget), {
        method: 'PUT',
        action: 'budget.set',
        body,
      }),
    refresh: [projectKeyOf('agentBudgets')],
  })
  return { set: action.write, pending: action.pending, error: action.error }
}

/** Where a secret lives: a project's (its key) or the tenant-wide one (null), in one environment. */
export type SecretScope = { project: string | null; environment: string }
const scopeFields = (scope: SecretScope) => ({
  ...(scope.project === null ? {} : { project: scope.project }),
  environment: scope.environment,
})

export const useSecretUses = (name: string, scope: SecretScope) =>
  useEndpoint('secretUses', { name }, new URLSearchParams({ ...scopeFields(scope), limit: '50' }))

const vaultKeys = () => [projectKeyOf('secrets'), projectKeyOf('secretUses'), projectKeyOf('providers')]

/** Enable or disable a provider, or replace its settings (`devrounds provider set`); human members only (DR453). */
export function useProviderSettings() {
  const action = useWrite<
    { engine: string; provider: string; enabled?: boolean; config?: Record<string, unknown> },
    { provider: ProviderJson },
    never
  >({
    send: ({ engine, provider, ...body }) =>
      write(urlOf(endpoints.setProvider, { engine, provider }), { method: 'PUT', action: 'provider.set', body }),
    refresh: [projectKeyOf('providers')],
  })
  return { save: action.write, pending: action.pending, error: action.error }
}

/**
 * Store a secret's value: a new secret, or the next version of a live one (`rotate`, DR201 when there is none). Not
 * through useWrite: a mutation keeps its variables in the query cache after it settles, and the value must live
 * nowhere but the form that typed it and this one request. The answer is the secret's metadata, never the value.
 * No Idempotency-Key: the route takes none for a value (api/secret-routes.ts).
 */
export function useSecretValue() {
  const [pending, setPending] = useState(false)
  const send = async (input: { name: string; scope: SecretScope; value: string; rotate: boolean }) => {
    setPending(true)
    try {
      const endpoint = input.rotate ? endpoints.rotateSecret : endpoints.setSecret
      return await request<SecretJson>(urlOf(endpoint, { name: input.name }), {
        method: input.rotate ? 'POST' : 'PUT',
        body: { ...scopeFields(input.scope), value: input.value },
        headers: { 'x-devrounds-action': input.rotate ? 'secret.rotate' : 'secret.set' },
      })
    } finally {
      setPending(false)
      await Promise.all(vaultKeys().map((queryKey) => queryClient.invalidateQueries({ queryKey })))
    }
  }
  return { send, pending }
}

/** A grant's subject as the vault routes take it: exactly one of a provider, a job type of a project, or a member. */
export type GrantSubject = { provider: string } | { jobType: { project: string; key: string } } | { member: string }

/** Grant or revoke a secret to a subject, or remove the secret (`devrounds secret grant|revoke|rm`). */
export function useVaultAction() {
  const action = useWrite<
    | { verb: 'grant' | 'revoke'; name: string; scope: SecretScope; subject: GrantSubject }
    | { verb: 'remove'; name: string; scope: SecretScope },
    unknown,
    never
  >({
    send: (input) => {
      if (input.verb === 'remove') {
        return write(
          urlOf(endpoints.removeSecret, { name: input.name }, new URLSearchParams(scopeFields(input.scope))),
          {
            method: 'DELETE',
            action: 'secret.remove',
          },
        )
      }
      const endpoint = input.verb === 'grant' ? endpoints.grantSecret : endpoints.revokeGrant
      return write(urlOf(endpoint, { name: input.name }), {
        method: input.verb === 'grant' ? 'POST' : 'DELETE',
        action: `secret.${input.verb}`,
        body: { ...scopeFields(input.scope), ...input.subject },
      })
    },
    refresh: vaultKeys(),
  })
  return { run: action.write, pending: action.pending, error: action.error }
}

/**
 * One read tool call of a provider by the signed-in member (POST /api/hub/reads), for the issues page. Each call
 * reaches the provider's service and leaves a hub_calls row, so it is never polled and the live stream never refetches
 * it: its key sits outside the project's (live.ts invalidates `[project, ...]`), it stays fresh for a minute, and
 * `refresh` asks again on demand. `args` null holds the call (nothing to read yet).
 */
export function useHubRead<T>(tool: string, args: Record<string, unknown> | null) {
  const project = getProject()
  const result = useQuery({
    queryKey: ['hubRead', project, tool, args],
    queryFn: async () =>
      (
        await request<HubReadJson>(urlOf(endpoints.hubRead), {
          method: 'POST',
          body: { tool, args: args ?? {}, project },
          headers: { 'x-devrounds-action': 'hub.read' },
        })
      ).result as T,
    enabled: args !== null && tool !== '',
    refetchInterval: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
    retry: false,
  })
  return {
    data: result.data ?? null,
    error: result.error as ApiError | null,
    loading: result.isFetching,
    refresh: () => void result.refetch(),
  }
}

/** "Atualizar" on the Projetos screen (P5-T54): every provider read on screen asks again, one audited call each. */
export const refreshHubReads = (): Promise<void> => queryClient.invalidateQueries({ queryKey: ['hubRead'] })

/**
 * A human member's write to an issue tracker (POST /api/hub/writes, P5-T35): `tool` is the tracker's write tool
 * (`<provider>_save_issue`, `<provider>_save_comment`). The tracker has no live stream here, so a done write refreshes
 * the issue reads on screen (a new audited call each), and nothing else does.
 */
export function useHubWrite() {
  const action = useWrite<{ tool: string; args: Record<string, unknown> }, unknown, never>({
    send: async ({ tool, args }) =>
      (
        await write<HubReadJson>(urlOf(endpoints.hubWrite), {
          method: 'POST',
          action: 'hub.write',
          body: { tool, args, project: getProject() },
        })
      ).result,
    refresh: [['hubRead']],
  })
  return { write: action.write, pending: action.pending, error: action.error }
}

// The Projetos screen's Linear writes (P5-T66) answer with the changed values, as cx-env's do: the screen puts them
// into the reads it shows (patchHubReads) instead of reading everything again, since each read is an audited call.

const hubReadKey = (tool: string, args?: Record<string, unknown>) =>
  args === undefined ? ['hubRead', getProject(), tool] : ['hubRead', getProject(), tool, args]

/** One issue tracker write (POST /api/hub/writes) that refreshes nothing on its own. */
export const hubWrite = async <T>(tool: string, args: Record<string, unknown>): Promise<T> =>
  (
    await write<HubReadJson>(urlOf(endpoints.hubWrite), {
      method: 'POST',
      action: 'hub.write',
      body: { tool, args, project: getProject() },
    })
  ).result as T

/** Changes every cached answer of read tool `tool` (any args) with `fn`; nothing is asked again. */
export function patchHubReads<T>(tool: string, fn: (value: T) => T): void {
  queryClient.setQueriesData<T>({ queryKey: hubReadKey(tool) }, (old) => (old == null ? old : fn(old)))
}

/** The cached answers of read tool `tool` (any args), without asking. */
export const peekHubReads = <T>(tool: string): T[] =>
  queryClient.getQueriesData<T>({ queryKey: hubReadKey(tool) }).flatMap(([, value]) => (value == null ? [] : [value]))

/** The answer of one read, from the cache while fresh (the minute useHubRead keeps it), else one audited call. */
export const fetchHubRead = <T>(tool: string, args: Record<string, unknown>): Promise<T> =>
  queryClient.fetchQuery({
    queryKey: hubReadKey(tool, args),
    queryFn: async () =>
      (
        await request<HubReadJson>(urlOf(endpoints.hubRead), {
          method: 'POST',
          body: { tool, args, project: getProject() },
          headers: { 'x-devrounds-action': 'hub.read' },
        })
      ).result as T,
    staleTime: 60_000,
    retry: false,
  })

/** Marks the reads of `tools` stale: the next screen that shows one asks again (a new task changes counts and lists). */
export const forgetHubReads = (tools: string[]): Promise<unknown> =>
  Promise.all(tools.map((tool) => queryClient.invalidateQueries({ queryKey: hubReadKey(tool), refetchType: 'none' })))

/**
 * Voice input for the composer (P5-T24): whether each step has a provider ready (refreshed by the vault topic, so a
 * secret granted elsewhere shows at once), and the two calls. The calls are outside the cache: each is billed by a
 * provider and its answer belongs to one recording, so nothing retries or keeps them.
 *
 * `transcriber` is the voice picker's choice (P5-T47, one of status.transcribers), a member pref so it follows them to
 * every device; null leaves the pick to the control plane (the first ready one).
 */
export function useSpeech() {
  const status = useEndpoint('speechStatus')
  const choice = useMemberPref<string | null>(VOICE_TRANSCRIBER_PREF, null)
  const transcribe = (wav: Blob) =>
    request<SpeechTextJson>(
      urlOf(
        endpoints.transcribe,
        {},
        choice.value === null ? undefined : new URLSearchParams({ provider: choice.value }),
      ),
      {
        method: 'POST',
        body: wav,
        headers: { 'content-type': 'audio/wav', 'x-devrounds-action': 'speech.transcribe' },
      },
    )
  const polish = (text: string) =>
    request<SpeechTextJson>(urlOf(endpoints.polishTranscript), {
      method: 'POST',
      body: { text },
      headers: { 'x-devrounds-action': 'speech.polish' },
    })
  return { status: status.data, transcribe, polish, transcriber: choice.value, setTranscriber: choice.set }
}

const VOICE_TRANSCRIBER_PREF = 'voice.transcriber'

// Messages (P5-T05). The service has no live stream of its own here, so these poll: the open conversation and thread
// often, the sidebar and the feed less (cx-env: 5 s and 30 s; the conversation is slower here since every poll reads
// the vault). Not while the tab is hidden, and every MESSAGING_LIMITED_POLL_MS after a rate limit (DR323), so the
// service's limit is never hit again by the view itself.
const CONVERSATION_POLL_MS = 10_000
const SIDEBAR_POLL_MS = 30_000
const MESSAGING_LIMITED_POLL_MS = 60_000

function usePolled<N extends keyof Endpoints>(
  name: N,
  everyMs: number,
  params: Record<string, string> = {},
  enabled = true,
  query?: URLSearchParams,
): Remote<ResponseOf<Endpoints[N]>> & { refresh: () => void } {
  const result = useQuery({
    queryKey: queryKeyOf(name, params, query?.toString()),
    queryFn: () => request<ResponseOf<Endpoints[N]>>(urlOf(endpoints[name], params, query)),
    enabled,
    refetchInterval: (query) =>
      (query.state.error as ApiError | null)?.code === 'DR323' ? MESSAGING_LIMITED_POLL_MS : everyMs,
    refetchIntervalInBackground: false,
  })
  return { data: result.data ?? null, error: result.error as ApiError | null, refresh: () => void result.refetch() }
}

/** Whether messages are ready for the tenant, and what they lack (refreshed by the vault topic). */
export const useMessagingStatus = () => useEndpoint('messagingStatus')
export const useReviewSettings = () => useEndpoint('reviewSettings')
// People and channels for the PRs composer: the same cached lists as the sidebar, read while the composer is open.
export const useMessagingDirectory = (enabled: boolean) => usePolled('messagingDirectory', SIDEBAR_POLL_MS, {}, enabled)
export const useConversations = (enabled: boolean) => usePolled('conversations', SIDEBAR_POLL_MS, {}, enabled)
export const useMessagingFeed = (enabled: boolean) => usePolled('messagingFeed', SIDEBAR_POLL_MS, {}, enabled)
export const useChatThread = (id: string, thread: string) =>
  usePolled('chatThread', CONVERSATION_POLL_MS, { id, thread }, id !== '' && thread !== '')

/**
 * A conversation: its latest page through the cache (polled), and older pages the reader asked for with `older()`,
 * kept here, outside the cache, until another conversation opens. `messages` are oldest first.
 */
export function useConversation(id: string) {
  const latest = usePolled('conversation', CONVERSATION_POLL_MS, { id }, id !== '')
  const [older, setOlder] = useState<{ id: string; messages: ChatMessageJson[]; more: boolean | null }>({
    id,
    messages: [],
    more: null,
  })
  const [loading, setLoading] = useState(false)
  const kept = older.id === id ? older : { id, messages: [], more: null }
  const newest = latest.data?.messages ?? []
  // A message that moved from the older pages into the latest one (few new ones arrived) is shown once.
  const shownNewer = new Set(newest.map((m) => m.id))
  const messages = [...kept.messages.filter((m) => !shownNewer.has(m.id)), ...newest]
  const more = kept.more ?? latest.data?.more ?? false
  const loadOlder = async () => {
    const first = messages[0]
    if (!first || loading) return
    setLoading(true)
    try {
      const page = await request<ConversationPageJson>(
        urlOf(endpoints.conversation, { id }, new URLSearchParams({ before: first.id })),
      )
      setOlder({ id, messages: [...page.messages, ...kept.messages], more: page.more })
    } finally {
      setLoading(false)
    }
  }
  return { ...latest, messages, more, loadOlder, loadingOlder: loading }
}

/**
 * The writes of the Messages screen. Each refreshes what it changed once it settles: the conversation and the thread
 * it was in, and the sidebar and feed after a read state moved.
 */
export function useMessagingActions() {
  const at = (name: keyof Endpoints) => queryKeyOf(name).slice(0, 2)
  const touched = [at('conversation'), at('chatThread')]
  const send = useWrite<{ id: string; text: string; thread?: string }, PostedJson, never>({
    send: ({ id, text, thread }) =>
      write(urlOf(endpoints.sendChatMessage, { id }), {
        method: 'POST',
        action: 'messaging.send',
        body: thread === undefined ? { text } : { text, thread },
      }),
    refresh: touched,
  })
  const edit = useWrite<{ id: string; message: string; text: string }, PostedJson, never>({
    send: ({ id, message, text }) =>
      write(urlOf(endpoints.editChatMessage, { id, message }), {
        method: 'PUT',
        action: 'messaging.edit',
        body: { text },
      }),
    refresh: touched,
  })
  const react = useWrite<{ id: string; message: string; name: string; add: boolean }, { ok: true }, never>({
    send: ({ id, message, name, add }) =>
      write(urlOf(endpoints.reactChatMessage, { id, message }), {
        method: 'POST',
        action: 'messaging.react',
        body: { name, add },
      }),
    refresh: touched,
  })
  const forward = useWrite<{ id: string; message: string; target: string; comment?: string }, PostedJson, never>({
    send: ({ id, message, target, comment }) =>
      write(urlOf(endpoints.forwardChatMessage, { id, message }), {
        method: 'POST',
        action: 'messaging.forward',
        body: comment ? { target, comment } : { target },
      }),
    refresh: touched,
  })
  const mark = useWrite<{ id: string; message: string }, { ok: true }, never>({
    send: ({ id, message }) =>
      write(urlOf(endpoints.markConversationRead, { id }), {
        method: 'POST',
        action: 'messaging.mark',
        body: { message },
      }),
    refresh: [at('conversations'), at('messagingFeed')],
  })
  const remove = useWrite<{ id: string; message: string }, { ok: true }, never>({
    send: ({ id, message }) =>
      write(urlOf(endpoints.deleteChatMessage, { id, message }), { method: 'DELETE', action: 'messaging.delete' }),
    refresh: touched,
  })
  // One file per request, base64 in JSON; the screen sends a message's files in turn, its text with the first.
  const upload = useWrite<
    { id: string; name: string; data: string; thread?: string; comment?: string },
    { ok: true },
    never
  >({
    send: ({ id, ...body }) =>
      write(urlOf(endpoints.uploadChatFile, { id }), { method: 'POST', action: 'messaging.upload', body }),
    refresh: touched,
  })
  return {
    send: send.write,
    edit: edit.write,
    react: react.write,
    forward: forward.write,
    mark: mark.write,
    remove: remove.write,
    upload: upload.write,
  }
}

/** A message's link in the chat service's own app (the "copy link" menu item); a read, asked only when clicked. */
export const chatMessageLink = (id: string, message: string) =>
  request<{ url: string }>(urlOf(endpoints.chatMessageLink, { id, message }))

// The notification dock (P5-T23). Parked flow runs and questions refresh it live (topics.ts); its chat bubble has no
// live stream, so it also polls at the feed's pace (the engine caches the feed 30 s, so the dock and the Messages
// sidebar share one read).
export const useNotifications = () => usePolled('notifications', SIDEBAR_POLL_MS)

/** Mark one dock item, or a whole bubble, read; a chat read also moves the Messages screen's read state. */
export function useNotificationActions() {
  const at = (name: keyof Endpoints) => queryKeyOf(name).slice(0, 2)
  const refresh = [at('notifications'), at('conversations'), at('messagingFeed')]
  const one = useWrite<{ source: string; item: string }, { ok: true }, never>({
    send: ({ source, item }) =>
      write(urlOf(endpoints.markNotificationRead, { source }), {
        method: 'POST',
        action: 'notifications.read',
        body: { item },
      }),
    refresh,
  })
  const all = useWrite<{ source: string }, { ok: true }, never>({
    send: ({ source }) =>
      write(urlOf(endpoints.markNotificationsRead, { source }), { method: 'POST', action: 'notifications.read-all' }),
    refresh,
  })
  return { read: one.write, readAll: all.write, pending: one.pending || all.pending }
}

// Mail and calendar (P5-T25). Polled like messages: each read is a call to the mail service, and only the dock's
// feeds are cached by the engine. The open conversation and the list every minute, the calendar every five.
const MAIL_POLL_MS = 60_000
const CALENDAR_POLL_MS = 5 * 60_000

/** Where mail and calendar stand for the tenant (refreshed by the vault topic and after a consent or disconnect). */
export const useMailCalendarStatus = () => useEndpoint('mailCalendarStatus')
export const useMailboxes = (enabled: boolean) => usePolled('mailboxes', CALENDAR_POLL_MS, {}, enabled)
export const useMailThreads = (query: URLSearchParams, enabled: boolean) =>
  usePolled('mailThreads', MAIL_POLL_MS, {}, enabled, query)
/**
 * A mail list with its extra pages (the V2 Google screen's "Carregar mais"): the first page through the cache (polled),
 * the pages after it kept here until the folder or the search changes. A row already on an earlier page is shown once.
 */
export function useMailList(query: URLSearchParams, enabled: boolean) {
  const first = useMailThreads(query, enabled)
  const key = query.toString()
  const [extra, setExtra] = useState<{ key: string; threads: MailPageJson['threads']; next: string | null }>({
    key,
    threads: [],
    next: null,
  })
  const [loading, setLoading] = useState(false)
  const kept = extra.key === key ? extra : null
  const head = first.data?.threads ?? []
  const shown = new Set(head.map((t) => t.id))
  const threads = [...head, ...(kept?.threads ?? []).filter((t) => !shown.has(t.id))]
  const next = kept ? kept.next : (first.data?.next ?? null)
  const loadMore = async () => {
    if (next === null || loading) return
    setLoading(true)
    try {
      const page = await request<MailPageJson>(
        urlOf(endpoints.mailThreads, {}, new URLSearchParams([...query, ['page', next]])),
      )
      setExtra({ key, threads: [...(kept?.threads ?? []), ...page.threads], next: page.next })
    } finally {
      setLoading(false)
    }
  }
  return { ...first, threads, next, loadMore, loadingMore: loading }
}
export const useMailThread = (id: string) => usePolled('mailThread', MAIL_POLL_MS, { id }, id !== '')
export const useCalendarEvents = (from: number, to: number, enabled: boolean) =>
  usePolled(
    'calendarEvents',
    CALENDAR_POLL_MS,
    {},
    enabled,
    new URLSearchParams({ from: String(from), to: String(to) }),
  )

/**
 * The human writes of the Mail screen: connect (the answer's address is where the browser goes next), disconnect,
 * change a conversation, reply. Each refreshes the list, the open conversation and the dock once it settles.
 */
export function useMailCalendarActions() {
  const at = (name: keyof Endpoints) => queryKeyOf(name).slice(0, 2)
  const touched = [at('mailThreads'), at('mailThread'), at('notifications')]
  const status = [at('mailCalendarStatus'), at('mailboxes'), at('notifications')]
  const connect = useWrite<void, { url: string }, never>({
    send: () => write(urlOf(endpoints.startMailConsent), { method: 'POST', action: 'mail.connect' }),
  })
  const disconnect = useWrite<void, { ok: true }, never>({
    send: () => write(urlOf(endpoints.disconnectMail), { method: 'DELETE', action: 'mail.disconnect' }),
    refresh: status,
  })
  const change = useWrite<{ id: string; change: string }, { id: string; change: string }, never>({
    send: ({ id, change }) =>
      write(urlOf(endpoints.changeMailThread, { id }), { method: 'POST', action: 'mail.change', body: { change } }),
    refresh: touched,
  })
  const reply = useWrite<{ id: string; text: string; all: boolean }, { id: string; message: string }, never>({
    send: ({ id, text, all }) =>
      write(urlOf(endpoints.replyMailThread, { id }), { method: 'POST', action: 'mail.reply', body: { text, all } }),
    refresh: touched,
  })
  const forward = useWrite<{ id: string; to: string; text: string }, { id: string; message: string }, never>({
    send: ({ id, to, text }) =>
      write(urlOf(endpoints.forwardMailThread, { id }), { method: 'POST', action: 'mail.forward', body: { to, text } }),
    refresh: touched,
  })
  return {
    connect: connect.write,
    disconnect: disconnect.write,
    change: change.write,
    reply: reply.write,
    forward: forward.write,
    pending: connect.pending || disconnect.pending || change.pending || reply.pending || forward.pending,
  }
}

/** Conta e acesso (P5-T68): who is signed in, and for a human the tenant's members with their live tokens. */
export const useAccount = () => useEndpoint('account')
/** The web login's name and e-mail (Better Auth); null when this browser signs in with no session. */
export const useSignedIn = () => useEndpoint('session')

export function useAccountActions() {
  const refresh = [queryKeyOf('account').slice(0, 2)]
  const create = useWrite<{ member: string }, { id: string; token: string }, never>({
    send: (body) => write(urlOf(endpoints.createToken), { method: 'POST', action: 'token.create', body }),
    refresh,
  })
  const revoke = useWrite<{ id: string }, { id: string }, never>({
    send: ({ id }) => write(urlOf(endpoints.revokeToken, { id }), { method: 'DELETE', action: 'token.revoke' }),
    refresh,
  })
  return { create: create.write, revoke: revoke.write, pending: create.pending || revoke.pending }
}

/** Web push for the signed-in member: the tenant's public key and this member's devices. */
export const usePushStatus = () => useEndpoint('pushStatus')

export function usePushActions() {
  const refresh = [queryKeyOf('pushStatus').slice(0, 2)]
  const subscribe = useWrite<{ endpoint: string; p256dh: string; auth: string; label: string }, PushDeviceJson, never>({
    send: (body) => write(urlOf(endpoints.subscribePush), { method: 'PUT', action: 'push.subscribe', body }),
    refresh,
  })
  const unsubscribe = useWrite<{ id: string }, { id: string }, never>({
    send: ({ id }) => write(urlOf(endpoints.unsubscribePush, { id }), { method: 'DELETE', action: 'push.unsubscribe' }),
    refresh,
  })
  const test = useWrite<void, PushDeliveryJson, never>({
    send: () => write(urlOf(endpoints.testPush), { method: 'POST', action: 'push.test' }),
    refresh,
  })
  return {
    subscribe: subscribe.write,
    unsubscribe: unsubscribe.write,
    test: test.write,
    pending: subscribe.pending || unsubscribe.pending || test.pending,
  }
}

/** A pull request's review requests on chat (newest first), and the write that asks for one for its current head. */
export const useReviewRequest = (id: string) => useEndpoint('reviewRequest', { id })

/**
 * The open pull requests that conflict with their base or change the same files (P5-T31). The server reads a pull
 * request's files from the host once per head, so a refetch on the `pull` topic costs a call only for a moved head.
 */
export const usePullRequestConflicts = (repo: string | null) =>
  useEndpoint('pullRequestConflicts', {}, repo ? new URLSearchParams({ repo }) : undefined)

/**
 * Merges a pull request at the head the merge box showed (P5-T31). The row turns merged when the host's event arrives
 * (`pull` topic), so nothing is written optimistically.
 */
export function useMergePullRequest(id: string) {
  const action = useWrite<{ method: MergeMethodJson; sha: string }, MergeResultJson, never>({
    send: (body) => write(urlOf(endpoints.mergePullRequest, { id }), { method: 'POST', action: 'pulls.merge', body }),
    refresh: [queryKeyOf('pullRequest').slice(0, 2), queryKeyOf('pullRequests').slice(0, 2)],
  })
  return { merge: action.write, pending: action.pending, error: action.error }
}

/**
 * Everything ui/patterns/MergeBox needs for `pr`, shared by the pull request panel and the board's task modal (two
 * features that may not import each other). The method last used is a member pref, so the box opens on it.
 */
export function useMergeBox(pr: MergeFacts & { id: string }) {
  const { merge, pending, error } = useMergePullRequest(pr.id)
  const pref = useMemberPref<string>(MERGE_METHOD_PREF, 'squash')
  const method = methodOf(pref.value)
  const [done, setDone] = useState<string | null>(null)
  const onMerge = () => {
    if (!pr.headSha) return
    merge({ method, sha: pr.headSha }).then(
      (result) =>
        setDone(
          result.merged
            ? `Merged${result.sha ? ` as ${result.sha.slice(0, 12)}` : ''}. The pull request turns merged when the host's event arrives.`
            : 'The host did not merge it.',
        ),
      // Shown by the box from `error`.
      () => undefined,
    )
  }
  return {
    readiness: mergeReadiness(pr),
    method,
    onMethod: (next: MergeMethodName) => pref.set(next),
    onMerge,
    pending,
    // DR506 here is the host saying it will not merge as is (a missing review or check, behind, a branch rule): its
    // reason says what; the generic hint (rotate the secret) would send the person after a token that is not wrong.
    error:
      error?.code === 'DR506'
        ? { code: error.code, message: error.message, hint: 'Do what GitHub asks on the pull request, then try again.' }
        : error,
    done: pr.state === 'open' ? done : null,
  }
}

export function useRequestReview(id: string) {
  const action = useWrite<{ conversation?: string }, ReviewRequestResultJson, never>({
    send: (body) =>
      write(urlOf(endpoints.requestReview, { id }), { method: 'POST', action: 'pulls.request-review', body }),
    refresh: [queryKeyOf('reviewRequest').slice(0, 2)],
  })
  return { request: action.write, pending: action.pending, error: action.error }
}

const fetchRunLogs = (id: string, cursor: number | null) =>
  request<LogPageJson>(
    urlOf(endpoints.runLogs, { id }, cursor === null ? undefined : new URLSearchParams({ cursor: String(cursor) })),
  )

/**
 * A run's log: the first page, then one more page per `more()` (GET /runs/:id/logs?cursor=<nextCursor>), and the new
 * lines of a running run as their segments are stored (live tail, below). Outside the cache: a running run's output
 * grows, so its last page offers `more` again from the line after the last one shown.
 */
export function useRunLog(runId: string, ended: boolean) {
  const [lines, setLines] = useState<LogPageJson['lines']>([])
  const [next, setNext] = useState<number | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [loading, setLoading] = useState(true)
  // Live lines not in a stored segment yet (below).
  const [pending, setPending] = useState<string[]>([])
  // A new object per ask, so asking again from the same seq (a running run with nothing new yet) fetches again.
  const [ask, setAsk] = useState<{ cursor: number | null }>({ cursor: null })

  // `cursor` null: the first page, replacing what is shown; otherwise the page from that seq, appended.
  useEffect(() => {
    const { cursor } = ask
    let live = true
    setLoading(true)
    fetchRunLogs(runId, cursor).then(
      (page) => {
        if (!live) return
        setLines((shown) => (cursor === null ? page.lines : [...shown, ...page.lines]))
        if (cursor !== null) {
          setPending((lines) =>
            settleLive(
              lines,
              page.lines.map((line) => line.text),
            ),
          )
        }
        setNext(page.nextCursor)
        setError(null)
        setLoading(false)
      },
      (err: ApiError) => {
        if (!live) return
        setError(err)
        setLoading(false)
      },
    )
    return () => {
      live = false
    }
  }, [runId, ask])

  const last = lines.at(-1)
  const lastSeq = useRef<number | null>(null)
  lastSeq.current = last?.seq ?? null
  // The run ended after the last fetch: its last lines (often the error) came since, and once it has ended "more"
  // is no longer offered, so they are fetched once, from the line after the last one shown.
  const wasEnded = useRef(ended)
  useEffect(() => {
    if (ended && !wasEnded.current) setAsk({ cursor: lastSeq.current === null ? null : lastSeq.current + 1 })
    wasEnded.current = ended
  }, [ended])

  // A running run has no nextCursor once everything stored is shown; its next lines start after the last seq shown.
  const cursor = next ?? (ended ? null : last ? last.seq + 1 : 0)

  // Live tail: a new segment of a running run fetches its lines, but only when everything stored is already shown
  // (no nextCursor), so it never jumps ahead of a reader paging through. A segment that lands during a fetch is
  // picked up by the next one or, at the latest, by the fetch when the run ends.
  const tail = useRef<(() => void) | null>(null)
  tail.current = !ended && next === null && !loading && cursor !== null ? () => setAsk({ cursor }) : null
  useEffect(() => onRunLog(runId, () => tail.current?.()), [runId])

  // Line-level push (P5-T34): while the run runs, its lines as the executor reads them, ahead of the stored segments
  // (data/live-log.ts drops each once stored). A stream that fails is left closed: the stored tail above goes on.
  useEffect(() => {
    setPending([])
    if (ended) return
    const source = new EventSource(urlOf(endpoints.runLogLive, { id: runId }))
    source.onmessage = (event) => {
      const chunk = JSON.parse(event.data) as LiveLogJson
      setPending((lines) => appendLive(lines, chunk.lines))
    }
    source.onerror = () => source.close()
    return () => source.close()
  }, [runId, ended])

  return {
    lines,
    // Shown after `lines` only once every stored line is: a reader paging through sees no gap.
    live: next === null && !ended ? pending : [],
    error,
    loading,
    more: cursor === null ? null : () => setAsk({ cursor }),
  }
}

/**
 * A write with an optimistic update: `apply` sets the cached value of `optimistic.key` before `send` answers, and a
 * failure puts the previous value back (the cx-env panel shows the revert, `cxenv-03c-tasks-reverted.png`). `refresh`
 * keys are refetched once the write settles, success or not, so the screen ends on the server's state.
 */
export function useWrite<V, R, D>({
  send,
  optimistic,
  refresh = [],
}: {
  send: (vars: V) => Promise<R>
  optimistic?: { key: QueryKey; apply: (current: D | undefined, vars: V) => D }
  refresh?: QueryKey[]
}) {
  const mutation = useMutation({
    mutationFn: send,
    onMutate: async (vars: V) => {
      if (!optimistic) return undefined
      // A refetch in flight would overwrite the optimistic value with the old one.
      await queryClient.cancelQueries({ queryKey: optimistic.key })
      const previous = queryClient.getQueryData<D>(optimistic.key)
      queryClient.setQueryData<D>(optimistic.key, (current) => optimistic.apply(current, vars))
      return { previous }
    },
    onError: (_error, _vars, context) => {
      if (optimistic && context) queryClient.setQueryData(optimistic.key, context.previous)
    },
    onSettled: () => Promise.all(refresh.map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
  })
  return { write: mutation.mutateAsync, pending: mutation.isPending, error: mutation.error as ApiError | null }
}

// Member prefs live on the server per member and project (P5-T11, design §3 call 8), so they follow the member to
// every device. The pref name is `key` here.
const readPref = async <T>(key: string): Promise<T | null> =>
  (await request<PrefJson>(urlOf(endpoints.pref, { name: key }))).value as T | null
const sendPref = async <T>(key: string, value: T): Promise<void> => {
  await write(urlOf(endpoints.setPref, { name: key }), { method: 'PUT', action: 'pref.set', body: { value } })
}

/**
 * A member-shared preference (card order, custom names, sections, board columns): opaque JSON per key, `fallback` until
 * one is saved. `set` shows the new value at once and puts the previous one back when saving fails.
 */
export function useMemberPref<T>(key: string, fallback: T) {
  const queryKey = queryKeyOf('memberPref', { key })
  const pref = useQuery({
    queryKey,
    queryFn: () => readPref<T>(key),
    refetchInterval: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const save = useWrite<T, void, T | null>({
    send: (value) => sendPref(key, value),
    optimistic: { key: queryKey, apply: (_, value) => value },
  })
  // `ready` is the first answer (a value or "unset"): until then `value` is only the fallback, and acting on it (a
  // routine's day, a layout with no sections) would decide on what the member has not been read yet.
  return {
    value: pref.data ?? fallback,
    ready: pref.isSuccess,
    set: save.write,
    error: (pref.error as ApiError | null) ?? save.error,
  }
}

/** The signed-in user, or null when this browser has no valid session. */
export const getSession = (): Promise<SignedIn | null> => request<SignedIn | null>(urlOf(endpoints.session))

// Signing in or out drops the cache, so the next member never sees what the previous session read.
export const signIn = (email: string, password: string): Promise<unknown> =>
  request(urlOf(endpoints.signIn), { method: 'POST', body: { email, password } }).then((answer) => {
    queryClient.clear()
    return answer
  })
export const signOut = (): Promise<unknown> =>
  request(urlOf(endpoints.signOut), { method: 'POST', body: {} }).finally(() => queryClient.clear())
