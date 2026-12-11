import type { ColumnType, Generated, GeneratedAlways, Selectable } from 'kysely'

// Mirrors migrations/0001_core.ts, 0004_machines.ts, 0005_runs.ts, 0006_log_segments.ts, 0008_runs_orphaned_at.ts,
// 0009_runs_trace_span_id.ts, 0010_queues.ts, 0011_claim_run.ts, 0014_schedules.ts, 0018_job_env.ts, 0019_placement.ts,
// 0020_result_cache.ts, 0021_gates.ts, 0022_task_source_key.ts, 0024_convention_sets.ts, 0025_convention_checks.ts,
// 0026_convention_check_counts.ts, 0029_flows.ts, 0030_environments.ts, 0032_agent_runs.ts, 0034_secrets.ts, 0036_hub.ts, 0042_sessions.ts, 0043_pull_request_view.ts, 0044_flow_rerun.ts, 0045_flow_branches.ts, 0046_flow_checkouts.ts, 0047_notifications.ts, 0052_patrols.ts and 0053_flow_pins.ts (0002,
// 0003, 0007, 0023, 0027 and 0033 add no columns). pg returns int8 and numeric as strings, so those stay strings here.
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
// Why string on write: pg turns a JS array parameter into a Postgres array, so callers JSON.stringify first.
type Json = ColumnType<unknown, string, string>
// A jsonb column with a default.
type OptionalJson = ColumnType<unknown, string | undefined, string>
// A nullable jsonb column without a default.
type NullableJson = ColumnType<unknown, string | null | undefined, string | null>

export type MemberKind = 'human' | 'agent'
export type PhaseState = 'open' | 'delivered'
export type TaskState = 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled'
// What a task is, as triage classifies it (0049_triage.ts); null when nobody did.
export type ItemKind = 'bug' | 'idea' | 'feature' | 'chore' | 'question' | 'other'

export interface TenantsTable {
  id: Generated<string>
  name: string
  timezone: Generated<string>
}

export interface MembersTable {
  id: Generated<string>
  tenant_id: string
  kind: MemberKind
  name: string
  // The Better Auth user (schema auth) this human member signs in as; null for agents and members without a login.
  user_id: string | null
}

export interface ApiTokensTable {
  id: Generated<string>
  tenant_id: string
  member_id: string
  token_hash: Buffer
  created_at: Timestamp
  revoked_at: NullableTimestamp
  // Written by resolveToken at most once a minute per token (0063_token_last_use).
  last_used_at: NullableTimestamp
}

export interface ProjectsTable {
  id: Generated<string>
  tenant_id: string
  key: string
  name: string
  // The Agentes board's "Auto" switch (0061_architect): the human who turned it on; null = off.
  triage_auto_run_by: Generated<string | null>
  // The Fluxo screen's despacho pause (0064_dispatch_pause): why, who and when; a null reason = dispatching.
  dispatch_paused_reason: Generated<string | null>
  dispatch_paused_by: Generated<string | null>
  dispatch_paused_at: Generated<Date | null>
  // The tenant's default project and a project removed from the list (0074_project_launcher).
  is_default: Generated<boolean>
  archived_at: Generated<Date | null>
  // The project's first alert tick (0075): what held then was recorded, not pushed.
  alerts_baselined_at: Generated<Date | null>
}

export interface PhasesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  title: string
  goal: Generated<string>
  position: number
  state: Generated<PhaseState>
  delivered_at: NullableTimestamp
  delivered_by: string | null
}

export interface PhaseDependenciesTable {
  tenant_id: string
  phase_id: string
  blocked_by_phase_id: string
}

export interface TasksTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  phase_id: string | null
  parent_id: string | null
  key: string
  title: string
  description: Generated<string>
  state: Generated<TaskState>
  assignee_id: string | null
  estimate_hours: ColumnType<string | null, string | number | null | undefined, string | number | null>
  source_key: string | null
  started_at: NullableTimestamp
  finished_at: NullableTimestamp
  version: Generated<number>
  item_kind: Generated<ItemKind | null>
}

export interface TaskDependenciesTable {
  tenant_id: string
  task_id: string
  blocked_by_task_id: string
}

export interface CriteriaTable {
  id: Generated<string>
  tenant_id: string
  task_id: string | null
  phase_id: string | null
  position: number
  text: string
  checked_at: NullableTimestamp
  checked_by: string | null
  evidence: string | null
}

export interface LinksTable {
  id: Generated<string>
  tenant_id: string
  task_id: string | null
  phase_id: string | null
  kind: string
  ref: string
  title: string | null
}

export interface PlanEventsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  task_id: string | null
  phase_id: string | null
  actor_id: string
  kind: string
  reason: string | null
  data: Json
  at: Timestamp
}

export interface IdempotencyKeysTable {
  tenant_id: string
  key: string
  response: Json
  created_at: Timestamp
}

export type MachineLifecycle = 'persistent' | 'ephemeral'

export interface MachinesTable {
  id: Generated<string>
  tenant_id: string
  name: string
  compute_provider: Generated<string>
  lifecycle: Generated<MachineLifecycle>
  token_hash: Buffer
  os: string
  executor_version: string
  paired_at: Timestamp
  revoked_at: NullableTimestamp
  last_seen_at: NullableTimestamp
  last_report: ColumnType<unknown, string | null | undefined, string | null>
  last_seq: ColumnType<string, string | number | bigint | undefined, string | number | bigint>
  ram_gate_bypassed: Generated<boolean>
  // MachineCapabilities (executor/protocol.ts) from the last Hello; null before feature isolation (0084).
  capabilities: NullableJson
  // Compute pools (0089_compute_pools.ts): null for a machine a person paired outside any pool.
  pool_id: string | null
  provisioned_at: NullableTimestamp
  drain_requested_at: NullableTimestamp
  released_at: NullableTimestamp
  release_reason: ReleaseReason | null
}

export type PoolProvider = 'local' | 'vps' | 'vps-container'
export type ReleaseReason = 'idle' | 'lifetime' | 'per_job' | 'manual' | 'reaped' | 'failed'
export type ComputeEventKind = 'provision' | 'connected' | 'drain' | 'release' | 'reap' | 'error'

export interface ComputePoolsTable {
  id: Generated<string>
  tenant_id: string
  key: string
  provider: PoolProvider
  // The provider's knobs (compute/service.ts PoolSpec): image, memory_mb, cpus.
  spec: OptionalJson
  min: Generated<number>
  max: Generated<number>
  idle_release_s: Generated<number>
  max_lifetime_s: Generated<number>
  per_job: Generated<boolean>
  machine_minutes_per_day: number | null
  enabled: Generated<boolean>
  // The human who last set the pool; every pairing code minted for it is theirs.
  created_by: string
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export interface ComputeEventsTable {
  id: Generated<string>
  tenant_id: string
  pool_id: string
  machine_id: string | null
  machine_name: string | null
  kind: ComputeEventKind
  data: OptionalJson
  at: Generated<Date>
}

export interface MachineUsageTable {
  id: Generated<string>
  tenant_id: string
  machine_id: string
  pool_id: string | null
  started_at: Generated<Date>
  ended_at: NullableTimestamp
}

export interface PairingCodesTable {
  id: Generated<string>
  tenant_id: string
  code_hash: Buffer
  machine_name: string
  created_by: string
  created_at: Timestamp
  expires_at: Timestamp
  used_at: NullableTimestamp
  // A code minted for a compute pool (0089); the machine it creates joins the pool.
  pool_id: Generated<string | null>
}

// int8 read as a decimal string; written from any integer form.
type Int8 = ColumnType<string, string | number | bigint, string | number | bigint>
type NullableInt8 = ColumnType<
  string | null,
  string | number | bigint | null | undefined,
  string | number | bigint | null
>
// numeric read as a decimal string.
type NullableNumeric = ColumnType<string | null, string | number | null | undefined, string | number | null>

export type OrphanPolicy = 'kill' | 'let_finish'
export type RunState =
  | 'queued'
  | 'offered'
  | 'admitted'
  | 'running'
  | 'finished'
  | 'failed'
  | 'stopped'
  | 'orphaned'
  | 'skipped'
export type RunCause = 'first' | 'retry' | 'requeue'
export type JobState = 'open' | 'finished' | 'failed' | 'stopped' | 'skipped'
export type FailureClass =
  | 'check_red'
  | 'environment'
  | 'timeout'
  | 'memory'
  | 'infra'
  | 'cancelled'
  | 'unclassified'
  | 'stalled'
  | 'no_outcome'
  | 'limit'
  | 'parked'
  | 'output_invalid'
export type DelayReason = 'memory' | 'concurrency' | 'memory_critical'
export type StepOutcome = 'finished' | 'failed'

export interface JobTypesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  program: string
  args: Json
  env_allow: ColumnType<string[], string[] | undefined, string[]>
  timeout_s: Generated<number>
  orphan_policy: Generated<OrphanPolicy>
  classify: Json
  max_attempts: Generated<number>
  retry_backoff_s: Generated<number>
  retry_on: ColumnType<FailureClass[], FailureClass[] | undefined, FailureClass[]>
  args_from_job: Generated<boolean>
  job_env: ColumnType<string[], string[] | undefined, string[]>
  // Record<string, string>, set on every run of the job type.
  env_set: OptionalJson
  // Starting need in bytes while the key has fewer than 3 samples (migration 0019); null: the 512 MiB default.
  need_bytes: NullableInt8
  // JobTypeEnvironment (environments/index.ts); null: the run starts its command as is.
  environment: NullableJson
  // JobTypeSecret[] (job-types/file.ts): the vault secrets its runs get as environment variables.
  secrets: OptionalJson
  updated_at: Timestamp
  // The `agent` block of the job type file (job-types/file.ts AgentDef); null for a plain command (0032).
  agent: ColumnType<unknown, string | null | undefined, string | null>
  stall_s: number | null
  // JobTypeHub (job-types/file.ts): the hub its runs may use, or serve; null: no hub token (0036).
  hub: NullableJson
  // JobTypeTerminal (job-types/file.ts): its runs are terminal sessions; null: no terminal (0042).
  terminal: NullableJson
  // JobTypeService (job-types/file.ts): kept running per machine by scheduler/services.ts; null: not a service (0051).
  service: NullableJson
  // The run leaves out/result.json, which the executor returns on RunFinished (0076).
  expect_result: Generated<boolean>
  // JobTypeCapture (job-types/file.ts): commands whose output becomes the run's patch; null: no capture (0077).
  capture: NullableJson
  // JobTypeIsolation (job-types/file.ts); null: mode none (0084).
  isolation: NullableJson
  // The passed experiment its current agent block shipped with (0086, experiments/service.ts).
  experiment_id: string | null
}

// The bytes a job's runs start with under in/ (0076, jobs/files.ts).
export interface JobFilesTable {
  id: Generated<string>
  tenant_id: string
  job_id: string
  path: string
  content: Buffer
}

// The blueprint a project started from (0080_project_blueprints).
export interface ProjectBlueprintsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  blueprint: string
  version: number
  options: Json
  repo: string
  commit_sha: string
  render_sha: string
  created_by: string
  created_at: Generated<Date>
}

// A module of the project's blueprint, proposed by pull request or installed at the start (0081_project_modules).
export interface ProjectModulesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  module: string
  version: number
  options: Json
  state: 'proposed' | 'installed'
  pr_number: number | null
  installed_by: string
  created_at: Generated<Date>
}

export interface JobsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  job_type_id: string
  task_id: string | null
  cwd: string
  // Null: any machine; set: pinned to that machine.
  machine_id: string | null
  queue_id: string
  batch_id: string | null
  ref: string | null
  state: Generated<JobState>
  created_by: string
  created_at: Timestamp
  // string[] appended to the job type's args, and Record<string, string> over its env_set (0018).
  args: OptionalJson
  env: OptionalJson
  // The schedule whose fire made the job.
  schedule_id: string | null
  // The service the job is a run of (scheduler/services.ts, 0051).
  service_id: string | null
  // The caller's key of the job's inputs (jobs/cache.ts); null: never cached.
  cache_key: string | null
  // Record<string, string>, read by prompt templates as {{input.<key>}} (0032).
  input: OptionalJson
  // Its flow's `priority` (0073), ranked with aging by claim_run.
  priority: Generated<number>
  // An agent permission mode over the job type's (0074): a launch with the project's skip-permissions box.
  permission_mode: Generated<string | null>
  // The code a job runs (0085, flows/code-node.ts CodeJob): a code node's, or a hub code_run snippet; null otherwise.
  code_node: NullableJson
  // ExperimentJob (experiments/file.ts) on a job an experiment made: its arm agent block replaces the job type's (0086).
  experiment: NullableJson
  // JobWorkspace (jobs/workspace.ts) of a job made with `workspace:` instead of a cwd, whose cwd is then '' (0087).
  workspace: NullableJson
}

export interface WorkspacesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  machine_id: string
  // owner/name at the project's repository provider.
  repo: string
  // The mirror's directory name under the executor's workspaces directory.
  root: string
  last_fetch_at: Timestamp
  bytes: NullableInt8
  created_at: Generated<Date>
}

export interface SchedulesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  // A job schedule sets job_type_id, cwd and queue_id; a flow schedule (0052) sets flow_key, task_id and input instead.
  job_type_id: string | null
  cwd: string | null
  queue_id: string | null
  machine_id: string | null
  flow_key: string | null
  // The flow version a flow schedule fires (0053); a newer version is refused until the schedule is put again.
  flow_id: string | null
  task_id: string | null
  input: NullableJson
  last_flow_run_id: string | null
  every_s: number | null
  // pg returns time as HH:MM:SS.
  daily_at: string | null
  enabled: Generated<boolean>
  next_due_at: Timestamp
  last_job_id: string | null
  created_by: string
  updated_at: Timestamp
}

// One service job type kept running on one machine (scheduler/services.ts, 0051).
export interface ServicesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  job_type_id: string
  machine_id: string
  cwd: string
  queue_id: string
  args: OptionalJson
  env: OptionalJson
  enabled: Generated<boolean>
  started_by: string
  started_at: Timestamp
  // Null while enabled; stopped_by is null when the control plane turned it off (stop_reason says why).
  stopped_by: string | null
  stopped_at: NullableTimestamp
  stop_reason: string | null
  last_job_id: string | null
  // Starts in a row after a run that ended within SERVICE_HEALTHY_S of its start.
  restarts: Generated<number>
  next_start_at: Timestamp
  updated_at: Timestamp
}

export interface QueuesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  priority: Generated<number>
  concurrency: number | null
  // Cap of runs of the queue in flight on one machine; null: none.
  machine_concurrency: number | null
  // No run of the queue is placed while set (0057_ops_actions.ts).
  paused: Generated<boolean>
  created_at: Timestamp
  // Runs of the queue go only to machines of this compute pool (0089).
  pool_id: Generated<string | null>
}

export interface QueueJobTypesTable {
  tenant_id: string
  queue_id: string
  job_type_id: string
}

export interface JobBatchesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  created_by: string
  created_at: Timestamp
}

export type GateState = 'running' | 'passed' | 'failed' | 'cancelled'

export interface GatesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  machine_id: string
  // As the caller spelled it; cwd_key is the worktree lock's key (gates/file.ts normalizeCwd).
  cwd: string
  cwd_key: string
  head_sha: string | null
  dirty: boolean | null
  batch_id: string
  state: Generated<GateState>
  created_by: string
  created_at: Timestamp
  finished_at: NullableTimestamp
}

export type FlowRunState = 'running' | 'done' | 'parked' | 'cancelled'
export type FlowNodeKind =
  | 'job'
  | 'wait'
  | 'branch'
  | 'park'
  | 'finish'
  | 'join'
  | 'race'
  | 'pull_request'
  | 'cleanup'
  | 'measure'
  | 'revert'
  | 'patrol'
  | 'approval'
  | 'map'
  | 'action'
  | 'enqueue'
  | 'code'

export interface FlowsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  version: number
  // A FlowDocument (flows/document.ts).
  document: Json
  document_sha: string
  created_by: string
  created_at: Timestamp
  // Excluir fluxo (0073): set on every version of the key.
  deleted_at: NullableTimestamp
}

// The Esteira's stored plans (0071_flow_plans.ts, flows/esteira-plans.ts).
export interface FlowPlansTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  flow_key: string
  action: 'apply' | 'rollback' | 'delete'
  // The planned FlowDocument, as sent (it may have an issue).
  document: Json
  base_version: number | null
  reason: string
  // { diff, errors, risks, impact } (flows/esteira-plans.ts PlanReport).
  report: Json
  created_by: string
  created_at: Timestamp
  expires_at: Timestamp
  applied_at: NullableTimestamp
  applied_version: number | null
}

export interface FlowRunsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  flow_id: string
  flow_key: string
  task_id: string
  source_key: string | null
  state: Generated<FlowRunState>
  // Record<string, string>.
  input: OptionalJson
  // Why a run parked or was cancelled.
  reason: string | null
  created_by: string
  started_at: Timestamp
  ended_at: NullableTimestamp
  // A person's reruns of the run (0043).
  reruns: Generated<number>
  // A map child (0073): the open map node run that started it and its item's index.
  parent_node_run_id: string | null
  map_index: number | null
  // The rendered `dedup` of its flow (0073); one running run per (flow, key).
  dedup_key: string | null
}

export interface FlowNodeRunsTable {
  id: Generated<string>
  tenant_id: string
  flow_run_id: string
  node: string
  kind: FlowNodeKind
  visit: number
  seq: number
  job_id: string | null
  wake_at: NullableTimestamp
  wakes_on_fire: Generated<boolean>
  outcome: string | null
  data: OptionalJson
  started_at: Timestamp
  ended_at: NullableTimestamp
  // The rerun that made it, and the node run whose outcome entered it (0043).
  rerun: Generated<number>
  prev_id: string | null
  // The open join or race node run whose branch it is in, and the branch's label (0044).
  parent_id: string | null
  branch: string | null
}

export type ConventionSetState = 'proposed' | 'active' | 'superseded' | 'rejected' | 'withdrawn'

export interface ConventionSetsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  version: number
  state: Generated<ConventionSetState>
  // The document as proposed (conventions/file.ts ConventionsFile); document_sha is documentSha of it with defaults.
  document: Json
  document_sha: string
  based_on: number | null
  head_sha: string | null
  task_id: string
  proposed_by: string
  proposed_at: Timestamp
  decided_by: string | null
  decided_at: NullableTimestamp
  reason: string | null
}

export interface ConventionChecksTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  run_id: string
  set_id: string
  source: 'mechanical' | 'review'
  files_checked: number
  blocking: number
  warnings: number
  // conventions/check.ts Violation[], at most 500 (blocking first); blocking and warnings are the exact counts.
  violations: Json
  // Exact hits per rule, `{rule: {warn, block}}` (conventions/results.ts CheckCounts).
  counts: Json
  created_at: Timestamp
}

export interface JobDependenciesTable {
  tenant_id: string
  job_id: string
  depends_on_job_id: string
}

export interface RunsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  job_id: string
  job_type_id: string
  // Null until the run is placed on a machine.
  machine_id: string | null
  attempt: Generated<number>
  state: Generated<RunState>
  queued_at: Timestamp
  not_before: Timestamp
  memory_need: NullableInt8
  cause: Generated<RunCause>
  offered_at: NullableTimestamp
  offer_expires_at: NullableTimestamp
  offer_accepted_at: NullableTimestamp
  withdrawn_at: NullableTimestamp
  admitted_at: NullableTimestamp
  started_at: NullableTimestamp
  finished_at: NullableTimestamp
  exit_code: NullableInt8
  failure_class: FailureClass | null
  failure_summary: string | null
  log_cursor: NullableInt8
  pid: number | null
  process_start_time: NullableInt8
  boot_id: string | null
  peak_private_bytes: NullableInt8
  p95_private_bytes: NullableInt8
  p50_private_bytes: NullableInt8
  cpu_seconds: number | null
  swept_processes: number | null
  visible_windows: number | null
  orphan_action: 'killed' | 'let_finish' | null
  orphaned_at: NullableTimestamp
  clock_skew_ms: Generated<number>
  trace_id: string | null
  trace_span_id: string | null
  // The finished run this one is a cache hit of: it ended at insert and nothing ran.
  cached_from_run_id: string | null
  // RunEnvironment (environments/index.ts): the lane its executor read just before it started.
  environment: NullableJson
  // Agent runs (0032): usage filled at RunFinished from agent_events; numeric cost as a string.
  tokens_in: NullableInt8
  tokens_out: NullableInt8
  tokens_cache_read: NullableInt8
  tokens_cache_write: NullableInt8
  cost_usd: NullableNumeric
  usage_source: UsageSource | null
  agent_session_id: string | null
  // The run whose session this one resumes, and the machine holding it (claim_run places it only there).
  resumed_from_run_id: string | null
  pinned_machine_id: string | null
  parent_run_id: string | null
  // The model batch the run went in (0038): running with no machine until its answer lands.
  model_batch_id: string | null
  // When a person moved the queued run to the front of its queue (0057_ops_actions.ts, runs/prioritize.ts).
  prioritized_at: NullableTimestamp
  // The output went over the tenant daily log budget: only the lines before it and the last segment were kept (0076).
  log_truncated: Generated<boolean>
}

export interface LearnedNeedsTable {
  tenant_id: string
  project_id: string
  job_type_id: string
  machine_id: string
  need_bytes: Int8
  samples: number
  updated_at: Timestamp
}

export interface RunStepsTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  step: number
  name: string
  started_at: Timestamp
  finished_at: NullableTimestamp
  outcome: StepOutcome | null
}

export interface RunDelaysTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  at: Timestamp
  reason: DelayReason
  need_bytes: Int8
  available_bytes: NullableInt8
  position: number
}

export interface LogSegmentsTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  first_seq: Int8
  last_seq: Int8
  records: number
  bytes: number
  /** Relative to the logs root, for people reading the table (rows from before it was relative hold an absolute
   * path); code always derives the file with log-store.ts segmentFile. */
  path: string
  created_at: Timestamp
  // The last segment kept of a run whose output went over the daily log budget; the next one replaces it (0076).
  tail: Generated<boolean>
}

// One preference a member shares across devices (prefs/service.ts); the value is opaque to the server.
export interface MemberPrefsTable {
  tenant_id: string
  member_id: string
  project_id: string
  name: string
  value: Json
  updated_at: Timestamp
}

export type RunRating = 'good' | 'bad'

// A human member's verdict on one ended run (runs/feedback.ts); one per member and run.
export interface RunFeedbackTable {
  tenant_id: string
  run_id: string
  member_id: string
  rating: RunRating
  note: string | null
  created_at: Timestamp
  updated_at: Timestamp
}

export type SessionMode = 'hidden' | 'visible'
export type SessionState = 'working' | 'waiting_input' | 'question' | 'parked' | 'ended'

// A terminal session (sessions/service.ts): one job of a terminal job type; run_id is its current run.
export interface SessionsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  job_id: string
  run_id: string
  parent_session_id: string | null
  created_by: string
  mode: SessionMode
  state: ColumnType<SessionState, SessionState | undefined, SessionState>
  state_at: Timestamp
  last_report: NullableJson
  telemetry: NullableJson
  created_at: Timestamp
  ended_at: NullableTimestamp
}

export interface SessionInstructionsTable {
  id: Generated<string>
  tenant_id: string
  session_id: string
  kind: 'prompt' | 'answer'
  body: string
  created_by: string
  by_run_id: string | null
  created_at: Timestamp
  delivered_at: NullableTimestamp
  delivered_via: 'hook' | 'typed' | 'launch' | null
}

// The conversation of a session, one row per turn (0060_session_turns.ts, sessions/turns.ts).
export interface SessionTurnsTable {
  seq: Generated<string>
  tenant_id: string
  session_id: string
  role: 'user' | 'assistant'
  body: string
  created_at: Timestamp
}

// The audit of terminal attaches (api/session-routes.ts).
export interface SessionAttachesTable {
  id: Generated<string>
  tenant_id: string
  session_id: string
  run_id: string
  member_id: string
  by_run_id: string | null
  can_write: boolean
  started_at: Timestamp
  ended_at: NullableTimestamp
  input_bytes: ColumnType<string, string | number | undefined, string | number>
  input_frames: ColumnType<number, number | undefined, number>
  resizes: ColumnType<number, number | undefined, number>
}

export type UsageSource = 'result' | 'transcript' | 'missing'

export interface RunResultsTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  label: string
  data: OptionalJson
  reported_by: string | null
  at: Generated<Date>
}

export type AgentEventKind = 'message' | 'tool_call' | 'tool_result' | 'permission_request' | 'usage' | 'result'

export interface AgentEventsTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  // The log line the event was read from, and its place among that line's events.
  line_seq: Int8
  position: number
  at: Timestamp
  kind: AgentEventKind
  data: Json
}

export type ModelBatchState = 'submitting' | 'in_progress' | 'ended' | 'failed'

export interface ModelBatchesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  provider: string
  state: Generated<ModelBatchState>
  external_id: string | null
  requests: number
  created_at: Timestamp
  submitted_at: NullableTimestamp
  expires_at: NullableTimestamp
  next_poll_at: NullableTimestamp
  ended_at: NullableTimestamp
  error: string | null
}

export interface AgentBudgetsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  // Exactly one of them.
  job_type_id: string | null
  member_id: string | null
  usd_per_day: NullableNumeric
  tokens_per_day: NullableInt8
  usd_per_run: NullableNumeric
  // A person's hold (0055_budget_hold): queued runs wait whatever was spent; the caps are kept for the release.
  held: Generated<boolean>
  updated_by: string
  updated_at: Generated<Date>
}

export interface KekDataKeysTable {
  id: string
  tenant_id: string
  wrapped_key: Buffer
  kek_provider: string
  kek_ref: string
  created_at: Timestamp
  retired_at: NullableTimestamp
  encryptions: ColumnType<string, string | number | bigint | undefined, string | number | bigint>
}

export type SecretKind = 'value' | 'browser_login' | 'oauth'

export interface SecretsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string | null
  name: string
  environment: Generated<string>
  kind: Generated<SecretKind>
  version: Generated<number>
  ciphertext: Buffer
  nonce: Buffer
  data_key_id: string
  created_by: string
  created_at: Timestamp
  rotated_by: string | null
  rotated_at: NullableTimestamp
  deleted_at: NullableTimestamp
  // A provider-kept value (0041): when it stops working, and the provider that rewrites it.
  expires_at: NullableTimestamp
  managed_by: string | null
}

export type GrantSubjectKind = 'job_type' | 'provider' | 'member' | 'flow_node'

export interface SecretGrantsTable {
  id: Generated<string>
  tenant_id: string
  secret_id: string
  subject_kind: GrantSubjectKind
  job_type_id: string | null
  member_id: string | null
  provider: string | null
  // Subject kind flow_node (0085): the code node `node_id` of flow `flow_key`.
  flow_key: string | null
  node_id: string | null
  created_by: string
  created_at: Timestamp
}

export interface SecretUsesTable {
  id: Generated<string>
  tenant_id: string
  secret_id: string
  version: number
  run_id: string | null
  task_id: string | null
  member_id: string | null
  provider: string | null
  tool: string | null
  at: Timestamp
}

export type HubRole = 'client' | 'server'
export type ToolRisk = 'read' | 'write-internal' | 'publish-external'
// The highest risk a job type's runs may use without a named allow_publish entry.
export type MaxRisk = Exclude<ToolRisk, 'publish-external'>
export type HubCallOutcome = 'ok' | 'error' | 'refused'

export interface HubTokensTable {
  id: Generated<string>
  tenant_id: string
  run_id: string
  token_hash: Buffer
  role: HubRole
  families: ColumnType<string[], string[] | undefined, string[]>
  max_risk: ColumnType<MaxRisk, MaxRisk | undefined, MaxRisk>
  allow_publish: ColumnType<string[], string[] | undefined, string[]>
  created_at: Timestamp
  expires_at: Timestamp
}

export interface HubCallsTable {
  id: Generated<string>
  tenant_id: string
  // Both null for a member's read from the web (0039_hub_member_reads.ts).
  run_id: string | null
  task_id: string | null
  member_id: string
  machine_id: string | null
  provider: string | null
  tool: string
  risk: ToolRisk | null
  outcome: HubCallOutcome
  duration_ms: number
  args_digest: OptionalJson
  requests: OptionalJson
  error_code: string | null
  error_data: NullableJson
  at: Timestamp
}

export interface ProvidersTable {
  id: Generated<string>
  tenant_id: string
  engine: string
  provider: string
  enabled: Generated<boolean>
  config: OptionalJson
  updated_by: string
  updated_at: Timestamp
}

export type DeliveryOrigin = 'relay' | 'reconcile'

export interface WebhookDeliveriesTable {
  id: Generated<string>
  tenant_id: string
  provider: string
  delivery_id: string
  origin: DeliveryOrigin
  event: string
  action: string | null
  repo: string | null
  project_id: string | null
  signature_ok: boolean
  body: NullableJson
  received_at: Timestamp
  pulled_at: Timestamp
  processed_at: NullableTimestamp
  note: string | null
}

export interface WebhookStatusTable {
  tenant_id: string
  last_pull_at: NullableTimestamp
  last_pull_ok_at: NullableTimestamp
  last_pull_error: NullableJson
  last_reconcile_at: NullableTimestamp
  last_reconcile_ok_at: NullableTimestamp
  last_reconcile_error: NullableJson
}

export interface VcsInstallationsTable {
  id: Generated<string>
  tenant_id: string
  provider: string
  // bigint: pg returns it as a string.
  installation_id: ColumnType<string, string | number, string | number>
  account: string | null
  permissions: OptionalJson
  events: ColumnType<string[], string[] | undefined, string[]>
  repos: ColumnType<string[], string[] | undefined, string[]>
  suspended: Generated<boolean>
  removed: Generated<boolean>
  updated_at: Timestamp
}

export interface VcsReposTable {
  id: Generated<string>
  tenant_id: string
  provider: string
  repo: string
  project_id: string
  created_by: string
  created_at: Timestamp
}

export type PullRequestState = 'open' | 'closed' | 'merged'
export type PullRequestCi = 'pending' | 'success' | 'failure'
export type PullRequestReview = 'approved' | 'changes_requested'

export interface PullRequestsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  provider: string
  repo: string
  number: number
  task_id: string | null
  title: string | null
  state: Generated<PullRequestState>
  draft: boolean | null
  head_ref: string | null
  head_sha: string | null
  base_ref: string | null
  mergeable: boolean | null
  review: PullRequestReview | null
  ci: PullRequestCi | null
  ci_suites: OptionalJson
  source_updated_at: NullableTimestamp
  last_event_at: Timestamp
  last_delivery_id: string | null
  labels: ColumnType<string[], string[] | undefined, string[]>
  behind: boolean | null
  url: string | null
  // As the code host reported the merge (0050); null when it did not.
  merged_at: NullableTimestamp
  merge_commit_sha: string | null
  // When its first commit was written, backfilled for merged pull requests (0070_imported_history.ts).
  first_commit_at: NullableTimestamp
  // Delivery facts of the Métricas screen (0062_delivery.ts): the host's creation time, the first time it was ready to
  // merge, the last approval, and its conflict episodes.
  opened_at: NullableTimestamp
  ready_at: NullableTimestamp
  approved_at: NullableTimestamp
  conflict_episodes: Generated<number>
  conflicted_at: NullableTimestamp
  // engines/webhooks/contract.ts ReviewDetail as the last reconciliation read it (0064); null before the first.
  review_detail: OptionalJson
}

export type MeasurementVerdict = 'improved' | 'not_improved' | 'insufficient'

export interface MeasurementsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  task_id: string
  flow_run_id: string
  pull_request_id: string
  indicator: string
  threshold_pct: number
  merged_at: Timestamp
  merge_commit_sha: string | null
  before: Json
  after: Json
  verdict: MeasurementVerdict
  revert_task_id: string | null
  measured_at: Timestamp
}

// Patrols (0052_patrols.ts, patrols/service.ts).
export interface PatrolVersionsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  version: number
  document: Json
  document_sha: string
  request: string | null
  created_by: string
  created_at: Timestamp
}

export interface PatrolsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  armed_version_id: string | null
  task_id: string | null
  schedule_id: string | null
  armed_by: string | null
  armed_at: NullableTimestamp
  // The act flow version confirmed at arming (0053); the sweep flow's pin is the schedule's flow_id.
  act_flow_id: string | null
  act_flow_key: string | null
  updated_at: Timestamp
}

export interface ReviewCommentsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  provider: string
  repo: string
  number: number
  comment_id: string
  author: string
  body: string
  path: string | null
  commented_at: Timestamp
  // When the code host last changed the comment (0053); an older edit never replaces a newer body.
  source_updated_at: Timestamp
  received_at: Timestamp
}

export interface TriggersTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  source: Generated<'webhook'>
  provider: string
  event: string
  actions: ColumnType<string[], string[] | undefined, string[]>
  filter: OptionalJson
  flow_key: string
  task: string
  throttle_per_h: number
  debounce_s: Generated<number>
  enabled: Generated<boolean>
  updated_by: string
  updated_at: Timestamp
}

// `running` is history: since 0044 a fire that meets a live run waits `pending` for it to end.
export type TriggerFireOutcome = 'started' | 'running' | 'throttled' | 'no_task' | 'failed' | 'pending' | 'superseded'

export interface TriggerFiresTable {
  id: Generated<string>
  tenant_id: string
  trigger_id: string
  delivery_id: string
  subject: string
  outcome: TriggerFireOutcome
  flow_run_id: string | null
  task_id: string | null
  error_code: string | null
  error_data: NullableJson
  at: Timestamp
  // A pending fire's: when it is due, the flow input it was given, the pull request it is about.
  due_at: NullableTimestamp
  input: NullableJson
  pull_request_id: string | null
}

export type CheckoutState = 'live' | 'merged' | 'removed'

// A worktree a run reported for a task (0046_flow_checkouts).
export interface CheckoutsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  task_id: string
  machine_id: string | null
  run_id: string | null
  path: string
  // The path as Windows compares it: lower case, forward slashes, no trailing slash.
  path_key: GeneratedAlways<string>
  branch: string
  state: Generated<CheckoutState>
  created_at: Timestamp
  updated_at: Timestamp
}

// Web push devices, dock read marks and review requests (0047_notifications.ts).
export interface PushSubscriptionsTable {
  id: Generated<string>
  tenant_id: string
  member_id: string
  endpoint: string
  p256dh: string
  auth: string
  label: string
  created_at: Timestamp
  last_ok_at: NullableTimestamp
  failures: Generated<number>
  // What this device wants pushed (alerts/prefs.ts DevicePrefs, 0075); null is everything.
  prefs: NullableJson
}

export interface NotificationReadsTable {
  tenant_id: string
  member_id: string
  project_id: string
  source: string
  item: string
  read_at: Timestamp
}

export interface PullRequestReviewPostsTable {
  id: Generated<string>
  tenant_id: string
  pull_request_id: string
  head_sha: string
  conversation: string
  message_id: string | null
  url: string | null
  created_by: string
  claimed_at: Timestamp
  posted_at: NullableTimestamp
  // The destination's name when posted (`#canal`, `@Nome`; 0067); null for the posts made before.
  label: string | null
}

export interface PullRequestReviewSettingsTable {
  tenant_id: string
  project_id: string
  settings: Json
  updated_by: string
  updated_at: Generated<Date>
}

export type ArtifactKind = 'screenshot' | 'video' | 'trace' | 'har' | 'diff' | 'baseline' | 'file' | 'patch'
export type ArtifactVisibility = 'private' | 'unlisted'

export interface ArtifactsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  run_id: string
  task_id: string | null
  kind: ArtifactKind
  name: string
  content_type: string
  sha256: string
  // bigint: pg returns it as a string.
  bytes: ColumnType<string, number, number>
  provider: string
  object_key: string
  visibility: ArtifactVisibility
  // The public address of an unlisted artifact; null for a private one.
  url: string | null
  created_by: string
  created_at: Timestamp
  expires_at: NullableTimestamp
}

export type VisualOutcome = 'pass' | 'changed' | 'new'
export type BaselineState = 'proposed' | 'approved' | 'superseded' | 'rejected' | 'withdrawn'

export interface VisualTargetsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  spec: Json
  threshold: number
  last_run_id: string | null
  last_outcome: VisualOutcome | null
  last_ratio: number | null
  last_checked_at: NullableTimestamp
  created_at: Timestamp
}

export interface VisualBaselinesTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  target_id: string
  artifact_id: string
  engine_revision: string
  binary_kind: string
  spec_digest: string
  state: BaselineState
  run_id: string
  compared_to_id: string | null
  diff_artifact_id: string | null
  diff_ratio: number | null
  proposed_by: string
  created_at: Timestamp
  decided_by: string | null
  decided_at: NullableTimestamp
  reason: string | null
}

export interface TaskPlansTable {
  id: Generated<string>
  tenant_id: string
  task_id: string
  version: number
  body: string
  questions: ColumnType<string[], string, string>
  answers: ColumnType<string[] | null, string | null, string | null>
  written_by: string
  created_at: Timestamp
  answered_by: string | null
  answered_at: NullableTimestamp
  accepted_by: string | null
  accepted_at: NullableTimestamp
}

export interface TaskAttachmentsTable {
  id: Generated<string>
  tenant_id: string
  task_id: string
  name: string
  media_type: string
  size: number
  sha256: Buffer
  created_by: string
  created_at: Timestamp
}

export interface TaskAttachmentContentsTable {
  tenant_id: string
  attachment_id: string
  content: Buffer
}

// Files attached in a session's composer (0056_session_attachments.ts).
export interface SessionAttachmentsTable {
  id: Generated<string>
  tenant_id: string
  session_id: string
  name: string
  media_type: string
  size: number
  sha256: Buffer
  created_by: string
  created_at: Timestamp
}

// What "Novo terminal" opens in a project (0059_session_defaults.ts, sessions/defaults.ts).
export interface SessionDefaultsTable {
  tenant_id: string
  project_id: string
  // Null: the project set its folder before it had a terminal agent (0074_project_launcher).
  job_type_id: string | null
  cwd: string
  machine_id: string | null
  model: string | null
  start_commands: Json
  skip_permissions: Generated<boolean>
  updated_by: string
  updated_at: Timestamp
}

// A work slot of Configurações › Slots de trabalho (0068_work_slots.ts, slots/service.ts).
export interface WorkSlotsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  machine_id: string
  name: string
  path: string
  checkout: string
  base_ref: Generated<string>
  profile: Generated<string>
  extra_units: OptionalJson
  auto_refresh: Generated<boolean>
  state: Generated<WorkSlotState>
  prepared_at: NullableTimestamp
  prep_head: string | null
  template_db: string | null
  last_refresh: NullableJson
  last_start_ms: number | null
  last_error: string | null
  failed_at: NullableTimestamp
  health: NullableJson
  health_at: NullableTimestamp
  action_verb: string | null
  action_run_id: string | null
  action_detail: string | null
  created_at: Timestamp
  updated_at: Timestamp
}

export type WorkSlotState = 'new' | 'ready' | 'stale' | 'failed'

export interface WorkSlotSettingsTable {
  tenant_id: string
  project_id: string
  auto_refresh_minutes: Generated<number>
  options: NullableJson
  updated_at: Timestamp
}

// Delivery history imported read-only from the system a project used before DevRounds (0070_imported_history.ts).
export interface ImportedHistoryTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  source: 'cx-env'
  source_id: string
  kind: 'round' | 'card_start'
  tag: string | null
  repo: string | null
  pr: number | null
  at: Timestamp
  imported_at: Generated<Date>
}

// A project's own target of a delivery goal (0062_delivery.ts, stats/goals.ts); no row means the default.
export interface SpeechUsageTable {
  tenant_id: string
  provider: string
  day: string
  units: number
}

export interface DeliveryGoalsTable {
  tenant_id: string
  project_id: string
  key: string
  target: number
  updated_by: string
  updated_at: Timestamp
}

export interface SessionAttachmentContentsTable {
  tenant_id: string
  attachment_id: string
  content: Buffer
}

export interface Database {
  tenants: TenantsTable
  members: MembersTable
  api_tokens: ApiTokensTable
  projects: ProjectsTable
  phases: PhasesTable
  phase_dependencies: PhaseDependenciesTable
  tasks: TasksTable
  task_dependencies: TaskDependenciesTable
  criteria: CriteriaTable
  links: LinksTable
  plan_events: PlanEventsTable
  idempotency_keys: IdempotencyKeysTable
  machines: MachinesTable
  compute_pools: ComputePoolsTable
  compute_events: ComputeEventsTable
  machine_usage: MachineUsageTable
  pairing_codes: PairingCodesTable
  job_types: JobTypesTable
  jobs: JobsTable
  job_files: JobFilesTable
  project_blueprints: ProjectBlueprintsTable
  project_modules: ProjectModulesTable
  queues: QueuesTable
  schedules: SchedulesTable
  services: ServicesTable
  queue_job_types: QueueJobTypesTable
  job_batches: JobBatchesTable
  job_dependencies: JobDependenciesTable
  gates: GatesTable
  flows: FlowsTable
  flow_plans: FlowPlansTable
  flow_runs: FlowRunsTable
  flow_node_runs: FlowNodeRunsTable
  convention_sets: ConventionSetsTable
  convention_checks: ConventionChecksTable
  member_prefs: MemberPrefsTable
  run_feedback: RunFeedbackTable
  sessions: SessionsTable
  session_instructions: SessionInstructionsTable
  session_turns: SessionTurnsTable
  session_attaches: SessionAttachesTable
  runs: RunsTable
  learned_needs: LearnedNeedsTable
  run_steps: RunStepsTable
  run_delays: RunDelaysTable
  log_segments: LogSegmentsTable
  run_results: RunResultsTable
  agent_events: AgentEventsTable
  agent_budgets: AgentBudgetsTable
  model_batches: ModelBatchesTable
  kek_data_keys: KekDataKeysTable
  secrets: SecretsTable
  secret_grants: SecretGrantsTable
  secret_uses: SecretUsesTable
  hub_tokens: HubTokensTable
  hub_calls: HubCallsTable
  providers: ProvidersTable
  webhook_deliveries: WebhookDeliveriesTable
  webhook_status: WebhookStatusTable
  vcs_installations: VcsInstallationsTable
  vcs_repos: VcsReposTable
  pull_requests: PullRequestsTable
  triggers: TriggersTable
  trigger_fires: TriggerFiresTable
  checkouts: CheckoutsTable
  experiment_datasets: ExperimentDatasetsTable
  experiment_cases: ExperimentCasesTable
  experiments: ExperimentsTable
  experiment_results: ExperimentResultsTable
  workspaces: WorkspacesTable
  push_subscriptions: PushSubscriptionsTable
  alerts: AlertsTable
  agent_proposals: AgentProposalsTable
  notification_reads: NotificationReadsTable
  pull_request_review_posts: PullRequestReviewPostsTable
  pull_request_review_settings: PullRequestReviewSettingsTable
  artifacts: ArtifactsTable
  visual_targets: VisualTargetsTable
  visual_baselines: VisualBaselinesTable
  task_plans: TaskPlansTable
  task_attachments: TaskAttachmentsTable
  task_attachment_contents: TaskAttachmentContentsTable
  session_attachments: SessionAttachmentsTable
  session_attachment_contents: SessionAttachmentContentsTable
  session_defaults: SessionDefaultsTable
  delivery_goals: DeliveryGoalsTable
  work_slots: WorkSlotsTable
  work_slot_settings: WorkSlotSettingsTable
  imported_history: ImportedHistoryTable
  speech_usage: SpeechUsageTable
  measurements: MeasurementsTable
  patrol_versions: PatrolVersionsTable
  patrols: PatrolsTable
  review_comments: ReviewCommentsTable
  tenant_limits: TenantLimitsTable
  tenant_usage_daily: TenantUsageDailyTable
}

// Per-tenant limits and daily usage (0076_tenant_limits.ts; keys in tenancy/limits.ts).
export interface TenantLimitsTable {
  id: Generated<string>
  tenant_id: string
  key: string
  max: Int8
  set_at: Generated<Date>
}

export interface TenantUsageDailyTable {
  id: Generated<string>
  tenant_id: string
  day: ColumnType<string, string, string>
  runs: Generated<number>
  run_seconds: Generated<string>
  machine_minutes: Generated<string>
  log_bytes: Generated<string>
  storage_bytes: Generated<string>
  tokens_in: Generated<string>
  tokens_out: Generated<string>
  cost_usd: Generated<string>
}

export type Member = Selectable<MembersTable>

export type AlertSeverity = 'high' | 'low'
export type AlertNotify =
  | 'baseline'
  | 'digest'
  | 'pushed'
  | 'summary'
  | 'event'
  | 'muted'
  | 'capped'
  | 'failed'
  | 'quiet'

export interface AlertsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  rule: string
  key: string
  severity: AlertSeverity
  title: string
  body: string | null
  url: string | null
  opened_at: Generated<Date>
  seen_at: Generated<Date>
  resolved_at: NullableTimestamp
  notify: AlertNotify | null
  notified_at: NullableTimestamp
}

export type ProposalKind = 'note' | 'definition'
export type ProposalStatus = 'open' | 'applied' | 'dismissed'

export interface AgentProposalsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  kind: ProposalKind
  title: string
  body: Json
  agent: string
  created_by: string
  run_id: string | null
  flow_run_id: string | null
  created_at: Generated<Date>
  status: Generated<ProposalStatus>
  decided_by: string | null
  decided_at: NullableTimestamp
  decision: string | null
}

// Agent experiments (0086, experiments/service.ts).
export interface ExperimentDatasetsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  key: string
  version: number
  created_by: string
  created_at: Generated<Date>
}

export interface ExperimentCasesTable {
  id: Generated<string>
  tenant_id: string
  dataset_id: string
  task_key: string
  repo: string
  base_ref: string
  reference_sha: string
  // Record<string, string>: the prompt input the case's runs get.
  input: Json
}

export type ExperimentState = 'queued' | 'running' | 'done' | 'cancelled'
export type ExperimentVerdict = 'passed' | 'scored' | 'failed'
export type ExperimentArm = 'baseline' | 'candidate'
export type ExperimentStep = 'checkout' | 'agent' | 'score' | 'discard' | 'done' | 'failed' | 'cancelled'

export interface ExperimentsTable {
  id: Generated<string>
  tenant_id: string
  project_id: string
  dataset_id: string
  job_type: string
  // AgentDef of each arm (engines/agent-runtime/contract.ts).
  baseline: Json
  candidate: Json
  candidate_hash: string
  // Thresholds (experiments/file.ts); null: score only.
  thresholds: NullableJson
  budget_usd: ColumnType<string, string | number, string | number>
  machine_id: string
  workdir: string
  // GateFile (gates/file.ts) the arms are scored with.
  gate: Json
  review_job_type: string | null
  state: Generated<ExperimentState>
  verdict: ColumnType<ExperimentVerdict | null, ExperimentVerdict | null | undefined, ExperimentVerdict | null>
  verdict_reason: string | null
  // ArmSummary per arm (experiments/file.ts), written with the verdict.
  summary: NullableJson
  created_by: string
  created_at: Generated<Date>
  started_at: NullableTimestamp
  finished_at: NullableTimestamp
}

export interface ExperimentResultsTable {
  id: Generated<string>
  tenant_id: string
  experiment_id: string
  case_id: string
  arm: ExperimentArm
  step: Generated<ExperimentStep>
  attempts: Generated<number>
  path: string
  checkout_job_id: string | null
  agent_job_id: string | null
  discard_job_id: string | null
  review_job_id: string | null
  run_id: string | null
  gate_run_id: string | null
  review_run_id: string | null
  ci_green: boolean | null
  pr_opened: boolean | null
  // { blocker, major, minor } the review reported; null without a review.
  findings: NullableJson
  tokens_in: NullableInt8
  tokens_out: NullableInt8
  cost_usd: NullableNumeric
  wall_s: number | null
  reason: string | null
}
