import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { type ParseArgsOptionsConfig, parseArgs } from 'node:util'
import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { DEFAULT_CANDIDATE_GLOBS, findCandidates } from '../conventions/candidates.ts'
import { checkChange, driftViolations, keptViolations, ruleCounts } from '../conventions/check.ts'
import type { VersionDiff } from '../conventions/diff-versions.ts'
import { inspectEvidence, verifyEvidence } from '../conventions/evidence.ts'
import {
  type ConventionsDef,
  ConventionsFile,
  findConventionsIssue,
  globIssue,
  targetPathIssue,
  withDefaults,
} from '../conventions/file.ts'
import { applyBlock, type Drift, driftOf, readBlock, removeBlock, renderBlocks } from '../conventions/render.ts'
import type { ConventionIndicators } from '../conventions/results.ts'
import { parseUnifiedDiff } from '../conventions/unified-diff.ts'
import type { BudgetView } from '../engines/agent-runtime/budgets.ts'
import type { BrowserPoolView } from '../engines/browser/pool.ts'
import type { HubCallView } from '../engines/hub/calls.ts'
import { HUB_TOKEN_VAR } from '../engines/hub/contract.ts'
import type { ProviderView } from '../engines/hub/settings.ts'
import type { ArtifactView } from '../engines/storage/artifacts.ts'
import type {
  AppView,
  DeliveryView,
  PullRequestView,
  RepoView,
  WebhookStatusView,
} from '../engines/webhooks/service.ts'
import { parseTriggerFile, type TriggerView } from '../engines/webhooks/triggers.ts'
import { withHealth } from '../environments/devlanes.ts'
import type { RunEnvironment } from '../environments/index.ts'
import { exitCodeFor } from '../errors/codes.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import type { ArmSummary } from '../experiments/file.ts'
import type { DatasetView, ExperimentSummaryView, ExperimentView } from '../experiments/service.ts'
import { parseFlowFile } from '../flows/document.ts'
import { normalizeCwd, parseGateFile } from '../gates/file.ts'
import type { CheckIndicatorRow, GateIndicatorRow } from '../gates/indicators.ts'
import { parseJobTypeFile } from '../job-types/file.ts'
import { parseBatchFile } from '../jobs/batch-file.ts'
import { SKIPPED_EXIT } from '../machines/worktree-remove.ts'
import { removeWithLane, SWEEP_OPT_IN, sweepWorktrees } from '../machines/worktree-sweep.ts'
import { restrictToOwner } from '../owner-only.ts'
import {
  DEFAULT_GROW_BY,
  DEFAULT_MAX_DISPATCHES,
  DEFAULT_MAX_FINDINGS,
  DEFAULT_PATROL_FLOW,
  holdsInForce,
  type PatrolDocument,
  parsePatrolFile,
} from '../patrols/document.ts'
import type { ImportResult } from '../planning/import.ts'
import type { EventView, PlanView } from '../planning/view.ts'
import type { Capture, CaptureJob } from '../providers/playwright/capture.ts'
import type { ImprovementReport } from '../runs/improvement.ts'
import type { IndicatorRow } from '../runs/indicators.ts'
import type { RunView } from '../runs/view.ts'
import type { Unplaced } from '../scheduler/placeable.ts'
import { readTranscriptTail, scanCommands, type Telemetry, transcriptTelemetry } from '../sessions/telemetry.ts'
import { lastAnswer, MAX_TURN_TEXT } from '../sessions/turns.ts'
import { SLOT_VERBS, type SlotsView, type SlotVerb } from '../slots/contract.ts'
import { runVerb, type SlotJob } from '../slots/machine.ts'
import { parseVisualFile, specLine, targetUrl, visualTargets } from '../visual/file.ts'
import type { BaselineView, CheckView, TargetView } from '../visual/service.ts'
import { failYamlIssue, parseYamlFile } from '../yaml-file.ts'
import {
  type AgentOutput,
  BODY_BUDGET,
  type ConventionsVersionJson,
  conventionsCheckShow,
  conventionsDiffShow,
  conventionsIndicatorsShow,
  conventionsShow,
  fitBody,
  fmt,
  type GateJson,
  gateShow,
  improvementShow,
  type MeasurementJson,
  measurementShow,
  planShow,
  renderAgent,
  shellArg,
  withSummary,
} from './output.ts'

// `devrounds`: the agent CLI. It talks only to the control plane's HTTP API (imports here are types and pure
// modules, never the DB layer), and prints every result in agent output mode (see output.ts).

export type CliConfig = { url: string; token: string; project: string }

export function defaultConfigPath(): string {
  return join(homedir(), '.devrounds', 'config.json')
}

// Config problems send the agent to login, never print a token: the placeholders are filled by a human.
const LOGIN_NEXT = 'devrounds login --url <url> --token <token> --project <key>'

// A DevRoundsError whose fix is `devrounds login` (missing or broken config).
class LoginNeeded extends DevRoundsError {}

const ENV = { url: 'DEVROUNDS_URL', token: 'DEVROUNDS_TOKEN', project: 'DEVROUNDS_PROJECT' } as const

// Env vars override the file field by field; the file is read only when the env leaves a field unset, so agents
// running with all three variables never depend on it.
async function loadCliConfig(env: NodeJS.ProcessEnv, path: string, project?: string): Promise<CliConfig> {
  // --project wins over the env and the file for this invocation only. An empty one would fall back to the file below.
  if (project === '') fail('DR101', { path: '--project', reason: 'must not be empty' })
  const fromEnv = { url: env[ENV.url], token: env[ENV.token], project: project ?? env[ENV.project] }
  let file: Partial<CliConfig> = {}
  if (!fromEnv.url || !fromEnv.token || !fromEnv.project) {
    const text = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '{}'
      throw err
    })
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new LoginNeeded('DR101', { path, reason: 'is not valid JSON; run devrounds login again' })
    }
    // `null`, a list or a bare value parse fine but hold no fields to read.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new LoginNeeded('DR502', { reason: `${path} must hold a JSON object` })
    }
    file = parsed as Partial<CliConfig>
  }
  const pick = (field: keyof CliConfig): string => {
    const value = fromEnv[field] || file[field]
    if (typeof value !== 'string' || value === '') {
      throw new LoginNeeded('DR101', { path: field, reason: `is not set; run devrounds login or set ${ENV[field]}` })
    }
    return value
  }
  return { url: pick('url').replace(/\/+$/, ''), token: pick('token'), project: pick('project') }
}

// What the server answered with an error body, or no usable answer at all.
class ApiError extends Error {
  code: string
  text: string
  hint: string
  data: Record<string, unknown>

  constructor(code: string, text: string, hint: string, data: Record<string, unknown> = {}) {
    super(`${code} ${text}`)
    this.code = code
    this.text = text
    this.hint = hint
    this.data = data
  }
}

// No answer from the control plane: exit 4, with the next step depending on whether a mutation may have landed.
class Unreachable extends Error {
  next: string
  // A mutation may have committed before the answer was lost (timeout, dropped connection); only then is a retry safe.
  maybeLanded: boolean

  constructor(message: string, next: string, maybeLanded = false) {
    super(message)
    this.next = next
    this.maybeLanded = maybeLanded
  }
}

const START_SERVER_NEXT = 'start the control plane (node control-plane/src/main.ts serve)'
export const DEFAULT_TIMEOUT_MS = 30_000
// How long a command that waits out a restart keeps asking a refused port: a restarted control plane listens again
// in under half a minute, and one still down after this is down.
const RESTART_WAIT_MS = 60_000
const RESTART_POLL_MS = 1_000

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Clock = { now: () => number; sleep: (ms: number) => Promise<void> }

type Api = {
  get<T>(path: string, query?: Record<string, string | undefined>): Promise<T>
  getText(path: string): Promise<string>
  // A binary answer as it came (an attachment).
  getBytes(path: string): Promise<Buffer>
  // The same with the file name the answer's content-disposition gives (null without one).
  getFile(path: string): Promise<{ bytes: Buffer; name: string | null }>
  // Every mutation sends a random Idempotency-Key, one per invocation: running the command again is a new request.
  // A timeout or dropped connection is retried once with the same key, so the server replays instead of applying twice;
  // `retry: false` is for routes exempt from Idempotency-Key, where a second send could apply twice.
  send<T>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    contentType?: string,
    options?: { retry?: boolean },
  ): Promise<T>
  // The control plane URL, for next steps run elsewhere (the executor's pair command).
  url: string
  // The same client on paths under `/api/machines` instead of the configured project.
  machines(): Api
  // The same client on paths under `/api/secrets` (the tenant's vault).
  secrets(): Api
  // Under `/api/providers` (the tenant's hub providers) and `/api/hub` (the audit of hub calls).
  providers(): Api
  hub(): Api
  // Under `/api/blueprints` (the catalog and the write that starts a project from one).
  blueprints(): Api
  // Under `/api/modules` (the modules a project has, and proposing one more).
  modules(): Api
  // Under `/api` itself: the tenant's webhook intake (`/webhooks`) and code host state (`/vcs`).
  tenant(): Api
  // The configured project's key (--project overrides it).
  project: string
}

// With `restart`, a refused connection is asked again until RESTART_WAIT_MS passes: it proves the request never
// arrived, so sending it again is safe for a mutation too.
function apiFor(config: CliConfig, timeoutMs: number, scope?: string, restart?: Clock): Api {
  const base = `${config.url}/api${scope ?? `/projects/${encodeURIComponent(config.project)}`}`
  const call = async (path: string, init: RequestInit & { headers?: Record<string, string> }): Promise<Response> => {
    let res: Response
    const giveUpAt = restart && restart.now() + RESTART_WAIT_MS
    for (;;) {
      try {
        res = await fetch(`${base}${path}`, {
          ...init,
          headers: { authorization: `Bearer ${config.token}`, ...init.headers },
          signal: AbortSignal.timeout(timeoutMs),
        })
        break
      } catch (err) {
        const e = err as Error & { cause?: { code?: string; message?: string } }
        const reason =
          e.name === 'TimeoutError' ? `no answer in ${timeoutMs} ms` : (e.cause?.code ?? e.cause?.message ?? e.message)
        if (restart && giveUpAt && e.cause?.code === 'ECONNREFUSED' && restart.now() < giveUpAt) {
          await restart.sleep(RESTART_POLL_MS)
          continue
        }
        // Only a refused connection proves the request never arrived. After a timeout or a dropped connection a
        // mutation may have committed, and running it again would apply it twice: check the events first.
        if (init.method !== 'GET' && e.cause?.code !== 'ECONNREFUSED') {
          throw new Unreachable(
            `control plane at ${config.url} did not answer (${reason}); outcome unknown`,
            'devrounds events',
            true,
          )
        }
        throw new Unreachable(`control plane unreachable at ${config.url}: ${reason}`, START_SERVER_NEXT)
      }
    }
    if (res.ok) return res
    const text = await res.text()
    let body: { code?: unknown; text?: unknown; hint?: unknown; data?: Record<string, unknown> } = {}
    try {
      body = JSON.parse(text)
    } catch {
      // Not the control plane answering (a proxy, another service on the port): handled below.
    }
    // A body with a code but no words (an older or foreign server) must not print "undefined".
    if (typeof body.code === 'string') {
      throw new ApiError(
        body.code,
        typeof body.text === 'string' ? body.text : 'The control plane answered with an error and no text.',
        typeof body.hint === 'string' ? body.hint : `Check that ${config.url} is the DevRounds control plane.`,
        body.data ?? {},
      )
    }
    throw new ApiError(
      'DR501',
      `HTTP ${res.status} from ${config.url} without an error code.`,
      `Check that ${config.url} is the DevRounds control plane.`,
    )
  }
  return {
    async get(path, query = {}) {
      const params = new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => e[1] !== undefined))
      const qs = params.size > 0 ? `?${params}` : ''
      return (await call(`${path}${qs}`, { method: 'GET' })).json()
    },
    async getText(path) {
      return (await call(path, { method: 'GET' })).text()
    },
    async getBytes(path) {
      return Buffer.from(await (await call(path, { method: 'GET' })).arrayBuffer())
    },
    async getFile(path) {
      const res = await call(path, { method: 'GET' })
      const named = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get('content-disposition') ?? '')
      return { bytes: Buffer.from(await res.arrayBuffer()), name: named ? decodeURIComponent(named[1]) : null }
    },
    async send(method, path, body, contentType = 'application/json', options = {}) {
      const headers: Record<string, string> = { 'idempotency-key': randomUUID() }
      if (body !== undefined) headers['content-type'] = contentType
      const payload = body === undefined || typeof body === 'string' ? body : JSON.stringify(body)
      const init = { method, headers, body: payload }
      try {
        return (await call(path, init)).json()
      } catch (err) {
        if (!(err instanceof Unreachable) || !err.maybeLanded || options.retry === false) throw err
        // Same method, path, body and key: if the first request committed, the server answers with the stored response.
        return (await call(path, init)).json()
      }
    },
    url: config.url,
    machines: () => apiFor(config, timeoutMs, '/machines', restart),
    secrets: () => apiFor(config, timeoutMs, '/secrets', restart),
    providers: () => apiFor(config, timeoutMs, '/providers', restart),
    blueprints: () => apiFor(config, timeoutMs, '/blueprints', restart),
    modules: () => apiFor(config, timeoutMs, '/modules', restart),
    hub: () => apiFor(config, timeoutMs, '/hub', restart),
    tenant: () => apiFor(config, timeoutMs, '', restart),
    project: config.project,
  }
}

type Values = Record<string, string | boolean | string[] | undefined>
type Invocation = { args: string[]; values: Values; cursor: number }
// `progress` gets the lines a wait prints while it lasts (the bin writes them to stderr, so stdout stays the agent
// output); `now` is the clock that spaces them.
type Deps = {
  env: NodeJS.ProcessEnv
  configPath: string
  timeoutMs?: number
  progress?: (line: string) => void
  now?: () => number
  // Where `secret set --from-stdin` reads the value (process.stdin by default).
  stdin?: NodeJS.ReadableStream
  // How `vcs login` and a wait for a restarting control plane pause (setTimeout by default); tests pass their own.
  sleep?: (ms: number) => Promise<void>
  // How `visual check` takes its pictures (the pinned browser by default); tests pass synthetic ones.
  capture?: (jobs: CaptureJob[], repo: string) => Promise<Capture>
}
// `nextFor` gets the index one past the last body line printed, for a next step that depends on what was shown.
// `exitCode` is for a command that completes its output but failed part of its work (default 0).
type Result = AgentOutput & { nextFor?: (shownEnd: number) => string; raw?: string; exitCode?: number }

type Spec = {
  path: string[]
  usage: string
  args: number // most positionals accepted; missing ones are checked when the command runs
  // Inside a run (DEVROUNDS_RUN_ID) the command waits for a control plane that is restarting instead of failing it.
  waitsForRestart?: true
  // Reads only: --cursor re-runs the command to show the next page, which must not mutate anything again.
  pages?: true
  options: ParseArgsOptionsConfig
  // Login runs without a saved config; everything else gets an API client.
  run: (inv: Invocation, connect: () => Promise<Api>, deps: Deps) => Promise<Result>
}

const str = { type: 'string' } as const
const many = { type: 'string', multiple: true } as const

function arg(inv: Invocation, index: number, name: string): string {
  return inv.args[index] ?? fail('DR101', { path: name, reason: 'is required' })
}

function text(inv: Invocation, name: string): string | undefined {
  const value = inv.values[name]
  return typeof value === 'string' ? value : undefined
}

function list(inv: Invocation, name: string): string[] | undefined {
  const value = inv.values[name]
  return Array.isArray(value) ? value : undefined
}

// Repeated `--<name> KEY=value` options as one record; the value may hold `=`.
function pairs(inv: Invocation, name: string): Record<string, string> | undefined {
  const given = list(inv, name)
  return (
    given &&
    Object.fromEntries(
      given.map((pair) => {
        const at = pair.indexOf('=')
        if (at === -1) fail('DR101', { path: `--${name}`, reason: `${pair} is not KEY=value` })
        return [pair.slice(0, at), pair.slice(at + 1)]
      }),
    )
  )
}

// The `--file <path in run>=<local file>` options as the run's files; the control plane checks the paths and sizes.
async function runFiles(given: Record<string, string> | undefined): Promise<{ path: string; content_b64: string }[]> {
  return Promise.all(
    Object.entries(given ?? {}).map(async ([path, local]) => ({
      path,
      content_b64: (
        await readFile(local).catch((err: NodeJS.ErrnoException) =>
          fail('DR101', { path: `--file ${path}`, reason: `${local} cannot be read (${err.code ?? err.message})` }),
        )
      ).toString('base64'),
    })),
  )
}

// A dollar amount for a budget cap; `none` removes the cap.
function usd(inv: Invocation, name: string): number | null {
  const value = text(inv, name)
  if (value === undefined || value === 'none') return null
  const n = Number(value)
  if (value.trim() === '' || !Number.isFinite(n) || n <= 0) fail('DR101', { path: `--${name}`, reason: 'must be > 0' })
  return n
}

function integer(inv: Invocation, name: string, min: number): number | undefined {
  const value = text(inv, name)
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value) || Number(value) < min)
    fail('DR101', { path: `--${name}`, reason: `must be an integer >= ${min}` })
  return Number(value)
}

function hours(value: string | undefined): number | null | undefined {
  if (value === undefined || value === 'none') return value === 'none' ? null : undefined
  const n = Number(value)
  if (value.trim() === '' || !Number.isFinite(n) || n < 0)
    fail('DR101', { path: '--estimate', reason: 'must be hours >= 0' })
  return n
}

// `none` clears an optional field on edit; the API takes null for that.
const orNull = (value: string | undefined) => (value === 'none' ? null : value)

function yesNo(inv: Invocation, name: string): boolean | undefined {
  const value = text(inv, name)
  if (value === undefined) return undefined
  if (value !== 'yes' && value !== 'no') fail('DR101', { path: `--${name}`, reason: 'must be yes or no' })
  return value === 'yes'
}

type Mutation = { eventId: string; delivered?: string | null; openCriteria?: number }

function done(summary: string, result: Mutation, next = 'devrounds plan show'): Result {
  const body = [fmt`${summary} (event ${result.eventId})`]
  if (result.delivered) body.push(`phase ${result.delivered} delivered`)
  return { failures: [], body, next }
}

const path = (...parts: string[]) => `/${parts.map(encodeURIComponent).join('/')}`

// The file `experiment checkout` leaves in each checkout; `experiment discard` removes only a folder that has it.
const EXPERIMENT_MARKER = '.devrounds-experiment'

// git in `cwd`, its stdout; a non-zero exit is DR101 with git's own words.
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((done, failed) =>
    execFile('git', args, { cwd, windowsHide: true, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      err === null
        ? done(stdout)
        : failed(new DevRoundsError('DR101', { path: `git ${args[0]}`, reason: stderr.trim() || err.message })),
    ),
  )
}

const datasetLines = (d: DatasetView) =>
  d.cases.map(
    (c) => fmt`${c.task}: ${c.repo} · base ${c.baseRef.slice(0, 12)} · reference ${c.referenceSha.slice(0, 12)}`,
  )

// Criteria and links target a task or a phase; the plan says which one a key names.
async function target(
  api: Api,
  key: string,
): Promise<{ plan: PlanView; body: { taskKey?: string; phaseKey?: string } }> {
  const plan = await api.get<PlanView>('/plan')
  return { plan, body: plan.phases.some((p) => p.key === key) ? { phaseKey: key } : { taskKey: key } }
}

function taskTransition(verb: string, to: string, next?: (key: string, result: Mutation) => string): Spec {
  return {
    path: ['task', verb],
    usage: `task ${verb} <task> [--reason <text>]`,
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const result = await api.send<Mutation>('POST', path('tasks', key, 'transition'), {
        to,
        reason: text(inv, 'reason'),
      })
      return done(`${key} ${to}`, result, next?.(shellArg(key), result))
    },
  }
}

// `task new` and `task from-issue`: one route (POST /work-tasks), with the issue's link or without.
function workTask(verb: 'new' | 'from-issue', usage: string): Spec {
  const issue = verb === 'from-issue'
  return {
    path: ['task', verb],
    usage,
    args: 0,
    // --item-kind (bug, idea, ...) because --kind is the issue link's kind.
    options: { title: str, description: str, criterion: many, 'item-kind': str, ...(issue && { kind: str, ref: str }) },
    run: async (inv, connect) => {
      const api = await connect()
      const link = issue
        ? {
            kind: text(inv, 'kind') ?? fail('DR101', { path: '--kind', reason: 'is required' }),
            ref: text(inv, 'ref') ?? fail('DR101', { path: '--ref', reason: 'is required' }),
          }
        : undefined
      const result = await api.send<{ key: string; created: boolean; eventId: string | null }>('POST', '/work-tasks', {
        title: text(inv, 'title') ?? fail('DR101', { path: '--title', reason: 'is required' }),
        description: text(inv, 'description'),
        criteria: list(inv, 'criterion'),
        link,
        itemKind: text(inv, 'item-kind'),
      })
      const of = link ? fmt` (${link.kind} ${link.ref})` : ''
      // An already open task may be started already, so only a new one points at `task start`.
      return result.created
        ? {
            failures: [],
            body: [fmt`opened ${result.key} ${text(inv, 'title')}${of}`],
            next: `devrounds task start ${shellArg(result.key)}`,
          }
        : { failures: [], body: [fmt`already open ${result.key}${of}`], next: 'devrounds plan show' }
    },
  }
}

function dependency(scope: 'phase' | 'task', verb: 'add' | 'rm'): Spec {
  const prefix = scope === 'phase' ? ['phase', 'dep'] : ['dep']
  return {
    path: [...prefix, verb],
    usage: `${prefix.join(' ')} ${verb} <${scope}> --blocked-by <${scope}> [--reason <text>]`,
    args: 1,
    options: { 'blocked-by': str, reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, `<${scope}>`)
      const blockedByKey = text(inv, 'blocked-by') ?? fail('DR101', { path: '--blocked-by', reason: 'is required' })
      const result = await api.send<Mutation>(
        verb === 'add' ? 'POST' : 'DELETE',
        path(`${scope}s`, key, 'dependencies'),
        {
          blockedByKey,
          reason: text(inv, 'reason'),
        },
      )
      return done(`${key} ${verb === 'add' ? 'blocked by' : 'no longer blocked by'} ${blockedByKey}`, result)
    },
  }
}

// The criterion of every task the improvement report opens: the agent working it says why it happened or fixes it.
// planning/findings.ts FINDING_CRITERION is the same text, for the findings a patrol opens; the CLI does not load it.
const FINDING_CRITERION = 'explained or fixed, with evidence'

// The criterion of a task `conventions verify --open-tasks` opens: the repo holds the evidence again, or a new version
// says what the rule rests on now.
const EVIDENCE_CRITERION = 'evidence restored or rule changed, with evidence'

// --cwd of the commands that read a worktree (conventions propose, verify, check, render): required, and a directory,
// so a typo fails instead of reading nothing (or, for render, creating a new tree). `absolute` for render, as in
// `gate run`; check stays relative-friendly since its job type runs it with `--cwd .`.
async function repoDir(inv: Invocation, absolute = false): Promise<string> {
  const cwd = text(inv, 'cwd') ?? fail('DR101', { path: '--cwd', reason: 'is required' })
  if (absolute && !isAbsolute(cwd)) fail('DR101', { path: '--cwd', reason: 'must be an absolute path' })
  const isDir = await stat(cwd).then(
    (s) => s.isDirectory(),
    () => false,
  )
  if (!isDir) fail('DR101', { path: '--cwd', reason: `${cwd} is not a directory` })
  // Resolved, so what it prints (a finding's description, the next command) names the worktree and not `.`.
  return resolve(cwd)
}

const IMPORT_SAMPLE = 20

// `moved` lines `conventions verify` prints at most.
const MOVED_SHOWN = 20

// A run as JSON: its dates arrive as ISO strings.
type RunJson = Omit<RunView, 'timeline' | 'steps' | 'delays'> & {
  timeline: Record<keyof RunView['timeline'], string | null>
  steps: { step: number; name: string; startedAt: string; finishedAt: string | null; outcome: string | null }[]
  delays: { at: string; reason: string; needBytes: number; availableBytes: number | null; position: number }[]
  // From `GET /runs/:id` (api/run-routes.ts): why a queued run has no machine able to take it.
  unplaced?: Unplaced | null
}

// engines/agent-runtime/budgets.ts BudgetView.
type BudgetJson = BudgetView

function budgetLine(b: BudgetJson): string {
  const cap = (value: number | null, unit: (n: number) => string) => (value === null ? 'none' : unit(value))
  const dollars = (n: number) => `$${n}`
  return fmt`${b.subject.kind === 'job_type' ? 'job type' : 'member'} ${b.subject.key}${b.held ? ' held' : ''}${b.overBudget ? ' over budget' : ''} · per day ${cap(b.usdPerDay, dollars)} / ${cap(b.tokensPerDay, String)} tokens · per run ${cap(b.usdPerRun, dollars)} · today ${dollars(b.today.usd)} / ${b.today.tokens} tokens`
}

// GET /api/usage (tenancy/usage.ts Usage).
type TenantUsageJson = {
  day: string
  runs: number
  run_seconds: number
  machine_minutes: number
  log_bytes: string
  storage_bytes: string
  tokens_in: string
  tokens_out: string
  cost_usd: string
  limits: Record<
    | 'api_requests_per_min'
    | 'queued_jobs'
    | 'machines'
    | 'log_bytes_per_day'
    | 'storage_bytes'
    | 'machine_minutes_per_day'
    | 'pool_machines',
    string
  >
}

// The limits that the daily usage measures; requests, queued jobs and machines are counted live, so `usage` skips them.
const DAILY_LIMIT_KEYS = new Set(['log_bytes_per_day', 'storage_bytes', 'machine_minutes_per_day'])

function usedOf(usage: TenantUsageJson, key: string): bigint {
  if (key === 'log_bytes_per_day') return BigInt(usage.log_bytes)
  if (key === 'storage_bytes') return BigInt(usage.storage_bytes)
  if (key === 'machine_minutes_per_day') return BigInt(usage.machine_minutes)
  return 0n
}

// GET /runs/:id/logs (runs/log-store.ts LogPage, with the cursor as a number).
type LogPageJson = { lines: { seq: number; text: string }[]; nextCursor: number | null; trimmed: boolean }

// `run logs --out`: every page through the same route, one line per log line (the lines carry no newline), written
// raw: unlike the printed page, nothing is escaped or cut. The directory is checked first so a typo costs no requests.
async function writeWholeLog(api: Api, id: string, out: string, first: string | undefined): Promise<Result> {
  const dir = dirname(out)
  const isDir = await stat(dir).then(
    (s) => s.isDirectory(),
    () => false,
  )
  if (!isDir) {
    fail('DR101', { path: '--out', reason: `directory ${dir} does not exist` })
  }
  const chunks: string[] = []
  let cursor = first
  for (;;) {
    const page = await api.get<LogPageJson>(path('runs', id, 'logs'), { cursor })
    for (const line of page.lines) chunks.push(`${line.text}\n`)
    if (page.nextCursor === null) break
    // A cursor that does not move would loop forever.
    if (String(page.nextCursor) === cursor) fail('DR501', {})
    cursor = String(page.nextCursor)
  }
  const bytes = Buffer.from(chunks.join(''))
  await writeFile(out, bytes)
  return { failures: [], body: [`wrote ${bytes.length} bytes to ${out}`], next: `devrounds run show ${shellArg(id)}` }
}

const TERMINAL_RUN = ['finished', 'failed', 'stopped', 'orphaned', 'skipped']
// Below the client's 30 s timeout, so a long wait is several requests that each answer in time.
const RUN_WAIT_S = 25

// A gate ends when its last check does; `gate run` waits for a busy worktree at most this long unless told otherwise.
const GATE_LOCK_WAIT_S = 900
const GATE_WAIT_S = RUN_WAIT_S

// A wait prints why its run is not placed at most this often: a run queued for an hour says so again, without a line
// per answer.
const UNPLACED_LINE_MS = 30_000

function unplacedText(u: Unplaced): string {
  switch (u.reason) {
    case 'no_machine':
      return 'no machine connected'
    case 'machine_offline':
      return fmt`machine ${u.machine} (pinned) is offline`
    case 'budget':
      return 'a daily agent budget is spent (see `devrounds budget list`)'
    case 'queue_paused':
      return fmt`queue ${u.queue} is paused (\`devrounds queue resume ${u.queue}\`)`
    case 'dispatch_paused':
      return "the project's dispatch is paused (the web's Fluxo screen resumes it)"
    case 'isolation':
      return fmt`no connected machine runs isolation ${u.mode} (\`devrounds machine list\`; container needs Linux with Podman)`
    case 'memory':
      return fmt`needs ${mib(u.needBytes)}, above the ${mib(Math.max(u.freeBytes, 0))} free on ${u.machine}`
    case 'provisioning':
      return fmt`a machine of pool ${u.pool} is on its way`
    case 'compute_budget':
      return u.cause === 'disabled'
        ? fmt`pool ${u.pool} is disabled (\`devrounds pool set ${u.pool} --enabled yes\`)`
        : u.cause === 'pool_limit'
          ? fmt`pool ${u.pool} may start no machine: the tenant's pool_machines limit is reached`
          : fmt`pool ${u.pool} spent its machine minutes for today`
    default:
      // A reason of a newer control plane.
      return String((u as { reason: unknown }).reason)
  }
}

// Called with each answer of a wait; prints `not placed: <why>` when there is a reason and the last line is at least
// UNPLACED_LINE_MS old.
function unplacedReporter(deps: Deps): (why: string | null) => void {
  const now = deps.now ?? Date.now
  let last: number | undefined
  return (why) => {
    if (why === null || deps.progress === undefined) return
    const at = now()
    if (last !== undefined && at - last < UNPLACED_LINE_MS) return
    last = at
    deps.progress(`not placed: ${why}`)
  }
}

async function waitGate(api: Api, first: GateJson, wait: boolean, deps: Deps): Promise<GateJson> {
  const report = unplacedReporter(deps)
  let gate = first
  while (wait && gate.state === 'running') {
    const blocked = gate.checks.find((check) => check.unplaced)
    report(blocked?.unplaced ? fmt`check ${blocked.ref}: ${unplacedText(blocked.unplaced)}` : null)
    gate = await api.get<GateJson>(path('gates', gate.id), { wait: String(GATE_WAIT_S) })
  }
  return gate
}

// Flows (flows/service.ts views), dates as ISO strings.
// `warnings`: what a run of it would trip on (flows/warnings.ts); a serve older than the CLI answers without them.
type FlowJson = {
  key: string
  version: number
  sha: string
  created: boolean
  warnings?: { path: string; reason: string }[]
}
type FlowSummaryJson = { key: string; version: number; running: number }
type FlowRunJson = {
  id: string
  flow: string
  version: number
  task: string
  sourceKey: string | null
  state: string
  reason: string | null
  // Only in a list row: the node it waits on.
  node?: string | null
  nodes?: {
    node: string
    kind: string
    visit: number
    branch: string | null
    outcome: string | null
    data: Record<string, unknown>
    run: { id: string; state: string } | null
    wakeAt: string | null
    endedAt: string | null
  }[]
}

function flowRunLine(r: FlowRunJson): string {
  const source = r.sourceKey === null ? '' : fmt` · ${r.sourceKey}`
  const node = r.node ?? r.nodes?.find((n) => n.endedAt === null)?.node
  const at = r.state === 'running' && node ? fmt` · at ${node}` : ''
  const why = r.reason === null ? '' : fmt` · ${r.reason}`
  return fmt`${r.id} ${r.flow}@${r.version} ${r.state} · task ${r.task}${source}${at}${why}`
}

// One node visit; a waiting job names its run, a waiting wait its wake time, a park what it asks, a branch node its
// join or race branch.
function flowNodeLine(n: NonNullable<FlowRunJson['nodes']>[number]): string {
  const run = n.run === null ? '' : fmt` · run ${n.run.id} ${n.run.state}`
  const wake = n.endedAt === null && n.wakeAt !== null ? fmt` · wakes ${n.wakeAt}` : ''
  const ask = n.kind === 'park' && n.data.ask_schema ? fmt` · asks ${JSON.stringify(n.data.ask_schema)}` : ''
  const branch = n.branch ? fmt` · branch ${n.branch}` : ''
  return fmt`${n.node}#${n.visit} ${n.kind} ${n.outcome ?? 'waiting'}${branch}${run}${wake}${ask}`
}

// `devrounds triage ...` (planning/triage.ts): what the triager agent reads and writes, and a person's answers and
// promotion from a terminal. The views as the server answers them, dates as ISO strings.
type TriagePlanJson = {
  version: number
  body: string
  questions: string[]
  answers: string[] | null
  writtenBy: string
  writtenByKind: string
  createdAt: string
  answeredBy: string | null
  acceptedBy: string | null
}
type TriageItemJson = {
  task: string
  itemKind: string | null
  triageFlow: boolean
  plans: TriagePlanJson[]
  attachments: { id: string; name: string; mediaType: string; size: number; createdBy: string }[]
  run: { id: string; state: string; reason: string | null } | null
}

// Free text (a plan, a question, an answer) indented under its heading, so no line of it can read as `next:` or a code.
const indented = (text: string) => text.split(/\r?\n/).map((line) => `    ${line}`)

function planLines(p: TriagePlanJson): string[] {
  const state = p.acceptedBy
    ? fmt` · accepted by ${p.acceptedBy}`
    : p.answeredBy
      ? fmt` · answered by ${p.answeredBy}`
      : ''
  const lines = [
    fmt`plan v${p.version} by ${p.writtenBy} (${p.writtenByKind}) at ${p.createdAt}${state}`,
    ...indented(p.body),
  ]
  p.questions.forEach((q, i) => {
    lines.push(fmt`question ${i + 1}:`, ...indented(q))
    const answer = p.answers?.[i]
    if (answer !== undefined) lines.push(fmt`answer ${i + 1}:`, ...indented(answer))
  })
  return lines
}

// The media type `triage attach` sends when --media-type is not given: the few kinds people drop on an item.
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
}
const mediaTypeOf = (file: string) => MEDIA_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'

const triageCommands: Spec[] = [
  {
    path: ['triage', 'show'],
    usage:
      'triage show <task> [--all]   the task, its kind, its newest plan with questions and answers (--all: every\n' +
      '      version), its attachments and its newest triage run; what a triager agent reads before it writes a plan',
    args: 1,
    pages: true,
    options: { all: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const plan = await api.get<PlanView>('/plan')
      const task = [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased].find((t) => t.key === key)
      const item = await api.get<TriageItemJson>(path('tasks', key, 'triage'))
      const plans = inv.values.all === true ? item.plans : item.plans.slice(0, 1)
      const run = item.run
      const body = [
        fmt`${item.task} ${task?.title} · ${task?.state} · kind ${item.itemKind ?? 'none'}`,
        ...(task?.links ?? []).map((l) => fmt`link ${l.kind} ${l.ref}`),
        ...(task?.description ? ['description:', ...indented(task.description)] : []),
        ...item.attachments.map(
          (a) => fmt`attachment ${a.id} ${a.name} · ${a.mediaType} · ${a.size} bytes · by ${a.createdBy}`,
        ),
        run ? fmt`triage run ${run.id} ${run.state}${run.reason ? fmt` · ${run.reason}` : ''}` : 'no triage run',
        ...(plans.length === 0 ? ['no plan yet'] : plans.flatMap(planLines)),
      ]
      const newest = item.plans[0]
      const waiting = newest !== undefined && newest.questions.length > 0 && newest.answers === null
      return {
        failures: [],
        body,
        next:
          newest === undefined
            ? `devrounds triage plan ${shellArg(key)} --body-file <plan.md> [--question <text>]...`
            : waiting
              ? `devrounds triage answer ${shellArg(key)} --version ${newest.version} --answer <text>...`
              : `devrounds triage promote ${shellArg(key)}`,
      }
    },
  },
  {
    path: ['triage', 'plan'],
    usage:
      'triage plan <task> (--body <text> | --body-file <path>) [--question <text>]...\n' +
      '      writes the next version of the task plan with your open questions (at most 20); a person answers them on\n' +
      '      the work board or with triage answer, and the next triage run reads the answers',
    args: 1,
    options: { body: str, 'body-file': str, question: many },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<task>')
      const file = text(inv, 'body-file')
      if ((file === undefined) === (text(inv, 'body') === undefined)) {
        fail('DR101', { path: '--body', reason: 'give exactly one of --body or --body-file' })
      }
      const body = file === undefined ? (text(inv, 'body') as string) : await readFile(file, 'utf8')
      const api = await connect()
      const p = await api.send<TriagePlanJson>('POST', path('tasks', key, 'plans'), {
        body,
        questions: list(inv, 'question'),
      })
      return {
        failures: [],
        body: [fmt`plan v${p.version} of ${key} written with ${p.questions.length} questions`],
        next: `devrounds triage show ${shellArg(key)}`,
      }
    },
  },
  {
    path: ['triage', 'answer'],
    usage:
      'triage answer <task> --version <n> --answer <text>... [--input <name=value>]...\n' +
      '      human members only: one --answer per question of plan version <n> (the newest), in order; starts the next\n' +
      '      triage run with the input of the previous one unless --input is given',
    args: 1,
    options: { version: str, answer: many, input: many },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const version = integer(inv, 'version', 1) ?? fail('DR101', { path: '--version', reason: 'is required' })
      const r = await api.send<{ plan: TriagePlanJson; run: FlowRunJson | null }>(
        'POST',
        path('tasks', key, 'plans', String(version), 'answers'),
        { answers: list(inv, 'answer') ?? [], input: pairs(inv, 'input') },
      )
      return {
        failures: [],
        body: [
          fmt`plan v${r.plan.version} of ${key} answered`,
          r.run ? flowRunLine(r.run) : 'no triage flow in this project: the answers are kept, no triager runs',
        ],
        next: r.run ? `devrounds flow show ${shellArg(r.run.id)}` : `devrounds triage show ${shellArg(key)}`,
      }
    },
  },
  {
    path: ['triage', 'promote'],
    usage:
      'triage promote <task> [--flow <key>] [--input <name=value>]... [--link-kind <kind> --link-ref <ref>]\n' +
      '      human members only: accepts the newest plan and starts the delivery flow (task-to-pr by default) with the\n' +
      '      input of the newest triage run unless --input is given; a flow with requires_link needs the task linked\n' +
      '      (--link-kind and --link-ref add the link first)',
    args: 1,
    options: { flow: str, input: many, 'link-kind': str, 'link-ref': str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const kind = text(inv, 'link-kind')
      const ref = text(inv, 'link-ref')
      if ((kind === undefined) !== (ref === undefined)) {
        fail('DR101', { path: '--link-ref', reason: 'give --link-kind and --link-ref together' })
      }
      const r = await api.send<{ plan: TriagePlanJson | null; run: FlowRunJson }>(
        'POST',
        path('tasks', key, 'promote'),
        { flow: text(inv, 'flow'), input: pairs(inv, 'input'), link: kind === undefined ? undefined : { kind, ref } },
      )
      const started = flowRunResult(r.run)
      return {
        ...started,
        body: [r.plan ? fmt`plan v${r.plan.version} accepted` : 'no plan to accept', ...started.body],
      }
    },
  },
  {
    path: ['triage', 'kind'],
    usage: 'triage kind <task> <bug|idea|feature|chore|question|none>   sets what the item is',
    args: 2,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const kind = arg(inv, 1, '<kind>')
      const r = await api.send<{ itemKind: string | null }>('POST', path('tasks', key, 'item-kind'), {
        itemKind: kind === 'none' ? null : kind,
      })
      return {
        failures: [],
        body: [fmt`${key} kind ${r.itemKind ?? 'none'}`],
        next: `devrounds triage show ${shellArg(key)}`,
      }
    },
  },
  {
    path: ['triage', 'attach'],
    usage: 'triage attach <task> <file> [--media-type <type>]   stores a file on the task (at most 5 MiB, 20 per task)',
    args: 2,
    options: { 'media-type': str },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<task>')
      const file = arg(inv, 1, '<file>')
      const content = await readFile(file)
      const api = await connect()
      const a = await api.send<{ id: string; name: string; size: number }>('POST', path('tasks', key, 'attachments'), {
        name: basename(file),
        mediaType: text(inv, 'media-type') ?? mediaTypeOf(file),
        content: content.toString('base64'),
      })
      return {
        failures: [],
        body: [fmt`attachment ${a.id} ${a.name} (${a.size} bytes) on ${key}`],
        next: `devrounds triage show ${shellArg(key)}`,
      }
    },
  },
  {
    path: ['triage', 'attachment'],
    usage: 'triage attachment <task> <id> --out <path>   writes one attachment of the task to <path>',
    args: 2,
    options: { out: str },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<task>')
      const id = arg(inv, 1, '<id>')
      const out = text(inv, 'out') ?? fail('DR101', { path: '--out', reason: 'is required' })
      const api = await connect()
      const bytes = await api.getBytes(path('tasks', key, 'attachments', id))
      await writeFile(out, bytes)
      return {
        failures: [],
        body: [fmt`wrote ${bytes.length} bytes to ${out}`],
        next: `devrounds triage show ${shellArg(key)}`,
      }
    },
  },
]

function flowRunResult(r: FlowRunJson): Result {
  const id = shellArg(r.id)
  const last = r.nodes?.at(-1)
  // A run inside a join or race waits on one node per branch; the first open job is where to look.
  const waitingJob = r.nodes?.find((n) => n.endedAt === null && n.run)
  return {
    failures: r.state === 'parked' ? [fmt`parked: ${r.reason}`] : [],
    body: [flowRunLine(r), ...(r.nodes ?? []).map(flowNodeLine)],
    next:
      r.state === 'running'
        ? waitingJob?.run
          ? `devrounds run show ${shellArg(waitingJob.run.id)} --wait`
          : `devrounds flow show ${id}`
        : r.state === 'parked' && last?.kind === 'park'
          ? `devrounds flow resume ${id} --answer <json object>`
          : r.state === 'parked' || r.state === 'cancelled'
            ? `devrounds flow rerun ${id} --from <node>`
            : 'devrounds plan show',
  }
}

// --json prints the gate view as the server answered it, and nothing else.
function gateResult(inv: Invocation, gate: GateJson): Result {
  return inv.values.json === true
    ? { failures: [], body: [], next: '', raw: `${JSON.stringify(gate)}\n` }
    : gateShow(gate)
}

// GET /runs (api/view-routes.ts), dates as ISO strings. The first ask takes the route's largest page.
type RunListJson = {
  runs: {
    id: string
    state: string
    attempt: number
    cause: string
    jobType: string
    queue: string
    machine: string | null
    queuedAt: string
    finishedAt: string | null
    failureClass: string | null
    totalMs: number | null
  }[]
  nextCursor: string | null
}
const RUN_LIST_LIMIT = 100
// The states `run show` reports as failures.
const FAILED_RUN = ['failed', 'stopped', 'orphaned']

const runListLine = (r: RunListJson['runs'][number]) =>
  fmt`${r.id} ${r.state}${r.failureClass ? `: ${r.failureClass}` : ''} · ${r.jobType} · queue ${r.queue} · ` +
  fmt`on ${r.machine ?? 'no machine'} · attempt ${r.attempt} (${r.cause}) · queued ${r.queuedAt}` +
  (r.totalMs == null ? '' : fmt` · total ${r.totalMs} ms`)

const mib = (bytes: number | null) => (bytes == null ? '-' : `${(bytes / 1048576).toFixed(1)} MiB`)
const ms = (value: number | null) => (value == null ? '-' : `${value} ms`)

// The lane a run in an environment saw at its start, with the URLs of its units, or why there is none.
function environmentLine(e: RunEnvironment): string {
  const head = fmt`environment: ${e.provider} ${e.mode}`
  if (!e.lane) return fmt`${head} · no lane: ${e.error}`
  const urls = e.lane.units.flatMap((unit) => unit.urls.slice(0, 1).map((url) => fmt`${unit.name} ${url}`))
  return fmt`${head} · lane ${e.lane.reference} ${e.lane.state}` + (urls.length ? fmt` · ${urls.join(' · ')}` : '')
}

// Failures first (state, class, summary), then timeline, durations, resources, steps and delays.
function runShow(r: RunJson): Result {
  const failed = FAILED_RUN.includes(r.state)
  const exit = r.outcome.exitCode == null ? '' : fmt` (exit ${r.outcome.exitCode})`
  const failures = failed
    ? [
        fmt`run ${r.id} ${r.state}${r.outcome.failureClass ? `: ${r.outcome.failureClass}` : ''}${exit}`,
        ...(r.outcome.failureSummary ? withSummary('summary:', r.outcome.failureSummary) : []),
      ]
    : []
  const t = r.timeline
  const res = r.resources
  const body = [
    fmt`run ${r.id} ${r.state}${failed ? '' : exit} · ${r.jobType} on ${r.machine} · attempt ${r.attempt}${r.task ? ` · task ${r.task}` : ''}`,
    // A cache hit ran nothing: its outcome, log and resources are the source run's.
    ...(r.cachedFrom ? [fmt`cached from ${r.cachedFrom}`] : []),
    ...(r.environment ? [environmentLine(r.environment)] : []),
    fmt`timeline: queued ${t.queuedAt} · offered ${t.offeredAt} · admitted ${t.admittedAt} · started ${t.startedAt} · finished ${t.finishedAt}`,
    fmt`durations: queue wait ${ms(r.durations.queueWaitMs)} · admission delay ${ms(r.durations.admissionDelayMs)} · run ${ms(r.durations.runTimeMs)} · total ${ms(r.durations.totalMs)}`,
    fmt`resources: peak ${mib(res.peak)} · p95 ${mib(res.p95)} · p50 ${mib(res.p50)} · cpu ${res.cpuSeconds} s · swept ${res.swept} · visible windows ${res.visibleWindows}`,
  ]
  const agent = r.agent
  if (agent) {
    const u = agent.usage
    body.push(
      fmt`agent: session ${agent.sessionId}${agent.resumedFrom ? ` (resumed from ${agent.resumedFrom})` : ''}`,
      u === null
        ? 'usage: not recorded yet'
        : fmt`usage (${u.source}): in ${u.tokensIn} · out ${u.tokensOut} · cache read ${u.cacheRead} · cache write ${u.cacheWrite} · cost ${u.costUsd === null ? null : `$${u.costUsd}`}`,
      agent.result === null ? 'result: none' : fmt`result: ${agent.result.label} ${JSON.stringify(agent.result.data)}`,
    )
  }
  if (r.result) body.push(fmt`result: ${r.result.label} ${JSON.stringify(r.result.data)}`)
  if (r.steps.length > 0) {
    body.push('steps:')
    for (const s of r.steps)
      body.push(fmt`  ${s.step} ${s.name} ${s.outcome ?? 'open'} · ${s.startedAt} → ${s.finishedAt}`)
  }
  if (r.delays.length > 0) {
    body.push('delays:')
    for (const d of r.delays) {
      body.push(
        fmt`  ${d.at} ${d.reason} · position ${d.position} · need ${mib(d.needBytes)} · available ${mib(d.availableBytes)}`,
      )
    }
  }
  const id = shellArg(r.id)
  const next = failed
    ? `devrounds run logs ${id}`
    : r.cachedFrom
      ? `devrounds run show ${shellArg(r.cachedFrom)}`
      : TERMINAL_RUN.includes(r.state)
        ? 'devrounds plan show'
        : `devrounds run show ${id} --wait`
  return { failures, body, next }
}

// jsonb keeps object keys in its own order (shortest first), so `conventions export` puts them back in the order the
// file schema lists them (targets, rules, facts; key, section, title...) and the YAML reads like the file proposed.
function inSchemaOrder(value: unknown, schema: TSchema): unknown {
  if (Array.isArray(value)) return schema.items ? value.map((item) => inSchemaOrder(item, schema.items)) : value
  if (schema.anyOf) {
    const variant = (schema.anyOf as TSchema[]).find((v) => Value.Check(v, value))
    return variant ? inSchemaOrder(value, variant) : value
  }
  if (value === null || typeof value !== 'object' || !schema.properties) return value
  const record = value as Record<string, unknown>
  const known = Object.keys(schema.properties).filter((key) => key in record)
  const rest = Object.keys(record).filter((key) => !(key in schema.properties))
  return Object.fromEntries([
    ...known.map((key) => [key, inSchemaOrder(record[key], schema.properties[key])]),
    ...rest.map((key) => [key, record[key]]),
  ])
}

// A version positional: a number from 1.
function versionArg(inv: Invocation): string {
  const version = arg(inv, 0, '<version>')
  if (!/^[1-9][0-9]{0,8}$/.test(version)) fail('DR101', { path: '<version>', reason: 'must be an integer >= 1' })
  return version
}

// --version for reads; without it, the active version.
function conventionsVersion(inv: Invocation): string {
  const version = integer(inv, 'version', 1)
  return version === undefined ? 'active' : String(version)
}

// Human members only: an agent token answers DR453 (exit 5).
function conventionsDecision(decision: 'approve' | 'reject'): Spec {
  const reason = decision === 'approve' ? '[--reason <text>]' : '--reason <text>'
  return {
    path: ['conventions', decision],
    usage: `conventions ${decision} <version> ${reason}   ${decision} a proposal; needs a human member token`,
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const version = versionArg(inv)
      const api = await connect()
      const v = await api.send<{ version: number; state: string; decidedBy: string | null }>(
        'POST',
        path('conventions', version, decision),
        { reason: text(inv, 'reason') },
      )
      return {
        failures: [],
        body: [fmt`conventions version ${v.version} ${v.state} by ${v.decidedBy}`],
        next: 'devrounds conventions show',
      }
    },
  }
}

type SecretViewJson = {
  name: string
  project: string | null
  environment: string
  kind: string
  version: number
  createdBy: string
  createdAt: string
  rotatedBy: string | null
  rotatedAt: string | null
  expiresAt?: string | null
  managedBy?: string | null
  lastUsedAt: string | null
  unused: boolean
  grants: { kind: string; subject: string }[]
}
type LoginStartJson = { login: string; userCode: string; verificationUri: string; intervalS: number; expiresAt: string }
type LoginAnswerJson =
  | { status: 'pending'; intervalS: number }
  | { status: 'done'; provider: string; account: string | null; secret: string; expiresAt: string | null }
// The answer of `jobtype set`: secrets/service.ts UngrantedSecret.
type UngrantedSecretJson = { name: string; environment: string; missing: boolean; project: string | null }
type SecretUseJson = { version: number; at: string; run: string | null; task: string | null; provider: string | null }

const secretScopeOptions = { env: str, scope: str } as const
// `--scope project` names the secret of the CLI's project, tenant-wide without it; `--env` defaults to `default`.
// The scope has its own option because `--project` already means the project every command uses (the same as
// DEVROUNDS_PROJECT): when it also scoped the secret, `secret grant <name> --project <key>` looked for a project
// secret and answered DR201 for a tenant-wide one that the same command under DEVROUNDS_PROJECT granted (F-0030).
function secretScope(inv: Invocation, api: Api): { project?: string; environment?: string } {
  const scope = text(inv, 'scope') ?? 'tenant'
  if (scope !== 'tenant' && scope !== 'project') {
    fail('DR101', { path: '--scope', reason: `is ${scope}; give tenant or project` })
  }
  return { project: scope === 'project' ? api.project : undefined, environment: text(inv, 'env') }
}

function secretLabel(name: string, scope: { project?: string; environment?: string }): string {
  const where = scope.project === undefined ? 'tenant-wide' : `project ${scope.project}`
  return `${name} (${where}, env ${scope.environment ?? 'default'})`
}

// Values never come from argv (shell history, process listings): stdin or a file only. One trailing newline is the
// terminator `echo` or an editor adds, not part of the value.
async function secretValue(inv: Invocation, deps: Deps): Promise<string> {
  const file = text(inv, 'from-file')
  const fromStdin = inv.values['from-stdin'] === true
  if ((file === undefined) === !fromStdin) {
    fail('DR101', { path: '--from-stdin', reason: 'give exactly one of --from-stdin or --from-file <path>' })
  }
  let bytes: Buffer
  if (file !== undefined) {
    bytes = await readFile(file).catch((err: NodeJS.ErrnoException) =>
      fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
    )
  } else {
    const chunks: Buffer[] = []
    for await (const chunk of deps.stdin ?? process.stdin) chunks.push(Buffer.from(chunk as Buffer))
    bytes = Buffer.concat(chunks)
    for (const chunk of chunks) chunk.fill(0)
  }
  const value = bytes.toString('utf8').replace(/\r?\n$/, '')
  bytes.fill(0)
  return value
}

function secretWrite(verb: 'set' | 'rotate'): Spec {
  return {
    path: ['secret', verb],
    usage:
      verb === 'set'
        ? 'secret set <name> [--scope tenant|project] [--env <e>] [--kind value|browser_login] --from-stdin|--from-file ' +
          '<path>   create or replace a secret (human members only); tenant-wide unless --scope project; the value is ' +
          'never shown again. A browser_login value is JSON: {"origin","username","password"} or {"origin","state"}'
        : 'secret rotate <name> [--scope tenant|project] [--env <e>] --from-stdin|--from-file <path>   replace the value ' +
          'of an existing secret with a new version (human members only)',
    args: 1,
    options: {
      ...secretScopeOptions,
      'from-stdin': { type: 'boolean' },
      'from-file': str,
      ...(verb === 'set' && { kind: str }),
    },
    run: async (inv, connect, deps) => {
      const name = arg(inv, 0, '<name>')
      const kind = text(inv, 'kind')
      const value = await secretValue(inv, deps)
      const api = await connect()
      const scope = secretScope(inv, api)
      const route = verb === 'set' ? path(name) : path(name, 'rotate')
      // Exempt from Idempotency-Key on the server, so a lost answer is not resent: `secret list` shows the version.
      const saved = await api
        .secrets()
        .send<SecretViewJson>(
          verb === 'set' ? 'PUT' : 'POST',
          route,
          { ...scope, value, ...(kind !== undefined && { kind }) },
          undefined,
          { retry: false },
        )
      return {
        failures: [],
        body: [fmt`saved ${secretLabel(name, scope)} version ${saved.version}`],
        next:
          saved.grants.length > 0
            ? 'devrounds secret list'
            : `devrounds secret grant ${shellArg(name)} --job-type <key>${scope.project === undefined ? '' : ' --scope project'}`,
      }
    },
  }
}

const secretCommands: Spec[] = [
  secretWrite('set'),
  {
    path: ['secret', 'list'],
    usage:
      'secret list [--cursor <n>]   every secret of the tenant, tenant-wide and per project, with versions, ' +
      'grants and last use; never values',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      // Every scope: what a run of a project resolves is its own secret or the tenant-wide one, so filtering by
      // the CLI's project would hide the tenant-wide half.
      const secrets = await api.secrets().get<SecretViewJson[]>('/')
      // A provider-kept value past its end is refused at dispatch (DR320), so it is listed first as a failure.
      const failures = secrets
        .filter((s) => s.expiresAt != null && Date.parse(s.expiresAt) <= Date.now())
        .map((s) => fmt`${s.name} expired at ${s.expiresAt ?? ''}; log in again: devrounds vcs login`)
      const body = secrets.map((secret) => {
        const where = secret.project ?? 'tenant-wide'
        const grants =
          secret.grants.length > 0
            ? secret.grants.map((g) => `${g.kind.replace('_', ' ')} ${g.subject}`).join(', ')
            : 'no grants'
        return (
          fmt`${secret.name}  ${where} · env ${secret.environment} · v${secret.version} · by ${secret.rotatedBy ?? secret.createdBy} ` +
          fmt`${secret.rotatedAt ?? secret.createdAt} · last use ${secret.lastUsedAt ?? 'never'}${secret.unused ? ' (unused 30 days)' : ''} · ${grants}` +
          (secret.expiresAt == null
            ? ''
            : fmt` · expires ${secret.expiresAt}${secret.managedBy ? ` (kept by ${secret.managedBy})` : ''}`)
        )
      })
      return {
        failures,
        body: body.length > 0 ? body : ['no secrets'],
        next: body.length > 0 ? 'devrounds secret uses <name>' : 'devrounds secret set <name> --from-stdin',
      }
    },
  },
  secretWrite('rotate'),
  {
    path: ['secret', 'rm'],
    usage:
      'secret rm <name> [--scope tenant|project] [--env <e>]   delete a secret; its value is overwritten (human ' +
      'members only)',
    args: 1,
    options: secretScopeOptions,
    run: async (inv, connect) => {
      const api = await connect()
      const name = arg(inv, 0, '<name>')
      const scope = secretScope(inv, api)
      const query = new URLSearchParams(Object.entries(scope).filter((e): e is [string, string] => e[1] !== undefined))
      await api.secrets().send('DELETE', `${path(name)}${query.size > 0 ? `?${query}` : ''}`)
      return { failures: [], body: [`removed ${secretLabel(name, scope)}`], next: 'devrounds secret list' }
    },
  },
  ...(['grant', 'revoke'] as const).map(
    (verb): Spec => ({
      path: ['secret', verb],
      usage:
        `secret ${verb} <name> --job-type <key>|--member <name>|--provider <id>|--flow-node <flow>/<node> ` +
        '[--scope tenant|project] [--env <e>]   ' +
        (verb === 'grant' ? 'let the subject use the secret' : 'take that use away') +
        ' (human members only); a job type is looked up in the project (--project or the configured one)',
      args: 1,
      options: { ...secretScopeOptions, 'job-type': str, member: str, provider: str, 'flow-node': str },
      run: async (inv, connect) => {
        const api = await connect()
        const name = arg(inv, 0, '<name>')
        const scope = secretScope(inv, api)
        const jobType = text(inv, 'job-type')
        const flowNode = text(inv, 'flow-node')
        const [flow, node, ...extra] = flowNode?.split('/') ?? []
        if (flowNode !== undefined && (node === undefined || extra.length > 0)) {
          fail('DR101', { path: '--flow-node', reason: 'is <flow>/<node>' })
        }
        const body = {
          ...scope,
          jobType: jobType === undefined ? undefined : { project: api.project, key: jobType },
          member: text(inv, 'member'),
          provider: text(inv, 'provider'),
          flowNode: flowNode === undefined ? undefined : { flow, node },
        }
        const result = await api
          .secrets()
          .send<{ subject: string }>(verb === 'grant' ? 'POST' : 'DELETE', path(name, 'grants'), body)
        const summary =
          verb === 'grant' ? `granted ${name} to ${result.subject}` : `revoked ${name} from ${result.subject}`
        return { failures: [], body: [summary], next: 'devrounds secret list' }
      },
    }),
  ),
  {
    path: ['secret', 'uses'],
    usage:
      'secret uses <name> [--scope tenant|project] [--env <e>] [--limit <n>] [--cursor <n>]   who used it, newest ' +
      'first',
    args: 1,
    pages: true,
    options: { ...secretScopeOptions, limit: str },
    run: async (inv, connect) => {
      const api = await connect()
      const name = arg(inv, 0, '<name>')
      const limit = integer(inv, 'limit', 1)
      const uses = await api.secrets().get<SecretUseJson[]>(path(name, 'uses'), {
        ...secretScope(inv, api),
        limit: limit === undefined ? undefined : String(limit),
      })
      const body = uses.map(
        (use) =>
          fmt`${use.at}  v${use.version} · run ${use.run} · task ${use.task}${use.provider ? ` · provider ${use.provider}` : ''}`,
      )
      return { failures: [], body: body.length > 0 ? body : ['never used'], next: 'devrounds secret list' }
    },
  },
]

type SessionJson = {
  id: string
  mode: string
  state: string
  jobType: string
  run: { id: string; state: string; machine: string | null }
  parent: string | null
  pending: number
  lastReport: { event?: string; message?: string } | null
}

const sessionLine = (s: SessionJson) =>
  fmt`session ${s.id} ${s.state} · ${s.jobType} · run ${s.run.id} ${s.run.state}` +
  (s.run.machine === null ? '' : fmt` on ${s.run.machine}`) +
  (s.pending > 0 ? ` · ${s.pending} waiting` : '')

// Inside a run the session commands call as that run, with its DEVROUNDS_HUB_TOKEN: the hooks report for it, and a
// parent session opens and steers its children, which the member token of an agent may not (DR456).
function sessionConnect(inv: Invocation, connect: () => Promise<Api>, deps: Deps): () => Promise<Api> {
  const token = deps.env[HUB_TOKEN_VAR]
  if (!token) return connect
  return () =>
    loadCliConfig({ ...deps.env, [ENV.token]: token }, deps.configPath, text(inv, 'project')).then((config) =>
      apiFor(config, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    )
}

// `command` is the session mod's (control-plane/mods/session), not a Claude Code hook: stdin is `{ "openCommand": ... }`.
const HOOK_EVENTS = ['start', 'prompt', 'notification', 'stop', 'subagent', 'ask', 'asked', 'command']

// How often the ask hook looks for the question card's answers.
const ANSWER_POLL_MS = 1500

// Terminal sessions (sessions/service.ts): an agent CLI running interactively in a run's terminal, which members
// watch and type into from the web view.
const sessionCommands: Spec[] = [
  {
    path: ['session', 'list'],
    usage: 'session list [--parent <id>]   terminal sessions of the project, newest first; --parent: its children',
    args: 0,
    options: { parent: str },
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const { sessions } = await api.get<{ sessions: SessionJson[] }>('/sessions', { parent: text(inv, 'parent') })
      return {
        failures: [],
        body: sessions.length > 0 ? sessions.map(sessionLine) : ['no sessions'],
        next: 'devrounds session open <jobType> --cwd <path>',
      }
    },
  },
  {
    path: ['session', 'show'],
    usage: 'session show <id>   state, last report, waiting instructions and run of one session',
    args: 1,
    options: {},
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const s = await api.get<SessionJson>(path('sessions', id))
      const report = s.lastReport?.message
        ? [fmt`last report: ${s.lastReport.event ?? ''} ${s.lastReport.message}`]
        : []
      if (s.state === 'stalled') {
        // Stuck before the agent's first hook (sessions/service.ts FIRST_HOOK_S): what it waits on is on its screen.
        const stalled =
          'stalled: the agent has run no hook since its run started; it may wait on a question in its terminal'
        return {
          failures: [stalled],
          body: [sessionLine(s), ...report],
          next: `devrounds session attach ${shellArg(s.id)} --tab`,
        }
      }
      return { failures: [], body: [sessionLine(s), ...report], next: `devrounds run logs ${shellArg(s.run.id)}` }
    },
  },
  {
    path: ['session', 'open'],
    usage:
      'session open <jobType> --cwd <path> [--machine <name>] [--task <key>] [--visible] [--input key=value]...   ' +
      'start a terminal session of a job type with a terminal block; inside a session it opens a child of it',
    args: 1,
    options: { cwd: str, machine: str, task: str, visible: { type: 'boolean' }, input: many },
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const body = {
        jobType: arg(inv, 0, '<jobType>'),
        cwd: text(inv, 'cwd') ?? fail('DR101', { path: '--cwd', reason: 'is required' }),
        mode: inv.values.visible === true ? 'visible' : 'hidden',
        machine: text(inv, 'machine'),
        task: text(inv, 'task'),
        input: pairs(inv, 'input'),
      }
      const s = await api.send<SessionJson>('POST', '/sessions', body)
      // Visible: the opt-in tab, opened on the run's machine once the run is running.
      const next =
        body.mode === 'visible'
          ? `devrounds session attach ${shellArg(s.id)} --tab`
          : `devrounds session show ${shellArg(s.id)}`
      return { failures: [], body: [sessionLine(s)], next }
    },
  },
  {
    // What "Novo terminal" opens (sessions/defaults.ts); with no option it shows them.
    path: ['session', 'defaults'],
    usage:
      'session defaults [--job-type <key> --cwd <path> [--machine <name>] [--model <id>] [--start <command>]...] ' +
      '[--clear]   what a launch opens in the project; without options it shows them',
    args: 0,
    options: { 'job-type': str, cwd: str, machine: str, model: str, start: many, clear: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      type Launch = {
        source: string
        jobType: string
        cwd: string
        machine: string | null
        model: string | null
        startCommands: string[]
      }
      let shown: { defaults: Launch | null; launch?: Launch | null }
      if (inv.values.clear === true) shown = await api.send('DELETE', '/sessions/defaults')
      else if (text(inv, 'job-type') !== undefined || text(inv, 'cwd') !== undefined) {
        shown = await api.send('PUT', '/sessions/defaults', {
          jobType: text(inv, 'job-type') ?? fail('DR101', { path: '--job-type', reason: 'is required' }),
          cwd: text(inv, 'cwd') ?? fail('DR101', { path: '--cwd', reason: 'is required' }),
          machine: text(inv, 'machine') ?? null,
          model: text(inv, 'model') ?? null,
          startCommands: (inv.values.start as string[] | undefined) ?? [],
        })
      } else shown = await api.get('/sessions/defaults')
      const l = shown.defaults ?? shown.launch ?? null
      const body = l
        ? [
            fmt`${l.source === 'project' ? 'project defaults' : 'no defaults: repeats the newest session'}: ${l.jobType} in ${l.cwd}` +
              (l.machine ? fmt` on ${l.machine}` : '') +
              (l.model ? fmt` · model ${l.model}` : ''),
            ...l.startCommands.map((c) => fmt`  then: ${c}`),
          ]
        : ['nothing to launch: set defaults or open a session first']
      return { failures: [], body, next: 'devrounds session launch' }
    },
  },
  {
    path: ['session', 'launch'],
    usage: 'session launch   open a terminal session with what the project launches (`session defaults`)',
    args: 0,
    options: {},
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const s = await api.send<SessionJson>('POST', '/sessions/launch')
      return { failures: [], body: [sessionLine(s)], next: `devrounds session show ${shellArg(s.id)}` }
    },
  },
  {
    path: ['session', 'send'],
    usage:
      'session send <id> --text <instruction> [--answer]   queue an instruction (--answer: an answer to its ' +
      'question); an agent waiting for input gets it at once, a working one when its turn ends',
    args: 1,
    options: { text: str, answer: { type: 'boolean' } },
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const body = text(inv, 'text') ?? fail('DR101', { path: '--text', reason: 'is required' })
      const kind = inv.values.answer === true ? 'answer' : 'prompt'
      const s = await api.send<SessionJson>('POST', path('sessions', id, 'instructions'), { kind, body })
      return { failures: [], body: [sessionLine(s)], next: `devrounds session show ${shellArg(id)}` }
    },
  },
  {
    path: ['session', 'close'],
    usage: 'session close <id>   end a session; its run is stopped',
    args: 1,
    options: {},
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const s = await api.send<SessionJson>('POST', path('sessions', id, 'close'))
      return { failures: [], body: [sessionLine(s)], next: 'devrounds session list' }
    },
  },
  {
    path: ['session', 'resume'],
    usage: 'session resume <id>   bring a parked session back in a new run, where its agent stopped',
    args: 1,
    options: {},
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const s = await api.send<SessionJson>('POST', path('sessions', id, 'resume'))
      return { failures: [], body: [sessionLine(s)], next: `devrounds session show ${shellArg(id)}` }
    },
  },
  {
    // The agent runs it when an instruction names an attached file (sessions/attachments.ts): the file is stored on
    // the control plane, the agent's machine gets it here.
    path: ['session', 'file'],
    usage:
      'session file <id> <attachment> [--out <path>]   writes a file attached to the session and prints its path ' +
      '(default: a folder of its own under the temp directory)',
    args: 2,
    options: { out: str },
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const attachment = arg(inv, 1, '<attachment>')
      const file = await api.getFile(path('sessions', id, 'attachments', attachment))
      // Only the base name of what the server sent, so a crafted name cannot write outside the folder.
      const name = basename((file.name ?? attachment).replace(/[\\/]/g, '_')) || attachment
      let out = text(inv, 'out')
      if (out === undefined) {
        const dir = join(tmpdir(), 'devrounds-session-files', attachment.replace(/[^0-9a-f-]/gi, ''))
        await mkdir(dir, { recursive: true })
        out = join(dir, name)
      }
      await writeFile(out, file.bytes)
      return {
        failures: [],
        body: [fmt`wrote ${file.bytes.length} bytes to ${out}`],
        next: `open ${out}`,
      }
    },
  },
  {
    path: ['session', 'attach'],
    usage:
      'session attach <id> [--tab]   on the machine of the session, this console (--tab: a new Windows Terminal tab) ' +
      'becomes its terminal until Ctrl-] detaches it',
    args: 1,
    options: { tab: { type: 'boolean' } },
    run: async (inv, connect, deps) => {
      const api = await sessionConnect(inv, connect, deps)()
      const id = arg(inv, 0, '<id>')
      const s = await api.get<SessionJson>(path('sessions', id))
      if (s.run.state !== 'running') fail('DR355', { run: s.run.id })
      // The local executor's own pipe, ACL'd to this user: no token goes over it, so only someone logged in on the
      // run's machine as the executor's user can attach this way (the web view attaches through the control plane).
      const home = deps.env.DEVROUNDS_EXECUTOR_HOME || join(homedir(), '.devrounds', 'executor')
      const exe = join(home, 'bin', 'devrounds-executor.exe')
      const attachArgs = [exe, 'attach', s.run.id]
      if (inv.values.tab === true) {
        const tab = spawn('wt.exe', ['-w', '0', 'new-tab', '--title', `session ${id}`, ...attachArgs], {
          detached: true,
          stdio: 'ignore',
        })
        tab.unref()
        return { failures: [], body: [sessionLine(s)], next: `devrounds session show ${shellArg(id)}` }
      }
      const code = await new Promise<number>((done, failed) => {
        const child = spawn(attachArgs[0], attachArgs.slice(1), { stdio: 'inherit' })
        child.once('error', failed)
        child.once('exit', (exit) => done(exit ?? 1))
      }).catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: exe, reason: `cannot start (${err.code ?? err.message}); set DEVROUNDS_EXECUTOR_HOME` }),
      )
      return { failures: [], body: [], next: `devrounds session show ${shellArg(id)}`, exitCode: code === 0 ? 0 : 6 }
    },
  },
  {
    path: ['session', 'hook'],
    usage:
      'session hook <start|prompt|notification|stop|subagent|ask|asked|command>   run by a terminal session agent on its hooks ' +
      '(reads the hook JSON on stdin); at stop it prints the next waiting instruction as the block decision; at ask ' +
      '(PreToolUse on AskUserQuestion) it waits for the answers given in the web panel and prints them as the tool input; ' +
      'command is the session mod reporting the slash command open in the terminal',
    args: 1,
    options: {},
    run: async (inv, connect, deps) => {
      const event = arg(inv, 0, '<event>')
      if (!HOOK_EVENTS.includes(event)) {
        fail('DR101', { path: '<event>', reason: `must be one of ${HOOK_EVENTS.join(', ')}` })
      }
      // A hook that fails must never stop the agent: it goes on without the report, and nothing is printed.
      try {
        const input = JSON.parse((await readStdin()) || '{}') as {
          message?: unknown
          notification_type?: unknown
          transcript_path?: unknown
          cwd?: unknown
          prompt?: unknown
          source?: unknown
          tool_use_id?: unknown
          tool_input?: { questions?: unknown }
          openCommand?: unknown
        }
        if (event === 'command') {
          const api = await sessionConnect(inv, connect, deps)()
          await api.send(
            'POST',
            '/sessions/report',
            { event, telemetry: { openCommand: input.openCommand ?? null } },
            'application/json',
            { retry: false },
          )
          return { failures: [], body: [], next: '', raw: '' }
        }
        if (event === 'ask') return await askHook(await sessionConnect(inv, connect, deps)(), input, deps)
        const transcript =
          event !== 'prompt' && event !== 'asked' && typeof input.transcript_path === 'string'
            ? await readTranscriptTail(input.transcript_path)
            : null
        const telemetry = await hookTelemetry(event, transcript, input.cwd)
        // The conversation (sessions/turns.ts): the prompt as typed, the answer the turn ended with.
        const turn =
          event === 'prompt' && typeof input.prompt === 'string'
            ? input.prompt
            : event === 'stop' && transcript !== null
              ? lastAnswer(transcript)
              : null
        const api = await sessionConnect(inv, connect, deps)()
        const answer = await api.send<{ instruction: string | null }>(
          'POST',
          '/sessions/report',
          {
            event,
            ...(typeof input.message === 'string' ? { message: input.message.slice(0, 20000) } : {}),
            ...(typeof input.notification_type === 'string'
              ? { notificationType: input.notification_type.slice(0, 100) }
              : {}),
            ...(event === 'start' && typeof input.source === 'string' ? { source: input.source.slice(0, 20) } : {}),
            ...(telemetry ? { telemetry } : {}),
            ...(turn ? { turn: turn.slice(0, MAX_TURN_TEXT) } : {}),
          },
          'application/json',
          { retry: false },
        )
        if (event === 'stop' && answer.instruction !== null) {
          return {
            failures: [],
            body: [],
            next: '',
            raw: JSON.stringify({ decision: 'block', reason: answer.instruction }),
          }
        }
      } catch {
        // Nothing to print: see above.
      }
      return { failures: [], body: [], next: '', raw: '' }
    },
  },
]

/**
 * PreToolUse on AskUserQuestion (sessions/questions.ts): reports the dialog to the session panel, then waits for a
 * member's answers and hands them back as the tool's own input, so the agent goes on without showing the dialog in
 * its hidden console. Nothing is printed (the agent shows its dialog as usual) when the report fails or another hook
 * cleared the question; the hook's timeout in the provider settings bounds the wait.
 */
async function askHook(
  api: Api,
  input: { tool_use_id?: unknown; tool_input?: { questions?: unknown } },
  deps: Deps,
): Promise<Result> {
  const none = { failures: [], body: [], next: '', raw: '' }
  const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : null
  const questions = input.tool_input?.questions
  if (id === null || !Array.isArray(questions) || questions.length === 0) return none
  await api.send('POST', '/sessions/report', { event: 'ask', question: { id, questions } }, 'application/json', {
    retry: false,
  })
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  for (;;) {
    await sleep(ANSWER_POLL_MS)
    // A control plane restart mid-wait is not the end of the question: the next poll asks again.
    const pending = await api
      .get<{ gone: boolean; answers: Record<string, string> | null }>(`/sessions/question/${encodeURIComponent(id)}`)
      .catch(() => null)
    if (pending === null) continue
    if (pending.gone) return none
    if (pending.answers !== null) {
      return {
        ...none,
        raw: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { ...input.tool_input, answers: pending.answers },
          },
        }),
      }
    }
  }
}

// What a hook reports besides its event (sessions/telemetry.ts). Not at prompt: UserPromptSubmit holds the person's
// prompt until the hook returns, and nothing it would read changed since the last stop. The commands only at start.
async function hookTelemetry(event: string, text: string | null, cwd: unknown): Promise<Telemetry | null> {
  if (event === 'prompt') return null
  const telemetry: Telemetry = text === null ? {} : transcriptTelemetry(text)
  if (event === 'start' && typeof cwd === 'string') {
    telemetry.commands = await scanCommands(cwd, process.env.CLAUDE_CONFIG_DIR)
  }
  return Object.keys(telemetry).length > 0 ? telemetry : null
}

// A file target must be a file under `cwd`, resolved through links (a committed link to a page elsewhere on the
// machine is refused). Refused here so the error names the target; the camera's server checks every request again.
async function checkRepoFile(cwd: string, ref: string): Promise<void> {
  const unreadable = (err: NodeJS.ErrnoException) =>
    fail('DR101', { path: ref, reason: `cannot be read (${err.code ?? err.message})` })
  const root = await realpath(cwd).catch(unreadable)
  const file = await realpath(join(cwd, ref)).catch(unreadable)
  const rel = relative(root, file)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) fail('DR101', { path: ref, reason: 'is outside the repo' })
}

const pct = (n: number | null) => (n === null ? '-' : `${n} %`)

// `visual check`: what failed first (a changed picture, a target without an approved baseline for this browser), with
// every artifact id a reviewer needs and the proposal a human approves.
function visualCheckShow(results: CheckView[]): Result {
  const failures: string[] = []
  const body: string[] = []
  for (const r of results) {
    const spec = specLine(r.spec)
    const browser = `${r.engine.binary} ${r.engine.revision}`
    const sized =
      r.baselineSize && (r.baselineSize.width !== r.size.width || r.baselineSize.height !== r.size.height)
        ? fmt` (size ${r.baselineSize.width}x${r.baselineSize.height} -> ${r.size.width}x${r.size.height})`
        : ''
    const pictures =
      fmt`current ${r.current}` +
      (r.baseline ? fmt`, baseline ${r.baseline.artifact}` : '') +
      (r.diff ? fmt`, diff ${r.diff}` : '')
    if (r.outcome === 'pass') {
      body.push(fmt`target ${r.target} passed: ${pct(r.ratio)} of pixels differ, within ${r.threshold} % (${spec})`)
    } else if (r.outcome === 'changed') {
      failures.push(
        fmt`target ${r.target} changed: ${pct(r.ratio)} of pixels differ, over its ${r.threshold} %${sized} (${spec}); ${pictures}; proposed baseline ${r.proposal}`,
      )
    } else if (r.baseline) {
      // Approved only under another browser or spec: the bump is a re-approval, with what it changed.
      failures.push(
        fmt`target ${r.target} has no approved baseline for ${browser} (${spec}), only for ${r.baseline.binary} ${r.baseline.revision} or another spec: ${pct(r.ratio)} of pixels differ from it${sized}; ${pictures}; proposed baseline ${r.proposal}`,
      )
    } else {
      failures.push(
        fmt`target ${r.target} has no approved baseline yet for ${browser} (${spec}); ${pictures}; proposed baseline ${r.proposal}`,
      )
    }
  }
  const passed = results.filter((r) => r.outcome === 'pass').length
  if (failures.length > 0) {
    failures.push('a human member looks at each proposed picture and approves it with `devrounds visual approve <id>`')
  }
  const engine = results[0]?.engine
  body.push(
    fmt`checked ${results.length} targets with ${engine?.binary} ${engine?.revision}: ${passed} passed, ` +
      `${results.length - passed} need a human approval`,
  )
  return {
    failures,
    body,
    next: failures.length > 0 ? 'devrounds visual show' : 'devrounds plan show',
    exitCode: failures.length > 0 ? 1 : 0,
  }
}

const baselineLine = (b: BaselineView) =>
  fmt`  ${b.state} ${b.id} ${b.engine.binary} ${b.engine.revision} · picture ${b.artifact}` +
  (b.diff === null ? '' : fmt` · diff ${b.diff} (${pct(b.diffRatio)})`) +
  (b.state === 'approved' ? fmt` · by ${b.decidedBy} ${b.decidedAt}` : fmt` · from run ${b.run} ${b.createdAt}`)

function visualDecision(decision: 'approve' | 'reject'): Spec {
  const reason = decision === 'approve' ? '[--reason <text>]' : '--reason <text>'
  return {
    path: ['visual', decision],
    usage: `visual ${decision} <baseline> ${reason}   ${decision} a proposed visual baseline; needs a human member token`,
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const id = arg(inv, 0, '<baseline>')
      const api = await connect()
      const b = await api.send<BaselineView>('POST', path('visual', 'baselines', id, decision), {
        reason: text(inv, 'reason'),
      })
      return {
        failures: [],
        body: [fmt`baseline ${b.id} of ${b.target} ${b.state} by ${b.decidedBy}`],
        next: 'devrounds visual show',
      }
    },
  }
}

// The visual gate (visual/service.ts, P4 design §2.D 26): a run of a job type like roadmap/fixtures/job-types/
// visual-check.yaml checks the targets of a repo file; members read them, and only a human approves a baseline.
const visualCommands: Spec[] = [
  {
    path: ['visual', 'check'],
    usage:
      'visual check <file> --cwd <repo> [--target <key>]...   capture the targets of a visual file with the pinned ' +
      'browser and compare each with its approved baseline; runs inside a run whose job type has the artifact hub ' +
      'family (its DEVROUNDS_HUB_TOKEN); exits 1 when a target changed or has no approved baseline for this browser',
    args: 1,
    options: { cwd: str, target: many },
    run: async (inv, _connect, deps) => {
      const cwd = await repoDir(inv)
      const name = arg(inv, 0, '<file>')
      const source = await readFile(resolve(cwd, name), 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: name, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      const file = parseVisualFile(source)
      let targets = visualTargets(file)
      const only = list(inv, 'target')
      if (only) {
        const unknown = only.filter((key) => !targets.some((t) => t.key === key))
        if (unknown.length > 0) fail('DR101', { path: '--target', reason: `${unknown.join(', ')} is not in ${name}` })
        targets = targets.filter((t) => only.includes(t.key))
      }
      // The run's own token is what ties the pictures to this run; an agent's member token holds no run.
      const token =
        deps.env[HUB_TOKEN_VAR] ??
        fail('DR101', {
          path: HUB_TOKEN_VAR,
          reason: 'is not set; visual check runs inside a run whose job type has `hub: { families: [artifact] }`',
        })
      const jobs: CaptureJob[] = []
      for (const t of targets) {
        if (t.spec.kind === 'file') await checkRepoFile(cwd, t.spec.ref)
        jobs.push({ key: t.key, spec: t.spec, url: t.spec.kind === 'file' ? undefined : targetUrl(file, t.spec) })
      }
      // Loaded here: the browser driver is the only heavy module of the CLI.
      const capture =
        deps.capture ??
        (async (j, repo) => (await import('../providers/playwright/capture.ts')).captureTargets(j, repo))
      const shot = await capture(jobs, cwd)
      const config = await loadCliConfig({ ...deps.env, [ENV.token]: token }, deps.configPath, text(inv, 'project'))
      const api = apiFor(config, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      const results: CheckView[] = []
      for (const t of targets) {
        const png = shot.shots.get(t.key) ?? fail('DR101', { path: `target ${t.key}`, reason: 'was not captured' })
        results.push(
          await api.send<CheckView>('POST', '/visual/checks', {
            target: t.key,
            spec: t.spec,
            threshold: t.threshold,
            engine: shot.engine,
            png: png.toString('base64'),
          }),
        )
      }
      return visualCheckShow(results)
    },
  },
  {
    path: ['visual', 'show'],
    usage: 'visual show   visual targets with their last result, approved baselines and open proposals',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const { targets } = await api.get<{ targets: TargetView[] }>('/visual')
      const body: string[] = []
      for (const t of targets) {
        const last =
          t.last === null
            ? 'never checked'
            : fmt`last ${t.last.outcome} ${pct(t.last.ratio)} run ${t.last.run} ${t.last.at}`
        body.push(fmt`${t.key} · ${specLine(t.spec)} · threshold ${t.threshold} % · ${last}`)
        body.push(...t.approved.map(baselineLine), ...t.proposed.map(baselineLine))
      }
      const open = targets.flatMap((t) => t.proposed)
      return {
        failures: open.map((b) => fmt`baseline ${b.id} of ${b.target} waits for a human approval`),
        body: body.length > 0 ? body : ['no visual targets checked yet'],
        next:
          open.length > 0 ? `devrounds visual approve ${shellArg(open[0].id)} --reason <text>` : 'devrounds plan show',
      }
    },
  },
  visualDecision('approve'),
  visualDecision('reject'),
]

// The integration hub (engines/hub): providers and their settings, and the audit of calls. Never a value: calls show
// argument names with digests, providers the names of the secrets they still lack.
type BlueprintJson = {
  key: string
  version: number
  title: string
  description: string
  options: Record<string, { values: string[]; default: string; description: string }>
}

type ModuleJson = {
  id: string
  version: number
  title: string
  description: string
  requires: string[]
  options: BlueprintJson['options']
}

const blueprintCommands: Spec[] = [
  {
    path: ['blueprint', 'list'],
    usage: 'blueprint list   the blueprints a project can start from',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const { blueprints } = await (await connect()).blueprints().get<{ blueprints: BlueprintJson[] }>('/')
      return {
        failures: [],
        body: blueprints.map((b) => fmt`${b.key} v${b.version}  ${b.title}: ${b.description}`),
        next: blueprints[0] ? `devrounds blueprint show ${blueprints[0].key}` : 'devrounds --help',
      }
    },
  },
  {
    path: ['blueprint', 'show'],
    usage: 'blueprint show <key>   a blueprint with its options and their values',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<key>')
      const api = (await connect()).blueprints()
      const b = await api.get<BlueprintJson>(path(key))
      const { modules } = await api.get<{ modules: ModuleJson[] }>(path(key, 'modules'))
      const body = [fmt`${b.key} v${b.version}  ${b.title}`, b.description]
      for (const [name, o] of Object.entries(b.options)) {
        body.push(fmt`  --option ${name}=<${o.values.join('|')}> (default ${o.default})  ${o.description}`)
      }
      for (const m of modules) {
        const needs = m.requires.length > 0 ? fmt` (needs ${m.requires.join(', ')})` : ''
        body.push(fmt`  --module ${m.id} v${m.version}${needs}  ${m.title}: ${m.description}`)
        for (const [name, o] of Object.entries(m.options)) {
          body.push(fmt`    --option ${m.id}.${name}=<${o.values.join('|')}> (default ${o.default})  ${o.description}`)
        }
      }
      return {
        failures: [],
        body,
        next: `devrounds project new --blueprint ${key} --key <key> --name <name> --repo <owner/name>`,
      }
    },
  },
  {
    path: ['project', 'new'],
    usage:
      'project new --blueprint <key> --key <project key> --name <name> --repo <owner/name> [--option k=v]... ' +
      '[--module <id>]... [--provider <id>]   start a project from a blueprint in an empty repository: first commit, ' +
      'plan, job types, conventions (human members only); a module option is `--option <module>.<name>=v`',
    args: 0,
    options: { blueprint: str, key: str, name: str, repo: str, option: many, module: many, provider: str },
    run: async (inv, connect) => {
      const blueprint = text(inv, 'blueprint') ?? fail('DR101', { path: '--blueprint', reason: 'is required' })
      const key = text(inv, 'key') ?? fail('DR101', { path: '--key', reason: 'is required' })
      const name = text(inv, 'name') ?? fail('DR101', { path: '--name', reason: 'is required' })
      const repo = text(inv, 'repo') ?? fail('DR101', { path: '--repo', reason: 'is required' })
      const api = await connect()
      const made = await api.blueprints().send<{
        project: string
        blueprint: string
        version: number
        options: Record<string, string>
        modules: { id: string; version: number }[]
        repo: string
        commit: string
        files: number
        gateFile: string
      }>('POST', path(blueprint, 'projects'), {
        key,
        name,
        repo,
        ...(inv.values.option !== undefined && { options: pairs(inv, 'option') }),
        ...(inv.values.module !== undefined && { modules: inv.values.module }),
        ...(text(inv, 'provider') !== undefined && { provider: text(inv, 'provider') }),
      })
      return {
        failures: [],
        body: [
          fmt`project ${made.project} started from ${made.blueprint} v${made.version} in ${made.repo}: ${made.files} files, commit ${made.commit}`,
          fmt`options ${Object.entries(made.options)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')}`,
          ...made.modules.map((m) => fmt`module ${m.id} v${m.version}`),
        ],
        next: `devrounds gate run ${made.gateFile} --cwd <checkout of ${made.repo}> --project ${made.project} --wait`,
      }
    },
  },
  {
    path: ['project', 'module', 'add'],
    usage:
      'project module add <id> [--option k=v]... [--provider <id>] [--dry-run --out <dir>]   propose a module of the ' +
      "project's blueprint as a pull request that only adds files (human members only); --dry-run writes the files " +
      'under --out instead and touches no repository',
    args: 1,
    options: { option: many, provider: str, 'dry-run': { type: 'boolean' }, out: str },
    run: async (inv, connect) => {
      const id = arg(inv, 0, '<id>')
      const dryRun = inv.values['dry-run'] === true
      const out = text(inv, 'out')
      if (dryRun !== (out !== undefined)) {
        fail('DR101', { path: dryRun ? '--out' : '--dry-run', reason: '--dry-run and --out go together' })
      }
      const api = await connect()
      const added = await api.modules().send<{
        module: string
        version: number
        options: Record<string, string>
        files: { path: string; content: string }[]
        proposal?: { branch: string; commit: string; pullRequest: number; url: string }
      }>('POST', '/', {
        project: api.project,
        module: id,
        ...(inv.values.option !== undefined && { options: pairs(inv, 'option') }),
        ...(dryRun && { dryRun }),
        ...(text(inv, 'provider') !== undefined && { provider: text(inv, 'provider') }),
      })
      if (out !== undefined) {
        for (const file of added.files) {
          const target = resolve(out, ...file.path.split('/'))
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, file.content)
        }
        return {
          failures: [],
          body: [fmt`wrote ${added.files.length} files of module ${added.module} v${added.version} under ${out}`],
          next: `devrounds project module add ${shellArg(id)}`,
        }
      }
      const proposal = added.proposal
      return {
        failures: [],
        body: [
          fmt`module ${added.module} v${added.version} proposed: ${added.files.length} files on ${proposal?.branch ?? ''}, commit ${proposal?.commit ?? ''}`,
          fmt`pull request #${proposal?.pullRequest ?? 0} ${proposal?.url ?? ''}`,
        ],
        next: 'devrounds project module list',
      }
    },
  },
  {
    path: ['project', 'module', 'list'],
    usage: 'project module list   the modules of the project and the pull request of a proposed one',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const { modules } = await api
        .modules()
        .get<{ modules: { module: string; version: number; state: string; pullRequest: number | null }[] }>('/', {
          project: api.project,
        })
      return {
        failures: [],
        body:
          modules.length > 0
            ? modules.map(
                (m) =>
                  fmt`${m.module} v${m.version} ${m.state}${m.pullRequest === null ? '' : fmt` · pull request #${m.pullRequest}`}`,
              )
            : ['no modules'],
        next: 'devrounds project module add <id>',
      }
    },
  },
]

const hubCommands: Spec[] = [
  {
    // Upload is the artifact_put hub tool a run calls (engines/storage/tool.ts), never this CLI: a member token holds
    // no run to attach the artifact to.
    path: ['artifact', 'list'],
    usage:
      'artifact list [--run <id>] [--task <key>] [--kind <kind>]   artifacts of the project, newest first, with ' +
      'their visibility and expiry',
    args: 0,
    options: { run: str, task: str, kind: str },
    run: async (inv, connect) => {
      const api = await connect()
      const { artifacts } = await api.get<{ artifacts: ArtifactView[] }>('/artifacts', {
        run: text(inv, 'run'),
        task: text(inv, 'task'),
        kind: text(inv, 'kind'),
      })
      return {
        failures: [],
        body:
          artifacts.length > 0
            ? artifacts.map(
                (a) =>
                  fmt`${a.id} ${a.kind} ${a.name} ${a.bytes} B · ${a.visibility} · run ${a.run}` +
                  (a.expiresAt === null ? ' · kept' : fmt` · expires ${a.expiresAt}`) +
                  (a.url === null ? '' : fmt` · ${a.url}`),
              )
            : ['no artifacts'],
        next: 'devrounds run show <id>',
      }
    },
  },
  {
    path: ['provider', 'list'],
    usage: 'provider list [--project <key>]   hub providers: ready or what they lack, tools with risk, last call',
    args: 0,
    options: { project: str },
    run: async (inv, connect) => {
      const api = await connect()
      const { providers } = await api
        .providers()
        .get<{ providers: ProviderView[] }>('/', { project: text(inv, 'project') })
      const body: string[] = []
      for (const p of providers) {
        const lacks = [
          ...p.missingSecrets.map((name) => `secret ${name}`),
          ...(p.notReady === null ? [] : [p.notReady]),
        ]
        const state = !p.enabled ? 'disabled' : lacks.length > 0 ? `not ready: ${lacks.join(', ')}` : 'ready'
        const last =
          p.lastCall === null
            ? 'never called'
            : fmt`last call ${p.lastCall.at} ${p.lastCall.tool} ${p.lastCall.outcome}`
        body.push(
          fmt`${p.engine}/${p.provider} v${p.version}  ${state} · ${last} · 24h ${p.calls24h} calls, ${p.errors24h} failed`,
        )
        for (const t of p.tools) body.push(fmt`  ${t.name} (${t.risk})`)
      }
      return { failures: [], body, next: 'devrounds provider set <engine>/<provider> --config KEY=value' }
    },
  },
  {
    path: ['provider', 'set'],
    usage:
      'provider set <engine>/<provider> [--enable|--disable] [--config KEY=value]...   change a provider (human ' +
      'members only); --config replaces all its settings',
    args: 1,
    options: { enable: { type: 'boolean' }, disable: { type: 'boolean' }, config: many },
    run: async (inv, connect) => {
      const ref = arg(inv, 0, '<engine>/<provider>')
      const [engine, provider, ...rest] = ref.split('/')
      if (!engine || !provider || rest.length > 0)
        fail('DR101', { path: '<engine>/<provider>', reason: `${ref} is not engine/provider` })
      if (inv.values.enable === true && inv.values.disable === true) {
        fail('DR101', { path: '--enable', reason: 'cannot go with --disable' })
      }
      const enabled = inv.values.enable === true ? true : inv.values.disable === true ? false : undefined
      const config = pairs(inv, 'config')
      if (enabled === undefined && config === undefined) {
        fail('DR101', { path: '--config', reason: 'or --enable or --disable is required' })
      }
      const api = await connect()
      const { provider: view } = await api
        .providers()
        .send<{ provider: ProviderView }>('PUT', path(engine, provider), { enabled, config })
      return {
        failures: [],
        body: [
          fmt`${view.engine}/${view.provider} ${view.enabled ? 'enabled' : 'disabled'} · config ${JSON.stringify(view.config)}`,
        ],
        next: 'devrounds provider list',
      }
    },
  },
  {
    path: ['hub', 'calls'],
    usage:
      'hub calls [--run <id>] [--task <key>] [--tool <name>] [--limit <n>] [--cursor <n>]   hub tool calls, newest ' +
      'first: outcome, error code and the provider requests, never values',
    args: 0,
    pages: true,
    options: { run: str, task: str, tool: str, limit: str },
    run: async (inv, connect) => {
      const api = await connect()
      const limit = integer(inv, 'limit', 1)
      const { calls } = await api.hub().get<{ calls: HubCallView[] }>('/calls', {
        run: text(inv, 'run'),
        task: text(inv, 'task'),
        tool: text(inv, 'tool'),
        limit: limit === undefined ? undefined : String(limit),
      })
      const body: string[] = []
      for (const c of calls) {
        const why = c.errorCode === null ? '' : ` ${c.errorCode}`
        // No run: a member's read from the web (POST /api/hub/reads).
        const by = c.run === null ? `member ${c.member} (web)` : `run ${c.run}`
        body.push(fmt`${c.at}  ${c.tool} ${c.outcome}${why} · ${c.durationMs} ms · ${by} · task ${c.task ?? '-'}`)
        for (const r of c.requests) body.push(fmt`  ${r.method} ${r.url} ${r.status ?? 'no answer'} ${r.ms} ms`)
      }
      return { failures: [], body: body.length > 0 ? body : ['no hub calls'], next: 'devrounds provider list' }
    },
  },
]

// The webhook intake (engines/webhooks): triggers of the project, what the intake pulled, and the code host's state.
const webhookCommands: Spec[] = [
  {
    path: ['trigger', 'set'],
    usage:
      'trigger set <file.yaml>   set the trigger the document describes, replacing one with its key (human members ' +
      'only): which code host events start which flow, for which task',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here so a problem points at its line in the file; the server checks the document again.
      const t = await api.send<TriggerView>('POST', '/triggers', parseTriggerFile(yaml))
      return {
        failures: [],
        body: [fmt`trigger ${t.key} ${t.enabled ? 'enabled' : 'disabled'} · ${triggerLine(t)}`],
        next: 'devrounds trigger list',
      }
    },
  },
  {
    path: ['trigger', 'list'],
    usage: 'trigger list   the project triggers with what they matched in the last day',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const { triggers } = await api.get<{ triggers: TriggerView[] }>('/triggers')
      const body: string[] = []
      for (const t of triggers) {
        const last =
          t.lastFire === null
            ? 'never fired'
            : fmt`last ${t.lastFire.at} ${t.lastFire.subject} ${t.lastFire.outcome}${t.lastFire.errorCode ? ` ${t.lastFire.errorCode}` : ''}`
        body.push(fmt`${t.key}${t.enabled ? '' : ' (disabled)'} · ${triggerLine(t)} · 24h ${t.fires24h} · ${last}`)
      }
      return { failures: [], body: body.length > 0 ? body : ['no triggers'], next: 'devrounds webhook deliveries' }
    },
  },
  {
    path: ['webhook', 'deliveries'],
    usage:
      'webhook deliveries [--event <name>] [--repo <owner/name>] [--limit <n>]   stored deliveries, newest first: ' +
      'whether the signature held and what each fired',
    args: 0,
    options: { event: str, repo: str, limit: str },
    run: async (inv, connect) => {
      const api = await connect()
      const limit = integer(inv, 'limit', 1)
      const { deliveries } = await api.tenant().get<{ deliveries: DeliveryView[] }>('/webhooks/deliveries', {
        event: text(inv, 'event'),
        repo: text(inv, 'repo'),
        limit: limit === undefined ? undefined : String(limit),
      })
      const body: string[] = []
      for (const d of deliveries) {
        const what = d.action === null ? d.event : `${d.event}.${d.action}`
        const sig = d.signatureOk ? '' : ' UNVERIFIED'
        body.push(
          fmt`${d.pulledAt}  ${d.provider} ${what}${sig} · ${d.origin} · ${d.repo ?? '-'} · ${d.project ?? 'no project'} · ${d.note ?? ''}`,
        )
        for (const f of d.fires) {
          body.push(
            fmt`  ${f.trigger} ${f.subject} ${f.outcome}${f.flowRun ? ` run ${f.flowRun}` : ''}${f.errorCode ? ` ${f.errorCode}` : ''}`,
          )
        }
      }
      return { failures: [], body: body.length > 0 ? body : ['no deliveries'], next: 'devrounds webhook status' }
    },
  },
  {
    path: ['webhook', 'status'],
    usage: 'webhook status   whether the intake works: relays, the last pull and reconciliation, the last day',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const s = await api.tenant().get<WebhookStatusView>('/webhooks/status')
      const failures: string[] = []
      const body: string[] = []
      for (const r of s.relays) {
        body.push(fmt`relay ${r.provider} ${r.enabled ? 'enabled' : 'disabled'}${r.configured ? '' : ' · no url'}`)
      }
      for (const [name, p] of [
        ['pull', s.pull],
        ['reconcile', s.reconcile],
      ] as const) {
        const overdue = p.overdue ? ` · overdue (every ${p.everyS} s)` : ''
        body.push(
          fmt`${name} last ${p.at ?? 'never'} · ok ${p.okAt ?? 'never'}${p.error ? ` · failing ${p.error.code}` : ''}${overdue}`,
        )
        if (p.error) {
          // The reason (already redacted of vault values) is what tells a full backlog from a missing permission.
          const reason = typeof p.error.data.reason === 'string' ? `: ${p.error.data.reason}` : ''
          failures.push(fmt`${name} failing with ${p.error.code}${reason}`)
        }
        if (p.overdue) failures.push(fmt`${name} overdue: last pass ${p.at}, every ${p.everyS} s; is serve running?`)
      }
      body.push(fmt`24h ${s.deliveries24h} deliveries, ${s.unverified24h} unverified`)
      return { failures, body, next: 'devrounds webhook deliveries' }
    },
  },
  {
    path: ['vcs', 'repo', 'link'],
    usage:
      'vcs repo link <owner/name> --project <key> [--provider <id>]   route the repository events to the project ' +
      '(human members only); replaces an earlier link',
    args: 1,
    options: { provider: str },
    run: async (inv, connect) => {
      const api = await connect()
      const { repo } = await api.tenant().send<{ repo: RepoView }>('PUT', '/vcs/repos', {
        provider: text(inv, 'provider') ?? 'github',
        repo: arg(inv, 0, '<owner/name>'),
        project: api.project,
      })
      return { failures: [], body: [repoLine(repo)], next: 'devrounds vcs repos' }
    },
  },
  {
    path: ['vcs', 'repos'],
    usage: 'vcs repos   linked repositories: project, installation, permission drift, open pull requests',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const { repos } = await api.tenant().get<{ repos: RepoView[] }>('/vcs/repos')
      const failures = repos
        .filter((r) => r.installation && (r.installation.extra.length > 0 || r.installation.missing.length > 0))
        .map((r) => fmt`${r.repo} installation permissions drift from the manifest`)
      return {
        failures,
        body: repos.length > 0 ? repos.map(repoLine) : ['no linked repositories'],
        next: 'devrounds vcs repo link <owner/name> --project <key>',
      }
    },
  },
  {
    path: ['vcs', 'login'],
    usage:
      'vcs login [--provider <id>]   log in to the code host as yourself (human members only): open the printed ' +
      'address, enter the code; the token is then the vault secret the answer names, kept fresh by the control ' +
      'plane, for the job types a human grants it to',
    args: 0,
    options: { provider: str },
    run: async (inv, connect, deps) => {
      const api = (await connect()).tenant()
      const started = await api.send<LoginStartJson>('POST', '/vcs/login', { provider: text(inv, 'provider') })
      // On stderr while it lasts (the bin's progress), so the code shows before the wait for its approval.
      const prompt = `open ${started.verificationUri} and enter ${started.userCode} (before ${started.expiresAt})`
      deps.progress?.(prompt)
      const sleep = deps.sleep ?? pause
      let intervalS = started.intervalS
      for (;;) {
        await sleep(intervalS * 1000)
        const answer = await api.send<LoginAnswerJson>('POST', `/vcs/login/${encodeURIComponent(started.login)}`)
        if (answer.status === 'pending') {
          intervalS = answer.intervalS
          continue
        }
        return {
          failures: [],
          body: [
            fmt`logged in to ${answer.provider} as ${answer.account ?? 'an unknown account'}`,
            fmt`vault secret ${answer.secret} expires ${answer.expiresAt ?? 'never'}; the control plane refreshes it`,
          ],
          next: `devrounds secret grant ${answer.secret} --job-type <key>`,
        }
      }
    },
  },
  {
    path: ['vcs', 'prs'],
    usage:
      'vcs prs [--state open|closed|merged] [--limit <n>]   the project pull requests, most recently changed first',
    args: 0,
    options: { state: str, limit: str },
    run: async (inv, connect) => {
      const api = await connect()
      const limit = integer(inv, 'limit', 1)
      const { pullRequests } = await api.get<{ pullRequests: PullRequestView[] }>('/pull-requests', {
        state: text(inv, 'state'),
        limit: limit === undefined ? undefined : String(limit),
      })
      const body = pullRequests.map(
        (p) =>
          fmt`${p.repo}#${p.number} ${p.state}${p.draft ? ' draft' : ''} · ci ${p.ci ?? '-'} · review ${p.review ?? '-'} · task ${p.task ?? '-'} · ${p.title ?? ''}`,
      )
      return { failures: [], body: body.length > 0 ? body : ['no pull requests'], next: 'devrounds webhook deliveries' }
    },
  },
  {
    path: ['vcs', 'app'],
    usage:
      'vcs app --webhook-url <https://relay/hooks/...> [--name <app name>] [--url <homepage>] [--provider <id>] ' +
      '[--check]   the app manifest to register; --check compares it with the registered app',
    args: 0,
    options: { 'webhook-url': str, name: str, url: str, provider: str, check: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const view = await api.tenant().get<AppView>('/vcs/app', {
        provider: text(inv, 'provider'),
        webhook_url: text(inv, 'webhook-url') ?? fail('DR101', { path: '--webhook-url', reason: 'is required' }),
        name: text(inv, 'name'),
        url: text(inv, 'url'),
        check: inv.values.check === true ? 'true' : undefined,
      })
      const body = JSON.stringify(view.manifest, null, 2).split('\n')
      const failures: string[] = []
      if (view.registered) {
        const r = view.registered
        body.push(fmt`registered ${r.slug}`)
        for (const [what, names] of [
          ['permissions beyond the manifest', r.extra],
          ['permissions missing', r.missing],
          ['events beyond the manifest', r.events.extra],
          ['events missing', r.events.missing],
        ] as const) {
          if (names.length > 0) failures.push(fmt`${what}: ${names.join(', ')}`)
        }
      }
      return { failures, body, next: 'devrounds provider set vcs/<provider> --config app_id=<id>' }
    },
  },
]

function triggerLine(t: TriggerView): string {
  const actions = t.on.actions && t.on.actions.length > 0 ? `.${t.on.actions.join('|')}` : ''
  const debounce = t.debounceS > 0 ? ` · debounce ${t.debounceS}s` : ''
  return fmt`${t.on.provider} ${t.on.event}${actions} -> flow ${t.flow} · task ${t.task} · ${t.throttlePerH}/h${debounce}`
}

function repoLine(r: RepoView): string {
  const inst =
    r.installation === null
      ? 'no installation'
      : fmt`installation ${r.installation.id}${r.installation.suspended ? ' suspended' : ''}`
  return fmt`${r.provider} ${r.repo} -> ${r.project} · ${inst} · ${r.openPulls} open · linked by ${r.linkedBy}`
}

export const COMMANDS: Spec[] = [
  ...triageCommands,
  {
    path: ['login'],
    usage: 'login --url <url> --token <token> --project <key>   save ~/.devrounds/config.json',
    args: 0,
    options: { url: str, token: str, project: str },
    run: async (inv, _connect, deps) => {
      const need = (name: string) => text(inv, name) ?? fail('DR101', { path: `--${name}`, reason: 'is required' })
      const config = { url: need('url').replace(/\/+$/, ''), token: need('token'), project: need('project') }
      // Check the three values together before saving them: a typo shows up now, not in the next session.
      const plan = await apiFor(config, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS).get<PlanView>('/plan')
      await mkdir(dirname(deps.configPath), { recursive: true, mode: 0o700 })
      // The token never sits in a file others can read. The temp file is created empty and restricted first (on
      // Windows the 0600 mode is ignored and the file starts with the inherited ACL), only then gets the token, and
      // is renamed over the config (rename keeps its ACL and mode). Any failure removes it.
      const temp = `${deps.configPath}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, '', { mode: 0o600, flag: 'wx' })
        await restrictToOwner(temp)
        await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`)
        await rename(temp, deps.configPath)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
      return {
        failures: [],
        body: [
          fmt`logged in to ${config.url}, project ${plan.project.key} (${plan.project.name})`,
          `wrote ${deps.configPath}`,
        ],
        next: 'devrounds plan show',
      }
    },
  },
  {
    path: ['plan', 'show'],
    usage: 'plan show [--phase <key>] [--cursor <n>]',
    args: 0,
    pages: true,
    options: { phase: str },
    run: async (inv, connect) => {
      const api = await connect()
      const plan = await api.get<PlanView>('/plan')
      const phase = text(inv, 'phase')
      if (phase !== undefined && !plan.phases.some((p) => p.key === phase)) fail('DR201', { kind: 'phase', key: phase })
      const shown = planShow(plan, { phase })
      return { failures: [], ...shown }
    },
  },
  {
    path: ['plan', 'export'],
    usage: 'plan export [--out <file>]   without --out, prints the raw YAML (for redirecting)',
    args: 0,
    options: { out: str },
    run: async (inv, connect) => {
      const api = await connect()
      const yaml = await api.getText('/export')
      const out = text(inv, 'out')
      // Raw YAML on stdout must stay a valid file, so it skips agent output mode.
      if (out === undefined) return { failures: [], body: [], next: '', raw: yaml }
      await writeFile(out, yaml)
      return { failures: [], body: [`wrote ${out}`], next: `devrounds plan import ${shellArg(out)}` }
    },
  },
  {
    path: ['plan', 'import'],
    usage: 'plan import <file>',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const file = arg(inv, 0, '<file>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      const r = await api.send<ImportResult>('POST', '/import', yaml, 'text/yaml')
      // A mutation cannot page (running it again with --cursor would import again and report different lists), so
      // each list prints a bounded sample: 3 lists x 21 lines of at most ~200-byte keys stay under the body budget.
      const keys = (label: string, items: string[]) => {
        if (items.length === 0) return []
        const rest = items.length - IMPORT_SAMPLE
        const tail = rest > 0 ? [`  … and ${rest} more (devrounds plan show)`] : []
        return [`${label} (${items.length}):`, ...items.slice(0, IMPORT_SAMPLE).map((key) => `  ${key}`), ...tail]
      }
      return {
        failures: [],
        body: [
          ...keys('created', r.created),
          ...keys('updated', r.updated),
          fmt`unchanged: ${r.unchanged}`,
          ...keys('only in DevRounds (missing from the file)', r.onlyInDb),
        ],
        next: 'devrounds plan show',
      }
    },
  },
  {
    path: ['phase', 'add'],
    usage: 'phase add <key> --title <text> [--goal <text>] [--position <n>] [--criterion <text>]...',
    args: 1,
    options: { title: str, goal: str, position: str, criterion: many },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const result = await api.send<Mutation>('POST', '/phases', {
        key,
        title: text(inv, 'title'),
        goal: text(inv, 'goal') ?? '',
        position: integer(inv, 'position', 1),
        criteria: list(inv, 'criterion'),
      })
      return done(`added phase ${key}`, result)
    },
  },
  {
    path: ['phase', 'edit'],
    usage: 'phase edit <key> --reason <text> [--title <text>] [--goal <text>]',
    args: 1,
    options: { title: str, goal: str, reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const body = { title: text(inv, 'title'), goal: text(inv, 'goal'), reason: text(inv, 'reason') }
      return done(`edited phase ${key}`, await api.send<Mutation>('PATCH', path('phases', key), body))
    },
  },
  {
    path: ['phase', 'move'],
    usage: 'phase move <key> --position <n> --reason <text>',
    args: 1,
    options: { position: str, reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const body = { position: integer(inv, 'position', 1), reason: text(inv, 'reason') }
      return done(`moved phase ${key}`, await api.send<Mutation>('POST', path('phases', key, 'move'), body))
    },
  },
  {
    path: ['phase', 'close'],
    usage: 'phase close <key>',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      return done(`closed phase ${key}`, await api.send<Mutation>('POST', path('phases', key, 'close')))
    },
  },
  {
    path: ['phase', 'reopen'],
    usage: 'phase reopen <key> --reason <text>',
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const body = { reason: text(inv, 'reason') }
      return done(`reopened phase ${key}`, await api.send<Mutation>('POST', path('phases', key, 'reopen'), body))
    },
  },
  dependency('phase', 'add'),
  dependency('phase', 'rm'),
  {
    path: ['task', 'add'],
    usage:
      'task add <key> --title <text> [--phase <key>] [--parent <task>] [--description <text>] [--assignee <name>]\n' +
      '      [--estimate <hours>] [--criterion <text>]... [--blocked-by <task>]...',
    args: 1,
    options: {
      title: str,
      phase: str,
      parent: str,
      description: str,
      assignee: str,
      estimate: str,
      criterion: many,
      'blocked-by': many,
    },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const result = await api.send<Mutation>('POST', '/tasks', {
        key,
        title: text(inv, 'title'),
        phaseKey: text(inv, 'phase'),
        parentKey: text(inv, 'parent'),
        description: text(inv, 'description'),
        assigneeName: text(inv, 'assignee'),
        estimateHours: hours(text(inv, 'estimate')) ?? undefined,
        criteria: list(inv, 'criterion'),
        blockedBy: list(inv, 'blocked-by'),
      })
      return done(`added task ${key}`, result, `devrounds task start ${shellArg(key)}`)
    },
  },
  {
    path: ['task', 'open-finding'],
    usage:
      'task open-finding --source-key <key> --title <text> [--description <text>] [--criterion <text>]...\n' +
      '      opens an F- task, or names the open task of that source key',
    args: 0,
    options: { 'source-key': str, title: str, description: str, criterion: many },
    run: async (inv, connect) => {
      const api = await connect()
      const sourceKey = text(inv, 'source-key') ?? fail('DR101', { path: '--source-key', reason: 'is required' })
      const result = await api.send<{ key: string; created: boolean; eventId: string | null }>('POST', '/findings', {
        sourceKey,
        title: text(inv, 'title'),
        description: text(inv, 'description'),
        criteria: list(inv, 'criterion'),
      })
      // An already open task may be started already, so only a new one points at `task start`.
      if (result.created) {
        return {
          failures: [],
          body: [fmt`opened ${result.key} ${text(inv, 'title')}`],
          next: `devrounds task start ${shellArg(result.key)}`,
        }
      }
      return { failures: [], body: [fmt`already open ${result.key} ${sourceKey}`], next: 'devrounds plan show' }
    },
  },
  workTask(
    'new',
    'task new --title <text> [--description <text>] [--criterion <text>]... [--item-kind <kind>]\n' +
      '      opens a T- work task linked to no issue (link one later with link add); --item-kind: bug, idea, feature,\n' +
      '      chore or question',
  ),
  workTask(
    'from-issue',
    'task from-issue --kind <kind> --ref <ref> --title <text> [--description <text>] [--criterion <text>]...\n' +
      '      [--item-kind <kind>]\n' +
      '      opens the T- work task of an issue of a tracker (e.g. --kind linear --ref FLOWS-123), linked to it,\n' +
      '      or names the open task of that issue; run flows on it with flow run <flow> --task T-NNNN',
  ),
  {
    path: ['task', 'edit'],
    usage:
      'task edit <task> --reason <text> [--title <text>] [--description <text>] [--phase <key>|none]\n' +
      '      [--assignee <name>|none] [--estimate <hours>|none]',
    args: 1,
    options: { title: str, description: str, phase: str, assignee: str, estimate: str, reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const result = await api.send<Mutation>('PATCH', path('tasks', key), {
        title: text(inv, 'title'),
        description: text(inv, 'description'),
        phaseKey: orNull(text(inv, 'phase')),
        assigneeName: orNull(text(inv, 'assignee')),
        estimateHours: hours(text(inv, 'estimate')),
        reason: text(inv, 'reason'),
      })
      return done(`edited task ${key}`, result)
    },
  },
  taskTransition('start', 'in_progress', (key, r) =>
    r.openCriteria ? `devrounds criterion check ${key} --evidence <evidence>` : `devrounds task done ${key}`,
  ),
  taskTransition('done', 'done'),
  taskTransition('block', 'blocked'),
  taskTransition('cancel', 'cancelled'),
  {
    path: ['task', 'reopen'],
    usage: 'task reopen <task> --reason <text>   done or blocked -> in_progress, cancelled -> todo',
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task>')
      const plan = await api.get<PlanView>('/plan')
      const task = [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased].find((t) => t.key === key)
      if (!task) fail('DR201', { kind: 'task', key })
      const to = task.state === 'cancelled' ? 'todo' : 'in_progress'
      const result = await api.send<Mutation>('POST', path('tasks', key, 'transition'), {
        to,
        reason: text(inv, 'reason'),
      })
      return done(`${key} ${to}`, result)
    },
  },
  dependency('task', 'add'),
  dependency('task', 'rm'),
  {
    path: ['criterion', 'add'],
    usage: 'criterion add <task|phase> --text <text>',
    args: 1,
    options: { text: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task|phase>')
      const { body } = await target(api, key)
      const result = await api.send<Mutation>('POST', '/criteria', { ...body, text: text(inv, 'text') })
      return done(`added a criterion to ${key}`, result)
    },
  },
  {
    path: ['criterion', 'check'],
    usage:
      'criterion check <task|phase> [<n>] --evidence commit:<sha>|gate:<name>|url:<http(s) url>|note:<text>\n' +
      '      without <n>, checks the first open criterion',
    args: 2,
    options: { evidence: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task|phase>')
      // The service owns the evidence format (planning/service.ts EVIDENCE); the CLI passes it on as given.
      const evidence = text(inv, 'evidence')
      if (inv.args[1] !== undefined && !/^[1-9]\d*$/.test(inv.args[1])) {
        fail('DR101', { path: '<n>', reason: 'must be a criterion number from plan show' })
      }
      const { plan, body } = await target(api, key)
      let position = inv.args[1] === undefined ? undefined : Number(inv.args[1])
      if (position === undefined) {
        const holder = body.phaseKey
          ? plan.phases.find((p) => p.key === key)
          : [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased].find((t) => t.key === key)
        if (!holder) fail('DR201', { kind: 'task', key })
        position =
          holder.criteria.find((c) => !c.checked)?.position ??
          fail('DR101', { path: '<n>', reason: `${key} has no open criterion` })
      }
      const result = await api.send<Mutation>('POST', '/criteria/check', { ...body, position, evidence })
      return done(`checked criterion ${position} of ${key}`, result)
    },
  },
  {
    path: ['link', 'add'],
    usage: 'link add <task|phase> --kind <kind> --ref <ref> [--title <text>]',
    args: 1,
    options: { kind: str, ref: str, title: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<task|phase>')
      const { body } = await target(api, key)
      const result = await api.send<Mutation>('POST', '/links', {
        ...body,
        kind: text(inv, 'kind'),
        ref: text(inv, 'ref'),
        title: text(inv, 'title'),
      })
      return done(`linked ${key}`, result)
    },
  },
  {
    path: ['events'],
    usage: 'events [--after <id>] [--cursor <n>]',
    args: 0,
    pages: true,
    options: { after: str },
    run: async (inv, connect) => {
      const api = await connect()
      const after = text(inv, 'after')
      const events = await api.get<EventView[]>('/events', { afterId: after })
      const body = events.map((e) => {
        const subject = e.taskKey ?? e.phaseKey ?? ''
        const reason = e.reason ? `  reason: ${e.reason}` : ''
        return fmt`${e.id} ${e.at} ${e.actor} ${e.kind} ${subject}${reason}`.replace(/ +$/, '')
      })
      // Continue after the last event actually printed: when the body is cut, the later events of this page are
      // still unread and must not be skipped.
      const nextAfter = (shownEnd: number) => {
        const last = events[shownEnd - 1]?.id ?? after
        return last === undefined ? 'devrounds events' : `devrounds events --after ${shellArg(last)}`
      }
      return {
        failures: [],
        body: body.length > 0 ? body : ['no events'],
        next: nextAfter(events.length),
        nextFor: nextAfter,
      }
    },
  },
  {
    path: ['balance'],
    usage: 'balance [--week] [--cursor <n>]   per day (default) or per week, in the tenant time zone',
    args: 0,
    pages: true,
    options: { week: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const week = inv.values.week === true
      type Row = {
        periodStart: string
        done: number
        opened: number
        cancelled: number
        hoursInProgress: number
        avgCycleHours: number | null
      }
      const rows = await api.get<Row[]>('/balance', { period: week ? 'week' : 'day' })
      const body = rows.map(
        (r) =>
          fmt`${r.periodStart}  done ${r.done} · opened ${r.opened} · cancelled ${r.cancelled} · ` +
          fmt`in progress ${r.hoursInProgress} h · avg cycle ${r.avgCycleHours == null ? '-' : `${r.avgCycleHours} h`}`,
      )
      return { failures: [], body, next: 'devrounds plan show' }
    },
  },
  {
    path: ['usage'],
    usage:
      'usage   what the tenant used today (its local day) next to each limit; a limit is raised only by the operator ' +
      '(devrounds-admin tenant limit set)',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const usage = await api.tenant().get<TenantUsageJson>('/usage')
      const row = (name: string, used: string | number, key: keyof TenantUsageJson['limits'] | null) =>
        key === null ? `${name}: ${used}` : `${name}: ${used} of ${usage.limits[key]}`
      const failures = Object.entries(usage.limits)
        .filter(([key, max]) => DAILY_LIMIT_KEYS.has(key) && usedOf(usage, key) >= BigInt(max))
        .map(([key, max]) => `limit ${key} reached: ${usedOf(usage, key)} of ${max}`)
      return {
        failures,
        body: [
          `day ${usage.day}`,
          row('runs', usage.runs, null),
          row('run seconds', usage.run_seconds, null),
          row('machine minutes', usage.machine_minutes, 'machine_minutes_per_day'),
          row('log bytes', usage.log_bytes, 'log_bytes_per_day'),
          row('storage bytes', usage.storage_bytes, 'storage_bytes'),
          row('tokens in / out', `${usage.tokens_in} / ${usage.tokens_out}`, null),
          row('cost usd', usage.cost_usd, null),
          `other limits: ${usage.limits.api_requests_per_min} requests a minute, ${usage.limits.queued_jobs} queued jobs, ${usage.limits.machines} machines`,
        ],
        next: 'devrounds run list',
      }
    },
  },
  {
    path: ['indicators'],
    usage:
      'indicators [--gates|--conventions] [--period day|week] [--from <date>] [--to <date>] [--cursor <n>]   runs ' +
      'per local period and job type, in the tenant time zone; the failure classes of each row with failures first; ' +
      '--gates: pass rate, cache share and wall time per gate, red checks per job type; --conventions: conventions ' +
      'checks, hits per rule (blocking first), rules by kind and the checked rules that never fired',
    args: 0,
    pages: true,
    options: { gates: { type: 'boolean' }, conventions: { type: 'boolean' }, period: str, from: str, to: str },
    run: async (inv, connect) => {
      const api = await connect()
      const query = { period: text(inv, 'period'), from: text(inv, 'from'), to: text(inv, 'to') }
      if (inv.values.gates === true && inv.values.conventions === true) {
        fail('DR101', { path: '--conventions', reason: 'cannot be combined with --gates' })
      }
      if (inv.values.conventions === true) {
        return conventionsIndicatorsShow(await api.get<ConventionIndicators>('/indicators/conventions', query))
      }
      if (inv.values.gates === true) {
        const { gates, checks } = await api.get<{ gates: GateIndicatorRow[]; checks: CheckIndicatorRow[] }>(
          '/indicators/gates',
          query,
        )
        const pct = (value: number | null) => (value === null ? '-' : `${Math.round(value * 100)} %`)
        const red = checks.filter((c) => c.red > 0)
        return {
          failures: red.map((c) => fmt`${c.period} ${c.jobType} red ${c.red} of ${c.checks} checks`),
          body: [
            ...gates.map(
              (g) =>
                fmt`${g.period} ${g.gate}  gates ${g.gates} · passed ${g.passed} · failed ${g.failed} · ` +
                fmt`cancelled ${g.cancelled} · pass rate ${pct(g.passRate)} · cache hits ${pct(g.cacheHitShare)} · ` +
                `wall p50 ${ms(g.wallP50Ms)} p90 ${ms(g.wallP90Ms)}`,
            ),
            ...checks.map(
              (c) =>
                fmt`${c.period} ${c.jobType}  checks ${c.checks} · red ${c.red} · failed ${c.failed} · ` +
                fmt`cached ${c.cached}`,
            ),
            ...(gates.length === 0 ? ['no gate ended in this window'] : []),
          ],
          next: red.length > 0 ? 'devrounds run list --state failed' : 'devrounds indicators',
        }
      }
      const rows = await api.get<IndicatorRow[]>('/indicators', query)
      const failing = rows.filter((r) => Object.keys(r.failureClasses).length > 0)
      const failures = failing.map(
        (r) =>
          fmt`${r.period} ${r.jobType} failed ${r.failed}: ` +
          Object.entries(r.failureClasses)
            .map(([failureClass, n]) => fmt`${failureClass} ${n}`)
            .join(' · '),
      )
      const body = rows.map(
        (r) =>
          fmt`${r.period} ${r.jobType}  runs ${r.runs} · finished ${r.finished} · failed ${r.failed} · ` +
          fmt`skipped ${r.skipped} · retries ${r.retries} · requeues ${r.requeues} · ` +
          fmt`rated bad ${r.ratedBad}/${r.rated} · ` +
          `queue wait p50 ${ms(r.queueWaitP50Ms)} p90 ${ms(r.queueWaitP90Ms)} · ` +
          `admission p50 ${ms(r.admissionDelayP50Ms)} · run p50 ${ms(r.runTimeP50Ms)} p90 ${ms(r.runTimeP90Ms)} · ` +
          fmt`peak p50 ${mib(r.peakP50Bytes)} max ${mib(r.peakMaxBytes)} · cpu ${r.cpuSeconds} s`,
      )
      if (rows.length === 0) body.push('no runs ended in this window')
      return { failures, body, next: failing.length > 0 ? 'devrounds run list --state failed' : 'devrounds queue list' }
    },
  },
  {
    path: ['report', 'improvement'],
    usage:
      'report improvement [--day <date>] [--open-tasks]   one local day (default yesterday) against the 7 days ' +
      'before: findings first; --open-tasks opens an F- task per finding, once while it stays open',
    args: 0,
    options: { day: str, 'open-tasks': { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const report = await api.get<ImprovementReport>('/reports/improvement', { day: text(inv, 'day') })
      const { failures, body } = improvementShow(report)
      if (inv.values['open-tasks'] !== true) {
        const next =
          report.findings.length > 0
            ? `devrounds report improvement --day ${shellArg(report.day)} --open-tasks`
            : 'devrounds indicators'
        return { failures, body, next }
      }
      // One at a time: openFinding takes the project lock, so parallel calls would only queue on it. A refused finding
      // must not cost the ones after it (unclassified_share is always last), so each is tried; the command exits with
      // the CLI code of the first refusal, which the improvement-report job type classifies.
      const refused: string[] = []
      let exitCode: number | undefined
      for (const f of report.findings) {
        try {
          const opened = await api.send<{ key: string; created: boolean }>('POST', '/findings', {
            sourceKey: f.sourceKey,
            title: f.title,
            description: f.evidence,
            criteria: [FINDING_CRITERION],
          })
          body.push(
            opened.created ? fmt`opened ${opened.key} ${f.title}` : fmt`already open ${opened.key} ${f.sourceKey}`,
          )
        } catch (err) {
          const { output, exitCode: code } = failureOutput(err)
          refused.push(fmt`not opened ${f.sourceKey}: ${output.failures[0]}`)
          exitCode ??= code
        }
      }
      if (refused.length > 0) {
        // Opening again is safe: an open source key answers its task instead of a new one.
        const next = `devrounds report improvement --day ${shellArg(report.day)} --open-tasks`
        return { failures: [...refused, ...failures], body, next, exitCode }
      }
      return { failures, body, next: report.findings.length > 0 ? 'devrounds plan show' : 'devrounds indicators' }
    },
  },
  {
    path: ['report', 'measurement'],
    usage:
      'report measurement <task>   the correction loop on a finding: each measured change with its indicator ' +
      'before and after the merge, the verdict and the revert task; not improved first',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const task = arg(inv, 0, '<task>')
      const r = await api.get<{ measurements: MeasurementJson[] }>(path('findings', task, 'measurement'))
      return measurementShow(task, r.measurements)
    },
  },
  {
    // The machine half of Configurações › Slots de trabalho (P5-T63): the work-slot job runs it in the slot folder with
    // the machine's agent token (slots/machine.ts). A failure is reported too, so the card shows why.
    path: ['slot', 'exec'],
    usage:
      'slot exec <verb> <name> [--slug <slug>] [--tag <TAG>] [--force]   does one verb of a work slot on this machine ' +
      'and reports it (refresh, start, stop, reset-db, handoff, delete, health)',
    args: 2,
    options: { slug: str, tag: str, force: { type: 'boolean' } },
    run: async (inv, connect) => {
      const verb = arg(inv, 0, '<verb>')
      if (!(SLOT_VERBS as readonly string[]).includes(verb))
        fail('DR101', { path: '<verb>', reason: `must be one of ${SLOT_VERBS.join(', ')}` })
      const name = arg(inv, 1, '<name>')
      const api = await connect()
      const known = await api.get<Omit<SlotJob, 'verb' | 'branchPrefix'>>(path('slots', name, 'job'))
      const job: SlotJob = {
        ...known,
        verb: verb as SlotVerb,
        slug: text(inv, 'slug'),
        tag: text(inv, 'tag'),
        force: inv.values.force === true,
        branchPrefix: process.env.DEVROUNDS_BRANCH_PREFIX ?? '',
      }
      try {
        const report = await runVerb(job)
        await api.send('PUT', path('slots', name, 'report'), report)
        return { failures: [], body: [`${verb} ${name}: ok`], next: '' }
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000)
        await api.send('PUT', path('slots', name, 'report'), {
          verb,
          lastError: message,
          ...(verb === 'refresh' ? { state: 'failed' } : {}),
        })
        return { failures: [], body: [`${verb} ${name} falhou: ${message}`], next: '', exitCode: 1 }
      }
    },
  },
  {
    // The work-slot-tick schedule: reads again, and refreshes, the slots that are due (slots/service.ts tickSlots).
    path: ['slot', 'tick'],
    usage: 'slot tick   queues the reading or refresh of every work slot that is due',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const r = await api.send<{ queued: { name: string; verb: string }[] }>('POST', path('slots', 'tick'))
      return { failures: [], body: r.queued.map((q) => `${q.verb} ${q.name}`), next: '' }
    },
  },
  {
    // Local to the machine, no API: the worktree-delete job runs it (machines/worktree-remove.ts).
    path: ['worktree', 'remove'],
    usage:
      'worktree remove <path> [--pr-head <sha>]   cleans the devlanes lane of the worktree, then removes the linked worktree checked clean (exit 3 when a check or the lane clean keeps it); with --pr-head, only without commits after it, and its local branch too',
    args: 1,
    options: { 'pr-head': str },
    run: async (inv) => {
      const path = arg(inv, 0, '<path>')
      const steps: string[] = []
      const result = await removeWithLane(
        path,
        { prHead: text(inv, 'pr-head') },
        { keepLive: false, log: (line) => steps.push(line) },
      )
      if (!result.removed)
        return { failures: [], body: [...steps, `pulada: ${result.reason}`], next: '', exitCode: SKIPPED_EXIT }
      return {
        failures: [],
        body: [
          ...steps,
          `apagada: ${path}${result.lane ? ` com a lane ${result.lane}` : ''}${result.branch ? ` e a branch ${result.branch}` : ''}`,
        ],
        next: '',
      }
    },
  },
  {
    // The worktree-sweep job's command (machines/worktree-sweep.ts): runs on the machine, from the repository, and reads
    // the project's pull requests, live runs and slots from the control plane.
    path: ['worktree', 'sweep'],
    usage:
      'worktree sweep [--under <dir>] [--lane-db <prefix> --postgres-container <name> [--db-user <user>]] [--dry-run]   ' +
      'cleans the lane, then removes the folder, of each worktree of this repository whose branch has a merged pull ' +
      'request, then drops lane databases no lane owns; only while ~/.devrounds/worktree-sweep-on exists, else it ' +
      'prints what it would do',
    args: 0,
    options: {
      under: str,
      'lane-db': str,
      'postgres-container': str,
      'db-user': str,
      'dry-run': { type: 'boolean' },
    },
    run: async (inv, connect) => {
      const prefix = text(inv, 'lane-db')
      const container = text(inv, 'postgres-container')
      if ((prefix === undefined) !== (container === undefined))
        fail('DR101', { path: '--lane-db', reason: 'goes with --postgres-container' })
      const api = await connect()
      // Open ones too: an open pull request of the branch keeps its worktree (worktree-sweep.ts PR_RANK).
      const pulls = (
        await Promise.all(
          ['open', 'merged'].map((state) =>
            api.get<{ pullRequests: PullRequestView[] }>('/pull-requests', { state, limit: '200' }),
          ),
        )
      ).flatMap((r) => r.pullRequests)
      const env = await api.get<{ worktrees: { cwd: string; live: unknown[] }[] }>('/environments')
      const slots = await api.get<SlotsView>('/slots')
      const steps: string[] = []
      const report = await sweepWorktrees({
        cwd: resolve('.'),
        under: text(inv, 'under') ?? null,
        db: prefix && container ? { prefix, container, user: text(inv, 'db-user') ?? 'postgres' } : null,
        pulls,
        inUse: new Set(env.worktrees.filter((w) => w.live.length > 0).map((w) => normalizeCwd(w.cwd))),
        slots: new Set(slots.slots.map((s) => normalizeCwd(s.path))),
        dryRun: inv.values['dry-run'] === true,
        // The lane clean and dropdb lines, so the run log shows what devlanes and Docker answered.
        log: (line) => steps.push(line),
      })
      const mode = report.apply ? '' : 'prévia: '
      const body = [
        ...steps,
        ...report.candidates.map(
          (c) =>
            `${mode}${c.name} (PR #${c.pr}${c.lane ? `, lane ${c.lane}` : ''}): ${c.outcome ?? (c.skip === null ? 'sairia' : `pulada: ${c.skip}`)}`,
        ),
        ...report.orphanDbs.map((d) => `${mode}banco ${d.name} (${d.why}): ${d.outcome ?? 'sairia'}`),
        `${report.candidates.length} worktree(s) mergeada(s), ${report.orphanDbs.length} banco(s) órfão(s)${report.apply ? '' : `; sem ~/.devrounds/${SWEEP_OPT_IN} nada foi apagado`}`,
      ]
      return { failures: [], body, next: '' }
    },
  },
  {
    // Local to the machine, no API: provider devlanes' environment probe (environments/devlanes.ts), which the executor
    // runs in the run's cwd and reads as JSON. devlanes' own exit code passes through (1 while a lane has failed).
    path: ['environment', 'probe'],
    usage:
      'environment probe   prints devlanes status --json for this directory with each serving unit asked over HTTP; one that answers nothing or 5xx reads unhealthy',
    args: 0,
    options: {},
    run: async () => {
      const r = await new Promise<{ code: number; stdout: string }>((done) =>
        execFile(
          'devlanes',
          ['status', '--json'],
          { windowsHide: true, maxBuffer: 8 << 20, env: { ...process.env, DEVLANES_NO_UI: '1' } },
          (err, stdout) => done({ code: err === null ? 0 : typeof err.code === 'number' ? err.code : 1, stdout }),
        ),
      )
      let status: unknown
      try {
        status = JSON.parse(r.stdout)
      } catch {
        // Not JSON: the executor's reading says so, from devlanes' own words.
        return { failures: [], body: [], next: '', raw: r.stdout, exitCode: r.code }
      }
      return {
        failures: [],
        body: [],
        next: '',
        raw: `${JSON.stringify(await withHealth(status))}\n`,
        exitCode: r.code,
      }
    },
  },
  {
    path: ['machine', 'pair-code'],
    usage: 'machine pair-code --name <machine>   human members only; the code works once, within 10 minutes',
    args: 0,
    options: { name: str },
    run: async (inv, connect) => {
      const api = await connect()
      const name = text(inv, 'name') ?? fail('DR101', { path: '--name', reason: 'is required' })
      const r = await api.machines().send<PairingCode>('POST', '/pairing-codes', { name }, undefined, { retry: false })
      return {
        failures: [],
        body: [fmt`pairing code for machine ${r.machineName}: ${r.code}`, fmt`expires at ${r.expiresAt}`],
        next: `devrounds-executor pair --url ${shellArg(api.url)} --code ${r.code}`,
      }
    },
  },
  {
    path: ['machine', 'list'],
    usage: 'machine list [--cursor <n>]',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const machines = await api.machines().get<MachineView[]>('/')
      const body = machines.map(
        (m) =>
          fmt`${m.name}  ${m.connected ? 'connected' : 'offline'} · ${m.os} · executor ${m.executorVersion} · ` +
          `last seen ${m.lastSeenAt ?? 'never'}`,
      )
      return {
        failures: [],
        body: body.length > 0 ? body : ['no machines'],
        next: body.length > 0 ? 'devrounds plan show' : 'devrounds machine pair-code --name <machine>',
      }
    },
  },
  {
    path: ['machine', 'browser'],
    usage: 'machine browser <name>   the browser pool of the machine hub: browsers, contexts by run, memory',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const name = arg(inv, 0, '<name>')
      const r = await api.machines().get<BrowserPoolView>(path(name, 'browser'))
      const mb = (bytes: number | null | undefined) => (bytes == null ? '?' : `${Math.round(bytes / 1048576)} MiB`)
      if (r.hub === null) {
        return {
          failures: [fmt`machine ${r.machine} has no running hub`],
          body: [],
          next: fmt`devrounds run start hub --cwd <dir> --machine ${r.machine}`,
        }
      }
      const job = r.job
        ? `job ${r.job.members} processes, ${mb(r.job.privateBytes)} now, peak ${mb(r.job.peakBytes)}`
        : 'job not reported yet'
      // The hub reports its pool only while a run uses the browser, so an idle hub has no estimate to show.
      const estimate =
        r.reportedAt === null ? 'no browser used since the hub started' : `pool estimate ${mb(r.estimatedBytes)}`
      const body = [
        fmt`hub run ${r.hub.run}: admitted with ${mb(r.hub.needBytes)}, pool budget ${mb(r.hub.budgetBytes)}; ${estimate}; ${job}`,
        ...r.browsers.flatMap((b) => [
          fmt`browser ${b.kind} of tenant ${b.tenant}, started ${b.startedAt}: ${b.contexts.length} contexts`,
          ...b.contexts.map((c) => fmt`  run ${c.run}: ${c.tabs} tabs`),
        ]),
      ]
      if (r.browsers.length === 0 && r.reportedAt !== null) body.push('no browser running')
      return { failures: [], body, next: fmt`devrounds run show ${r.hub.run}` }
    },
  },
  {
    path: ['machine', 'revoke'],
    usage: 'machine revoke <name>   human members only; closes its live session',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const name = arg(inv, 0, '<name>')
      await api.machines().send('POST', path(name, 'revoke'))
      return { failures: [], body: [`revoked machine ${name}`], next: 'devrounds machine list' }
    },
  },
  {
    path: ['pool', 'set'],
    usage:
      'pool set <key> --provider local|vps|vps-container [--image <name@sha256:...>] [--memory-mb <n>] [--cpus <n>] ' +
      '[--min <n>] [--max <n>] [--idle-release-s <n>] [--max-lifetime-s <n>] [--per-job yes|no] ' +
      '[--minutes-per-day <n>|none] [--enabled yes|no]   human members only; create or change a compute pool, an ' +
      'omitted option keeps its value',
    args: 1,
    options: {
      provider: str,
      image: str,
      'memory-mb': str,
      cpus: str,
      min: str,
      max: str,
      'idle-release-s': str,
      'max-lifetime-s': str,
      'per-job': str,
      'minutes-per-day': str,
      enabled: str,
    },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<key>')
      const minutes = orNull(text(inv, 'minutes-per-day'))
      const body = {
        provider: text(inv, 'provider') ?? fail('DR101', { path: '--provider', reason: 'is required' }),
        image: text(inv, 'image'),
        memoryMb: integer(inv, 'memory-mb', 256),
        cpus: integer(inv, 'cpus', 1),
        min: integer(inv, 'min', 0),
        max: integer(inv, 'max', 0),
        idleReleaseS: integer(inv, 'idle-release-s', 60),
        maxLifetimeS: integer(inv, 'max-lifetime-s', 60),
        perJob: yesNo(inv, 'per-job'),
        machineMinutesPerDay: minutes == null ? minutes : integer(inv, 'minutes-per-day', 0),
        enabled: yesNo(inv, 'enabled'),
      }
      const api = (await connect()).tenant()
      // PUT changes an existing pool only; the first set of a key creates it.
      const pool = await api.send<PoolJson>('PUT', path('pools', key), body).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === 'DR201')
          return api.send<PoolJson>('POST', '/pools', { key, ...body })
        throw err
      })
      return { failures: [], body: [poolLine(pool)], next: `devrounds queue set <queue> --pool ${key}` }
    },
  },
  {
    path: ['pool', 'list'],
    usage: 'pool list [--cursor <n>]   live = machines up, provisioning = codes minted and not yet redeemed',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const pools = await (await connect()).tenant().get<PoolJson[]>('/pools')
      return {
        failures: [],
        body: pools.length > 0 ? pools.map(poolLine) : ['no pools'],
        next: pools.length > 0 ? 'devrounds pool show <key>' : 'devrounds pool set <key> --provider vps-container',
      }
    },
  },
  {
    path: ['pool', 'show'],
    usage: 'pool show <key>   the pool, its machines and its latest events',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<key>')
      const r = await (await connect()).tenant().get<{
        pool: PoolJson
        machines: {
          name: string
          provisionedAt: string | null
          drainRequestedAt: string | null
          releasedAt: string | null
          releaseReason: string | null
          inFlight: number
        }[]
        events: { kind: string; machine: string | null; data: unknown; at: string }[]
      }>(path('pools', key))
      return {
        failures: [],
        body: [
          poolLine(r.pool),
          ...(r.machines.length > 0 ? r.machines : []).map(
            (m) =>
              fmt`  ${m.name}  since ${m.provisionedAt} · in flight ${m.inFlight}` +
              (m.releasedAt ? fmt` · released ${m.releasedAt} (${m.releaseReason})` : '') +
              (m.drainRequestedAt && !m.releasedAt ? ' · draining' : ''),
          ),
          ...r.events.map((e) => fmt`  ${e.at} ${e.kind}${e.machine ? ` ${e.machine}` : ''} ${JSON.stringify(e.data)}`),
        ],
        next: `devrounds pool release ${key} <machine>`,
      }
    },
  },
  {
    path: ['pool', 'connect'],
    usage:
      'pool connect <key> --name <machine>   human members only; a code bound to a local or vps pool and what to run ' +
      'on the machine; the code works once, within 10 minutes',
    args: 1,
    options: { name: str },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<key>')
      const name = text(inv, 'name') ?? fail('DR101', { path: '--name', reason: 'is required' })
      const r = await (await connect())
        .tenant()
        .send<PairingCode & { commands: string[] }>('POST', path('pools', key, 'pairing-codes'), { name }, undefined, {
          retry: false,
        })
      return {
        failures: [],
        body: [fmt`pool code for machine ${r.machineName}: ${r.code}`, fmt`expires at ${r.expiresAt}`],
        next: r.commands.join(' && '),
      }
    },
  },
  {
    path: ['pool', 'release'],
    usage:
      'pool release <key> <machine> [--drain]   human members only; ends the machine now, or with --drain once its ' +
      'runs in flight end (DR344 without it)',
    args: 2,
    options: { drain: { type: 'boolean' } },
    run: async (inv, connect) => {
      const key = arg(inv, 0, '<key>')
      const name = arg(inv, 1, '<machine>')
      const r = await (await connect())
        .tenant()
        .send<{ name: string; released: boolean }>('POST', path('pools', key, 'machines', name, 'release'), {
          drain: inv.values.drain === true,
        })
      return {
        failures: [],
        body: [r.released ? `released machine ${r.name}` : `machine ${r.name} drains; it is released once idle`],
        next: `devrounds pool show ${key}`,
      }
    },
  },
  {
    path: ['jobtype', 'set'],
    usage:
      'jobtype set <file.yaml> [--experiment <id> | --no-experiment --reason <text>]   create or replace the job type ' +
      'the file describes; a change to its agent block ships with a passed experiment of that block (DR371), or with ' +
      "a human's --no-experiment and its reason",
    args: 1,
    options: { experiment: str, 'no-experiment': { type: 'boolean' }, reason: str },
    run: async (inv, connect) => {
      const experiment = text(inv, 'experiment')
      const reason = text(inv, 'reason')
      const skip = inv.values['no-experiment'] === true
      if (skip === (reason === undefined)) {
        fail('DR101', { path: '--no-experiment', reason: '--no-experiment and --reason go together' })
      }
      if (skip && experiment !== undefined) {
        fail('DR101', { path: '--experiment', reason: 'cannot be given with --no-experiment' })
      }
      const query = new URLSearchParams()
      if (experiment !== undefined) query.set('experiment', experiment)
      if (reason !== undefined) query.set('no_experiment_reason', reason)
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here only for its key (the route's path); the server checks the file again.
      const { key } = parseJobTypeFile(yaml)
      const saved = await api.send<{ ungranted?: UngrantedSecretJson[] }>(
        'PUT',
        query.size > 0 ? `${path('job-types', key)}?${query}` : path('job-types', key),
        yaml,
        'text/yaml',
      )
      // Saved either way: a grant names the job type, so it can only follow the set. The warning comes first so the
      // grant is made before a run fails DR403 (F-0032).
      const project = `--project ${shellArg(api.project)}`
      const grants: string[] = []
      // A serve older than the CLI answers without `ungranted`.
      const failures = (saved.ungranted ?? []).map((s) => {
        const env = s.environment === 'default' ? '' : ` --env ${shellArg(s.environment)}`
        const scope = s.project === null ? '' : ' --scope project'
        const grant = `devrounds secret grant ${shellArg(s.name)} --job-type ${shellArg(key)}${scope}${env} ${project}`
        grants.push(grant)
        const what = fmt`job type ${key} declares secret ${s.name} (env ${s.environment})`
        return s.missing
          ? `warning: ${what}, which is not in the vault; runs fail DR201 until a human member runs ` +
              `devrounds secret set ${shellArg(s.name)}${env} --from-stdin, then ${grant}`
          : `warning: ${what} without a grant; runs fail DR403 until a human member runs ${grant}`
      })
      return {
        failures,
        body: [`saved job type ${key}`],
        next: grants[0] ?? `devrounds run start ${shellArg(key)} --cwd <path>`,
      }
    },
  },
  {
    path: ['run', 'start'],
    usage:
      'run start <jobType> (--cwd <path> | --repo <owner/name> --ref <ref>) [--machine <name>] [--queue <key>] [--task <key>] [--arg <a>]... ' +
      '[--env NAME=value]... [--input key=value]... [--file <path in run>=<local file>]...   queue a run; the ' +
      'scheduler offers it to a machine with room, --machine pins it; --arg and --env need a job type that allows ' +
      "them (args_from_job, job_env); --input fills an agent job type's {{input.<key>}}; --file puts a local file " +
      'under in/ of the run directory ($DEVROUNDS_RUN_DIR, at most 1 MiB in all); --repo/--ref run it in a checkout ' +
      'of that ref the machine makes from its mirror of the repository, instead of a directory it already has',
    args: 1,
    options: {
      machine: str,
      cwd: str,
      repo: str,
      ref: str,
      queue: str,
      task: str,
      arg: many,
      env: many,
      input: many,
      file: many,
    },
    run: async (inv, connect) => {
      const api = await connect()
      const jobType = arg(inv, 0, '<jobType>')
      // --repo/--ref run it in a checkout the machine makes (a workspace) instead of a directory it already has.
      const repo = text(inv, 'repo')
      const ref = text(inv, 'ref')
      if ((repo === undefined) !== (ref === undefined)) {
        fail('DR101', { path: repo === undefined ? '--repo' : '--ref', reason: 'is required with --repo and --ref' })
      }
      const workspace = repo === undefined || ref === undefined ? undefined : { repo, ref }
      const cwd = text(inv, 'cwd') ?? (workspace ? undefined : fail('DR101', { path: '--cwd', reason: 'is required' }))
      const machine = text(inv, 'machine')
      const body = {
        jobType,
        cwd,
        workspace,
        machine,
        queue: text(inv, 'queue'),
        task: text(inv, 'task'),
        args: list(inv, 'arg'),
        env: pairs(inv, 'env'),
        input: pairs(inv, 'input'),
        files: await runFiles(pairs(inv, 'file')),
      }
      const r = await api.send<RunJson>('POST', '/runs', body)
      // The run is placed later, so the machine printed is the pin, if any.
      const on = machine === undefined ? '' : fmt` on ${machine}`
      return {
        failures: [],
        body: [fmt`run ${r.id} ${r.state} · ${r.jobType}` + on],
        next: `devrounds run show ${shellArg(r.id)} --wait`,
      }
    },
  },
  {
    path: ['run', 'show'],
    usage:
      'run show <id> [--wait]   --wait returns once the run ended; while no machine can take it, stderr says why ' +
      'at most every 30 s',
    args: 1,
    options: { wait: { type: 'boolean' } },
    run: async (inv, connect, deps) => {
      const api = await connect()
      const id = arg(inv, 0, '<id>')
      const wait = inv.values.wait === true
      const report = unplacedReporter(deps)
      // The first look does not wait, so a run no machine can take says so at once.
      let r = await api.get<RunJson>(path('runs', id))
      while (wait && !TERMINAL_RUN.includes(r.state)) {
        report(r.unplaced ? unplacedText(r.unplaced) : null)
        r = await api.get<RunJson>(path('runs', id), { wait: String(RUN_WAIT_S) })
      }
      return runShow(r)
    },
  },
  {
    path: ['run', 'list'],
    usage:
      'run list [--state <s>] [--job-type <k>] [--cursor <c>]   newest first, failed, stopped and orphaned runs ' +
      'of the page first; --cursor is the one a cut output prints',
    args: 0,
    // Not `pages`: the cursor is the server's keyset cursor (api/view-routes.ts), not a body line index.
    options: { state: str, 'job-type': str, cursor: str },
    run: async (inv, connect) => {
      const api = await connect()
      const query = { state: text(inv, 'state'), jobType: text(inv, 'job-type'), cursor: text(inv, 'cursor') }
      // A page is one contiguous stretch of runs, so its cursor continues exactly. When the lines of a page pass the
      // budget, the same page is asked again with as many runs as fit; that answer is printed whole, with its own
      // cursor, so a run queued meanwhile can never be skipped. The limit only shrinks, and one run always fits.
      let limit = RUN_LIST_LIMIT
      let page: RunListJson
      for (;;) {
        page = await api.get<RunListJson>('/runs', { ...query, limit: String(limit) })
        const fits = fitBody(page.runs.map(runListLine), { budget: BODY_BUDGET, cursor: 0 })
        if (fits === page.runs.length) break
        limit = fits
      }
      const failed = page.runs.filter((r) => FAILED_RUN.includes(r.state))
      const body = page.runs.filter((r) => !failed.includes(r)).map(runListLine)
      if (page.runs.length === 0) body.push(query.cursor === undefined ? 'no runs' : 'no runs after this cursor')
      if (page.nextCursor !== null) {
        const args = [
          ...(query.state === undefined ? [] : ['--state', shellArg(query.state)]),
          ...(query.jobType === undefined ? [] : ['--job-type', shellArg(query.jobType)]),
        ]
        body.push(`truncated; more: ${['devrounds run list', ...args, '--cursor', page.nextCursor].join(' ')}`)
      }
      return {
        failures: failed.map(runListLine),
        body,
        next:
          failed.length > 0
            ? `devrounds run show ${shellArg(failed[0].id)}`
            : page.runs.length > 0
              ? `devrounds run show ${shellArg(page.runs[0].id)}`
              : 'devrounds queue list',
      }
    },
  },
  {
    path: ['run', 'logs'],
    usage:
      'run logs <id> [--cursor <n>] [--out <file>]   the run output, 16384 bytes a page; --cursor is a line seq; ' +
      '--out writes every page to the file',
    args: 1,
    // Not `pages`: the cursor is the seq of a log line, which the server pages by, not a body line index.
    options: { cursor: str, out: str },
    run: async (inv, connect) => {
      const api = await connect()
      const id = arg(inv, 0, '<id>')
      const cursor = text(inv, 'cursor')
      if (cursor !== undefined && !/^\d{1,19}$/.test(cursor)) {
        fail('DR101', { path: '--cursor', reason: 'must be a line seq (an integer >= 0)' })
      }
      const out = text(inv, 'out')
      if (out !== undefined) return writeWholeLog(api, id, out, cursor)
      const page = await api.get<LogPageJson>(path('runs', id, 'logs'), { cursor })
      const lines = page.lines.map((line) => line.text)
      // The server counts raw text; printed lines are escaped (oneLine) and may be longer, so the budget is checked
      // again here and a cut continues at the first line not printed.
      const end = fitBody(lines, { budget: BODY_BUDGET, cursor: 0 })
      const nextCursor = end < lines.length ? page.lines[end].seq : page.nextCursor
      const body = lines.slice(0, end)
      if (body.length === 0) body.push(cursor === undefined ? 'no output yet' : 'no output after this cursor')
      if (page.trimmed) {
        body.push('trimmed: the tenant went over its daily log limit, so only the start and the last segment are kept')
      }
      if (nextCursor !== null) {
        body.push(`truncated; more: devrounds run logs ${shellArg(id)} --cursor ${nextCursor}`)
      }
      return { failures: [], body, next: `devrounds run show ${shellArg(id)}` }
    },
  },
  {
    path: ['run', 'stop'],
    usage: 'run stop <id>   the executor stops the process tree; the run ends as stopped',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const id = arg(inv, 0, '<id>')
      await api.send('POST', path('runs', id, 'stop'))
      return {
        failures: [],
        body: [`asked the executor to stop run ${id}`],
        next: `devrounds run show ${shellArg(id)} --wait`,
      }
    },
  },
  {
    path: ['run', 'prioritize'],
    usage:
      'run prioritize <id>   move a queued run to the front of its queue; queue priority still ranks the queues ' +
      '(DR351 once it is past queued)',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const id = arg(inv, 0, '<id>')
      const r = await api.send<RunJson>('POST', path('runs', id, 'prioritize'))
      return {
        failures: [],
        body: [fmt`run ${r.id} is first in queue ${r.queue}`],
        next: `devrounds run show ${shellArg(id)} --wait`,
      }
    },
  },
  {
    path: ['run', 'result'],
    usage:
      'run result --json \'{"label":"<label>","data":{...}}\' [--run <id>]   the one result an agent run reports; ' +
      "the run is DEVROUNDS_RUN_ID unless --run names it; its job type's done and park labels decide how it ends",
    args: 0,
    options: { json: str, run: str },
    run: async (inv, connect, deps) => {
      const runId =
        text(inv, 'run') ??
        deps.env.DEVROUNDS_RUN_ID ??
        fail('DR101', { path: '--run', reason: 'is required outside a run (no DEVROUNDS_RUN_ID)' })
      const json = text(inv, 'json') ?? fail('DR101', { path: '--json', reason: 'is required' })
      let body: unknown
      try {
        body = JSON.parse(json)
      } catch {
        fail('DR101', { path: '--json', reason: 'is not JSON' })
      }
      const api = await connect()
      const r = await api.send<{ label: string }>('POST', path('runs', runId, 'result'), body)
      return {
        failures: [],
        body: [fmt`run ${runId} reported ${r.label}`],
        next: `devrounds run show ${shellArg(runId)}`,
      }
    },
  },
  {
    path: ['budget', 'set'],
    usage:
      'budget set (--job-type <key> | --member <name>) [--usd-per-day <n>|none] [--tokens-per-day <n>|none] ' +
      '[--usd-per-run <n>|none]   replace the agent budget of a job type or of the member who makes the jobs; a ' +
      'spent daily cap holds queued runs until the next day in the tenant time zone; all none removes it (unless held); ' +
      'a hold is kept',
    args: 0,
    options: { 'job-type': str, member: str, 'usd-per-day': str, 'tokens-per-day': str, 'usd-per-run': str },
    run: async (inv, connect) => {
      const tokens = orNull(text(inv, 'tokens-per-day'))
      const body = {
        jobType: text(inv, 'job-type'),
        member: text(inv, 'member'),
        usdPerDay: usd(inv, 'usd-per-day'),
        tokensPerDay: tokens == null ? null : (integer(inv, 'tokens-per-day', 1) as number),
        usdPerRun: usd(inv, 'usd-per-run'),
      }
      const api = await connect()
      const r = await api.send<{ budget: BudgetJson | null }>('PUT', '/agent-budgets', body)
      const subject = body.jobType === undefined ? `member ${body.member}` : `job type ${body.jobType}`
      return {
        failures: [],
        body: [r.budget === null ? `removed the agent budget of ${subject}` : budgetLine(r.budget)],
        next: 'devrounds budget list',
      }
    },
  },
  {
    path: ['budget', 'list'],
    usage: 'budget list   the agent budgets of the project with what they spent today; over or held = runs held',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const budgets = await api.get<BudgetJson[]>('/agent-budgets')
      const over = budgets.filter((b) => b.overBudget || b.held)
      return {
        failures: over.map(budgetLine),
        body:
          budgets.length > 0 ? budgets.filter((b) => !b.overBudget && !b.held).map(budgetLine) : ['no agent budgets'],
        next: 'devrounds budget set --job-type <key> --usd-per-day <n>',
      }
    },
  },
  {
    path: ['budget', 'hold'],
    usage:
      'budget hold (--job-type <key> | --member <name>)   hold every queued agent run of a job type or member until ' +
      'released; running ones finish; the caps are kept',
    args: 0,
    options: { 'job-type': str, member: str },
    run: async (inv, connect) => {
      const api = await connect()
      const subject = { jobType: text(inv, 'job-type'), member: text(inv, 'member') }
      const kind = subject.jobType === undefined ? 'member' : 'job_type'
      const key = subject.jobType ?? subject.member
      // The caps are sent as they are: PUT replaces them whole, and a hold must not change them.
      const current = (await api.get<BudgetJson[]>('/agent-budgets')).find(
        (b) => b.subject.kind === kind && b.subject.key === key,
      )
      const r = await api.send<{ budget: BudgetJson | null }>('PUT', '/agent-budgets', {
        ...subject,
        usdPerDay: current?.usdPerDay ?? null,
        tokensPerDay: current?.tokensPerDay ?? null,
        usdPerRun: current?.usdPerRun ?? null,
        held: true,
      })
      return {
        failures: [],
        body: [r.budget === null ? `no agent budget left for ${key}` : budgetLine(r.budget)],
        next: 'devrounds budget list',
      }
    },
  },
  {
    path: ['budget', 'release'],
    usage: 'budget release (--job-type <key> | --member <name>)   release a hold; the caps apply again',
    args: 0,
    options: { 'job-type': str, member: str },
    run: async (inv, connect) => {
      const api = await connect()
      const subject = { jobType: text(inv, 'job-type'), member: text(inv, 'member') }
      const kind = subject.jobType === undefined ? 'member' : 'job_type'
      const key = subject.jobType ?? subject.member
      // The caps are sent as they are: PUT replaces them whole, and a hold must not change them.
      const current = (await api.get<BudgetJson[]>('/agent-budgets')).find(
        (b) => b.subject.kind === kind && b.subject.key === key,
      )
      const r = await api.send<{ budget: BudgetJson | null }>('PUT', '/agent-budgets', {
        ...subject,
        usdPerDay: current?.usdPerDay ?? null,
        tokensPerDay: current?.tokensPerDay ?? null,
        usdPerRun: current?.usdPerRun ?? null,
        held: false,
      })
      return {
        failures: [],
        body: [r.budget === null ? `no agent budget left for ${key}` : budgetLine(r.budget)],
        next: 'devrounds budget list',
      }
    },
  },
  {
    path: ['queue', 'set'],
    usage:
      'queue set <key> [--priority <n>] [--concurrency <n>|none] [--machine-concurrency <n>|none] ' +
      '[--job-types <a,b>|none] [--pool <pool>|none]   create or change a queue; none removes a cap, lets every ' +
      'job type in or puts the queue back on your own machines',
    args: 1,
    options: { priority: str, concurrency: str, 'machine-concurrency': str, 'job-types': str, pool: str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const priority = text(inv, 'priority')
      if (priority !== undefined && !/^-?\d{1,10}$/.test(priority)) {
        fail('DR101', { path: '--priority', reason: 'must be an integer' })
      }
      const concurrency = orNull(text(inv, 'concurrency'))
      const machineConcurrency = orNull(text(inv, 'machine-concurrency'))
      const jobTypes = orNull(text(inv, 'job-types'))
      const listed = jobTypes
        ?.split(',')
        .map((jobType) => jobType.trim())
        .filter(Boolean)
      // An empty list lets every job type in; only the literal `none` says so, never a stray "," or blank.
      if (listed?.length === 0) {
        fail('DR101', { path: '--job-types', reason: 'lists no job type; use none to let every job type in' })
      }
      const body = {
        priority: priority === undefined ? undefined : Number(priority),
        concurrency: concurrency == null ? concurrency : (integer(inv, 'concurrency', 1) as number),
        machineConcurrency:
          machineConcurrency == null ? machineConcurrency : (integer(inv, 'machine-concurrency', 1) as number),
        jobTypes: jobTypes === null ? [] : listed,
        pool: orNull(text(inv, 'pool')),
      }
      const q = await api.send<QueueJson>('PUT', path('queues', key), body)
      return { failures: [], body: [queueLine(q)], next: 'devrounds queue list' }
    },
  },
  {
    path: ['queue', 'list'],
    usage: 'queue list [--cursor <n>]   depth = runs queued, in flight = offered, admitted or running',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const queues = await api.get<QueueJson[]>('/queues')
      return {
        failures: [],
        body: queues.length > 0 ? queues.map(queueLine) : ['no queues'],
        next: queues.length > 0 ? 'devrounds batch submit <file.yaml>' : 'devrounds queue set <key>',
      }
    },
  },
  ...(['pause', 'resume'] as const).map((verb) => ({
    path: ['queue', verb],
    usage:
      verb === 'pause'
        ? 'queue pause <key>   place no run of the queue; queued runs wait and runs in flight finish'
        : 'queue resume <key>   place the runs of a paused queue again',
    args: 1,
    options: {},
    run: async (inv: Invocation, connect: () => Promise<Api>) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const q = await api.send<QueueJson>('POST', path('queues', key, verb))
      return { failures: [], body: [queueLine(q)], next: 'devrounds queue list' }
    },
  })),
  {
    path: ['queue', 'drain'],
    usage:
      'queue drain <key>   stop every queued run of the queue (class cancelled; their dependents are skipped); runs ' +
      'in flight finish and the queue stays open unless paused; human members only',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const r = await api.send<{ queue: QueueJson; stopped: string[] }>('POST', path('queues', key, 'drain'))
      return {
        failures: [],
        body: [fmt`stopped ${r.stopped.length} queued run(s) of ${key}`, queueLine(r.queue)],
        next: 'devrounds run list --state stopped',
      }
    },
  },
  {
    path: ['schedule', 'set'],
    usage:
      'schedule set <key> (--job-type <jt> --cwd <path> [--queue <key>] [--machine <name>] | --flow <flow> [--flow-version <n>] --task ' +
      '<key> [--input <name=value>]...) (--daily HH:MM | --every <seconds>) [--disable]   create or replace a schedule ' +
      'of a job or of a flow run for the task; --daily is the tenant time zone, --every >= 60; a fire missed while ' +
      'serve was down runs once, and nothing fires while the previous job is open or the previous flow run is running; ' +
      'a flow schedule fires only the flow version it was set with (the latest when omitted): after a `flow set`, set ' +
      'it again',
    args: 1,
    options: {
      'job-type': str,
      cwd: str,
      flow: str,
      'flow-version': str,
      task: str,
      input: many,
      daily: str,
      every: str,
      queue: str,
      machine: str,
      disable: { type: 'boolean' },
    },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const flow = text(inv, 'flow')
      const body = {
        jobType:
          flow === undefined
            ? (text(inv, 'job-type') ?? fail('DR101', { path: '--job-type', reason: 'is required (or --flow)' }))
            : text(inv, 'job-type'),
        cwd: text(inv, 'cwd'),
        flow,
        flowVersion: integer(inv, 'flow-version', 1),
        task: text(inv, 'task'),
        input: pairs(inv, 'input'),
        queue: text(inv, 'queue'),
        machine: text(inv, 'machine'),
        everyS: integer(inv, 'every', 1),
        dailyAt: text(inv, 'daily'),
        enabled: inv.values.disable === true ? false : undefined,
      }
      const s = await api.send<ScheduleJson>('PUT', path('schedules', key), body)
      return { failures: [], body: [scheduleLine(s)], next: 'devrounds schedule list' }
    },
  },
  {
    path: ['schedule', 'list'],
    usage: 'schedule list [--cursor <n>]   next due is shown in the tenant time zone',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const schedules = await api.get<ScheduleJson[]>('/schedules')
      return {
        failures: [],
        body: schedules.length > 0 ? schedules.map(scheduleLine) : ['no schedules'],
        next:
          schedules.length > 0 ? 'devrounds queue list' : 'devrounds schedule set <key> --job-type <jt> --cwd <path>',
      }
    },
  },
  {
    path: ['schedule', 'fire'],
    usage:
      'schedule fire <key>   make what the schedule makes, once, now, as you; its next due fire stays; DR335 while ' +
      'its previous job is open or its flow run is running',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const r = await api.send<{
        schedule: ScheduleJson
        job: { id: string; runId: string } | null
        flowRun: string | null
      }>('POST', path('schedules', key, 'fire'))
      return {
        failures: [],
        body: [
          r.job ? fmt`fired ${key}: job ${r.job.id}, run ${r.job.runId}` : fmt`fired ${key}: flow run ${r.flowRun}`,
          scheduleLine(r.schedule),
        ],
        next: r.job
          ? `devrounds run show ${shellArg(r.job.runId)} --wait`
          : `devrounds flow show ${shellArg(String(r.flowRun))}`,
      }
    },
  },
  {
    path: ['batch', 'submit'],
    usage: 'batch submit <file.yaml>   queue the jobs of the file with their depends_on edges, all or nothing',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here so a problem points at its line in the file; the server checks the jobs again.
      const b = await api.send<BatchJson>('POST', '/batches', parseBatchFile(yaml))
      return { failures: [], body: b.jobs.map(batchJobLine), next: `devrounds batch show ${shellArg(b.id)}` }
    },
  },
  {
    path: ['batch', 'show'],
    usage: 'batch show <id>   failed and skipped jobs first, then the rest',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const b = await api.get<BatchJson>(path('batches', arg(inv, 0, '<id>')))
      const failed = b.jobs.filter((j) => j.state === 'failed' || j.state === 'skipped')
      const next =
        failed.length > 0
          ? `devrounds run show ${shellArg(failed[0].runId)}`
          : b.jobs.some((j) => j.state === 'open')
            ? `devrounds batch show ${shellArg(b.id)}`
            : 'devrounds plan show'
      return {
        failures: failed.map(batchJobLine),
        body: [
          fmt`batch ${b.id} · ${b.jobs.length} jobs`,
          ...b.jobs.filter((j) => !failed.includes(j)).map(batchJobLine),
        ],
        next,
      }
    },
  },
  {
    path: ['gate', 'run'],
    usage:
      'gate run <file.yaml> --cwd <path> [--machine <name>] [--head-sha <sha>] [--dirty] [--wait] ' +
      '[--wait-lock <s>|--no-wait-lock] [--json]   run the repo checks of the file on one worktree; one gate runs per ' +
      `worktree, so a busy one is waited for up to ${GATE_LOCK_WAIT_S} s (--wait-lock) or refused with DR308 ` +
      '(--no-wait-lock); --wait returns once the gate ended (while no machine can take a check, stderr says why at ' +
      'most every 30 s); --json prints the gate view',
    args: 1,
    options: {
      cwd: str,
      machine: str,
      'head-sha': str,
      dirty: { type: 'boolean' },
      wait: { type: 'boolean' },
      'wait-lock': str,
      'no-wait-lock': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    run: async (inv, connect, deps) => {
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const cwd = text(inv, 'cwd') ?? fail('DR101', { path: '--cwd', reason: 'is required' })
      // A relative cwd would be the worktree lock's key as typed (`.` shared by every repo) and the executor refuses it.
      if (!isAbsolute(cwd)) fail('DR101', { path: '--cwd', reason: 'must be an absolute path' })
      const waitLock = integer(inv, 'wait-lock', 0)
      if (inv.values['no-wait-lock'] === true && waitLock !== undefined) {
        fail('DR101', { path: '--no-wait-lock', reason: 'cannot be combined with --wait-lock' })
      }
      const lockS = inv.values['no-wait-lock'] === true ? 0 : (waitLock ?? GATE_LOCK_WAIT_S)
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here so a problem points at its line in the file; the server checks the file again.
      const body = {
        file: parseGateFile(yaml),
        cwd,
        machine: text(inv, 'machine'),
        headSha: text(inv, 'head-sha'),
        dirty: inv.values.dirty === true ? true : undefined,
      }
      // The server never holds a submit for the lock: it names the holder (DR308), this waits on the holder and
      // submits again with a new Idempotency-Key (each send makes one), until the deadline.
      const deadline = Date.now() + lockS * 1000
      let gate: GateJson | undefined
      while (gate === undefined) {
        try {
          gate = await api.send<GateJson>('POST', '/gates', body)
        } catch (err) {
          const left = deadline - Date.now()
          if (!(err instanceof ApiError) || err.code !== 'DR308' || left <= 0) throw err
          const holder = err.data.gate
          if (typeof holder !== 'string') throw err
          await api.get(path('gates', holder), { wait: String(Math.min(GATE_WAIT_S, Math.ceil(left / 1000))) })
        }
      }
      const wait = inv.values.wait === true
      // The submit's answer carries no placement reason; a first look that does not wait does.
      if (wait && gate.state === 'running') gate = await api.get<GateJson>(path('gates', gate.id))
      return gateResult(inv, await waitGate(api, gate, wait, deps))
    },
  },
  {
    path: ['gate', 'show'],
    usage:
      'gate show <id> [--wait] [--json]   failed, skipped and stopped checks first; --wait returns once it ended ' +
      '(while no machine can take a check, stderr says why at most every 30 s)',
    args: 1,
    options: { wait: { type: 'boolean' }, json: { type: 'boolean' } },
    run: async (inv, connect, deps) => {
      const api = await connect()
      const id = arg(inv, 0, '<id>')
      const wait = inv.values.wait === true
      // The first look does not wait, so a check no machine can take says so at once.
      const gate = await api.get<GateJson>(path('gates', id))
      return gateResult(inv, await waitGate(api, gate, wait, deps))
    },
  },
  {
    path: ['proposal', 'record'],
    usage:
      'proposal record --title <text> (--note <text> | --flow <file.yaml>) [--run <id>]   propose a note or a flow ' +
      'definition for a person to apply or dismiss in Fluxo → Propostas; nothing changes until they do. The run is ' +
      'DEVROUNDS_RUN_ID unless --run names it',
    args: 0,
    options: { title: str, note: str, flow: str, run: str },
    run: async (inv, connect, deps) => {
      const title = text(inv, 'title') ?? fail('DR101', { path: '--title', reason: 'is required' })
      const note = text(inv, 'note')
      const file = text(inv, 'flow')
      if ((note === undefined) === (file === undefined))
        fail('DR101', { path: '--note', reason: 'give exactly one of --note and --flow' })
      let body: unknown = { text: note }
      if (file !== undefined) {
        const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
          fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
        )
        body = { document: parseFlowFile(yaml) }
      }
      const api = await connect()
      const { id } = await api.send<{ id: string }>('POST', '/fluxo/proposals', {
        kind: file === undefined ? 'note' : 'definition',
        title,
        body,
        runId: text(inv, 'run') ?? deps.env.DEVROUNDS_RUN_ID ?? null,
      })
      return {
        failures: [],
        body: [fmt`proposal ${id} recorded`],
        next: 'a person applies or dismisses it in Fluxo → Propostas',
      }
    },
  },
  {
    path: ['flow', 'set'],
    usage:
      'flow set <file.yaml>   store the flow document as its next version (the same document returns the latest ' +
      'version); runs already started keep the version they started on',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here so a problem points at its line in the file; the server checks the document again.
      const f = await api.send<FlowJson>('POST', '/flows', parseFlowFile(yaml))
      return {
        failures: [],
        // Stored either way: a warning is what the engine would park a run for, not a refusal, so it follows the line.
        body: [
          fmt`flow ${f.key} version ${f.version} ${f.created ? 'stored' : 'unchanged'} · sha ${f.sha.slice(0, 12)}`,
          ...(f.warnings ?? []).map((w) => fmt`warning: ${w.path} ${w.reason}`),
        ],
        next: `devrounds flow run ${shellArg(f.key)} --task <key>`,
      }
    },
  },
  {
    path: ['flow', 'run'],
    usage:
      'flow run <flow> (--task <key> | --finding <source-key> --title <text>) [--input <name=value>]... ' +
      '[--source-key <key>]   start the latest version for the task (a T- task of task new or task from-issue); one ' +
      'run per flow and source key is live (DR314), and the source key defaults to the one of the task. A flow with ' +
      'requires_link: <kind> refuses a task without a link of that kind (DR322). --finding runs it for the open task ' +
      'of that source key, opened first as task open-finding does; a source key <provider>:<ref> of a hub provider ' +
      '(e.g. linear:FLOWS-123) also links that issue',
    args: 1,
    options: { task: str, finding: str, title: str, input: many, 'source-key': str },
    run: async (inv, connect) => {
      const api = await connect()
      const flow = arg(inv, 0, '<flow>')
      const input: Record<string, string> = {}
      for (const pair of list(inv, 'input') ?? []) {
        const at = pair.indexOf('=')
        if (at < 1) fail('DR101', { path: '--input', reason: `${pair} must be <name>=<value>` })
        input[pair.slice(0, at)] = pair.slice(at + 1)
      }
      const finding = text(inv, 'finding')
      if (finding !== undefined && text(inv, 'task') !== undefined) {
        fail('DR101', { path: '--finding', reason: 'and --task name the task twice; give one' })
      }
      // Opened or answered by its source key, so dispatching a card twice runs for one task and the second run is DR314.
      const task =
        finding === undefined
          ? (text(inv, 'task') ?? fail('DR101', { path: '--task', reason: 'is required (or --finding)' }))
          : (
              await api.send<{ key: string }>('POST', '/findings', {
                sourceKey: finding,
                title: text(inv, 'title') ?? fail('DR101', { path: '--title', reason: 'is required with --finding' }),
              })
            ).key
      const body = { task, input, sourceKey: text(inv, 'source-key') }
      return flowRunResult(await api.send<FlowRunJson>('POST', path('flows', flow, 'runs'), body))
    },
  },
  {
    path: ['flow', 'show'],
    usage: 'flow show <run> [--json]   a parked run first says why; then every node visit, oldest first',
    args: 1,
    options: { json: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const r = await api.get<FlowRunJson>(path('flow-runs', arg(inv, 0, '<run>')))
      return inv.values.json === true
        ? { failures: [], body: [], next: '', raw: `${JSON.stringify(r)}\n` }
        : flowRunResult(r)
    },
  },
  {
    path: ['flow', 'list'],
    usage: 'flow list   the latest version of each flow, with its running runs',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const flows = await api.get<FlowSummaryJson[]>('/flows')
      return {
        failures: [],
        body:
          flows.length > 0 ? flows.map((f) => fmt`${f.key} version ${f.version} · ${f.running} running`) : ['no flows'],
        next: flows.length > 0 ? 'devrounds flow runs' : 'devrounds flow set <file.yaml>',
      }
    },
  },
  {
    path: ['patrol', 'set'],
    usage:
      'patrol set <file.yaml> [--request <text>]   store the patrol document as its next version (the same document ' +
      'returns the latest); --request is the sentence it was compiled from. A version runs only once a person arms it',
    args: 1,
    options: { request: str },
    run: async (inv, connect) => {
      const api = await connect()
      const file = arg(inv, 0, '<file.yaml>')
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Parsed here so a problem points at its line in the file; the server checks the document again.
      const p = await api.send<PatrolVersionJson>('POST', '/patrols', {
        document: parsePatrolFile(yaml),
        request: text(inv, 'request'),
      })
      return {
        failures: [],
        body: [fmt`patrol ${p.key} version ${p.version} ${p.created ? 'stored' : 'unchanged'}`, ...patrolDocLines(p)],
        next: `devrounds patrol show ${shellArg(p.key)} --version ${p.version}`,
      }
    },
  },
  {
    path: ['patrol', 'show'],
    usage:
      'patrol show <key> [--version <n>] [--json]   what the version says (the latest when omitted), which version is ' +
      'armed, the next run, the last sweeps and the findings they opened with their pull requests',
    args: 1,
    options: { version: str, json: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const version = integer(inv, 'version', 1)
      const p = await api.get<PatrolJson>(path('patrols', key), { version: version?.toString() })
      if (inv.values.json === true) {
        return { failures: [], body: JSON.stringify(p, null, 2).split('\n'), next: `devrounds patrol list` }
      }
      const failed = p.sweeps.filter((s) => s.state === 'parked')
      return {
        failures: failed.map((s) => fmt`sweep ${s.flowRun} parked: devrounds flow show ${s.flowRun}`),
        body: [
          fmt`patrol ${p.key} version ${p.version} of ${p.versions.length} · armed ${p.armedVersion === null ? 'no' : `version ${p.armedVersion}`}`,
          ...(p.request === null ? [] : [fmt`request: ${p.request}`]),
          ...patrolDocLines(p),
          ...patrolFlowLines(p),
          p.schedule === null
            ? 'schedule: none'
            : fmt`schedule ${p.schedule.key} · ${p.schedule.enabled ? `next due ${p.schedule.nextDueAt}` : 'disabled'} · task ${p.task ?? ''}`,
          ...p.sweeps.map((s) => {
            const d = s.data as { day?: string; opened?: string[]; seen?: string[]; dispatched?: unknown[] }
            return fmt`sweep ${s.flowRun} ${s.state} ${s.outcome ?? 'running'} · day ${d.day ?? '?'} · opened ${d.opened?.length ?? 0} · seen ${d.seen?.length ?? 0} · dispatched ${d.dispatched?.length ?? 0}`
          }),
          ...p.findings.map(
            (f) =>
              fmt`finding ${f.task} ${f.state} · ${f.title}` +
              (f.pullRequests.length > 0
                ? fmt` · ${f.pullRequests.map((pr) => `${pr.repo}#${pr.number} ${pr.state}`).join(', ')}`
                : ''),
          ),
        ],
        next: p.armedVersion === null ? patrolArmCommand(p) : `devrounds patrol run ${shellArg(p.key)}`,
      }
    },
  },
  {
    path: ['patrol', 'list'],
    usage: 'patrol list   every patrol: latest and armed version, level, source, next run and last sweep',
    args: 0,
    pages: true,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const patrols = await api.get<PatrolSummaryJson[]>('/patrols')
      return {
        failures: [],
        body:
          patrols.length > 0
            ? patrols.map(
                (p) =>
                  fmt`${p.key} version ${p.version} · armed ${p.armedVersion ?? 'no'} · ${p.level} · ${p.source} · ` +
                  fmt`next ${p.nextDueAt ?? 'none'} · last sweep ${p.lastSweep ? `${p.lastSweep.state} ${p.lastSweep.outcome ?? ''}` : 'none'}`,
              )
            : ['no patrols'],
        next: patrols.length > 0 ? 'devrounds patrol show <key>' : 'devrounds patrol set <file.yaml>',
      }
    },
  },
  {
    path: ['patrol', 'arm'],
    usage:
      'patrol arm <key> --version <n> --sha <sha> --flow-version <n> [--act-flow-version <n>]   a person confirms ' +
      'the version, document sha and flow versions `patrol show` printed, and it runs on its cadence with exactly ' +
      'those flow versions; refused when a newer version of the patrol or of a flow exists or the sha differs; ' +
      'arming another version replaces the one that runs',
    args: 1,
    options: { version: str, sha: str, 'flow-version': str, 'act-flow-version': str },
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const actFlowVersion = integer(inv, 'act-flow-version', 1)
      const p = await api.send<PatrolJson>('POST', path('patrols', key, 'arm'), {
        version: integer(inv, 'version', 1) ?? fail('DR101', { path: '--version', reason: 'is required' }),
        sha: text(inv, 'sha') ?? fail('DR101', { path: '--sha', reason: 'is required' }),
        flowVersion:
          integer(inv, 'flow-version', 1) ?? fail('DR101', { path: '--flow-version', reason: 'is required' }),
        ...(actFlowVersion === undefined ? {} : { actFlowVersion }),
      })
      return {
        failures: [],
        body: [
          fmt`patrol ${p.key} armed at version ${p.armedVersion ?? ''} · task ${p.task ?? ''}`,
          ...patrolDocLines(p),
          ...patrolFlowLines(p),
          ...(p.schedule ? [fmt`schedule ${p.schedule.key} next due ${p.schedule.nextDueAt}`] : []),
        ],
        next: `devrounds patrol run ${shellArg(p.key)}`,
      }
    },
  },
  {
    path: ['patrol', 'disarm'],
    usage: 'patrol disarm <key>   stop its schedule; every version, its task and its findings stay',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const p = await api.send<PatrolJson>('POST', path('patrols', arg(inv, 0, '<key>'), 'disarm'), {})
      return {
        failures: [],
        body: [fmt`patrol ${p.key} disarmed`],
        next: `devrounds patrol arm ${shellArg(p.key)}`,
      }
    },
  },
  {
    path: ['patrol', 'run'],
    usage: 'patrol run <key>   sweep the armed patrol now (DR314 while a sweep of it runs)',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const key = arg(inv, 0, '<key>')
      const r = await api.send<{ flowRun: string }>('POST', path('patrols', key, 'runs'), {})
      return {
        failures: [],
        body: [fmt`patrol ${key} sweep ${r.flowRun} started`],
        next: `devrounds flow show ${r.flowRun}`,
      }
    },
  },
  {
    path: ['experiment', 'dataset', 'add'],
    usage:
      'experiment dataset add --key <k> --repo <url> --from-task <T>... [--git <dir>]   store the next version of the ' +
      'dataset with one case per done task: its base is the parent of the oldest commit whose message names (T), its ' +
      'reference the newest one, both read from the git checkout in --git (default: this folder)',
    args: 0,
    options: { key: str, repo: str, 'from-task': many, git: str },
    run: async (inv, connect) => {
      const key = text(inv, 'key') ?? fail('DR101', { path: '--key', reason: 'is required' })
      const repo = text(inv, 'repo') ?? fail('DR101', { path: '--repo', reason: 'is required' })
      const tasks = list(inv, 'from-task') ?? fail('DR101', { path: '--from-task', reason: 'is required' })
      const dir = text(inv, 'git') ?? process.cwd()
      const cases = []
      for (const task of tasks) {
        const log = await git(dir, ['log', '--format=%H', '--fixed-strings', `--grep=(${task})`])
        const found = log.split('\n').filter((sha) => sha.length > 0)
        if (found.length === 0) {
          fail('DR101', { path: `--from-task ${task}`, reason: `no commit in ${dir} names (${task})` })
        }
        const baseRef = (await git(dir, ['rev-parse', `${found[found.length - 1]}^`])).trim()
        cases.push({ task, repo, baseRef, referenceSha: found[0] })
      }
      const api = await connect()
      const d = await api.send<DatasetView>('POST', '/experiment-datasets', { key, cases })
      return {
        failures: [],
        body: [fmt`dataset ${d.key} version ${d.version} · ${d.cases.length} cases`, ...datasetLines(d)],
        next:
          `devrounds experiment run --dataset ${shellArg(`${d.key}@${d.version}`)} --job-type <key> ` +
          '--candidate <agent.yaml> --machine <name> --workdir <path> --gate <gate.yaml>',
      }
    },
  },
  {
    path: ['experiment', 'dataset', 'show'],
    usage: 'experiment dataset show <key>[@<version>] [--json]   the cases of a version (the latest when omitted)',
    args: 1,
    options: { json: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const [key, version] = arg(inv, 0, '<key>').split('@')
      const d = await api.get<DatasetView>(path('experiment-datasets', key), { version })
      if (inv.values.json === true) return { failures: [], body: JSON.stringify(d, null, 2).split('\n'), next: '' }
      return {
        failures: [],
        body: [fmt`dataset ${d.key} version ${d.version} of ${d.versions}`, ...datasetLines(d)],
        next: 'devrounds experiment list',
      }
    },
  },
  {
    path: ['experiment', 'run'],
    usage:
      'experiment run --dataset <key>@<version> --job-type <key> --candidate <agent.yaml> --machine <name> ' +
      '--workdir <path> --gate <gate.yaml> [--thresholds <file.yaml>] [--score-only] [--budget-usd <n>] ' +
      '[--review <job type>]   run the job type as stored (baseline) and with the candidate agent block over every ' +
      'case, each on a fresh checkout below --workdir; the arms get no job type secrets and publish tools answer a ' +
      'stub. --score-only scores without a verdict; it stops once its runs cost --budget-usd (default 20)',
    args: 0,
    options: {
      dataset: str,
      'job-type': str,
      candidate: str,
      machine: str,
      workdir: str,
      gate: str,
      thresholds: str,
      'score-only': { type: 'boolean' },
      'budget-usd': str,
      review: str,
    },
    run: async (inv, connect) => {
      const need = (name: string) => text(inv, name) ?? fail('DR101', { path: `--${name}`, reason: 'is required' })
      const [dataset, version] = need('dataset').split('@')
      if (version === undefined || !/^[1-9][0-9]*$/.test(version)) {
        fail('DR101', { path: '--dataset', reason: 'must be <key>@<version>' })
      }
      const yamlOf = (name: string) => {
        const file = need(name)
        return readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
          fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
        )
      }
      const budget = text(inv, 'budget-usd')
      // Parsed here so a YAML problem points at the file; the server checks every value again.
      const body = {
        dataset,
        version: Number(version),
        jobType: need('job-type'),
        candidate: parseYaml(await yamlOf('candidate')) as unknown,
        thresholds:
          text(inv, 'thresholds') === undefined ? undefined : (parseYaml(await yamlOf('thresholds')) as unknown),
        scoreOnly: inv.values['score-only'] === true ? true : undefined,
        budgetUsd: budget === undefined ? undefined : Number(budget),
        machine: need('machine'),
        workdir: need('workdir'),
        gate: parseGateFile(await yamlOf('gate')),
        review: text(inv, 'review'),
      }
      const api = await connect()
      const e = await api.send<ExperimentView>('POST', '/experiments', body)
      return {
        failures: [],
        body: [fmt`experiment ${e.id} ${e.state} · ${e.results.length} case arms · budget ${e.budgetUsd} USD`],
        next: `devrounds experiment show ${e.id}`,
      }
    },
  },
  {
    path: ['experiment', 'show'],
    usage: 'experiment show <id> [--json]   state, verdict, spend and each case and arm',
    args: 1,
    options: { json: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const e = await api.get<ExperimentView>(path('experiments', arg(inv, 0, '<id>')))
      if (inv.values.json === true) return { failures: [], body: JSON.stringify(e, null, 2).split('\n'), next: '' }
      const arm = (name: string, a: ArmSummary) =>
        fmt`${name}: ci green ${a.ciGreenRate} · pr opened ${a.prOpenedRate} · findings ${a.findings ?? '-'} · ${a.costPerCase} USD per case`
      return {
        failures: e.verdict === 'failed' ? [fmt`verdict failed: ${e.verdictReason ?? ''}`] : [],
        body: [
          fmt`experiment ${e.id} ${e.state} · ${e.jobType} on ${e.dataset}@${e.version} · verdict ${e.verdict ?? '-'} · spent ${e.spentUsd} of ${e.budgetUsd} USD`,
          ...(e.summary === null ? [] : [arm('baseline', e.summary.baseline), arm('candidate', e.summary.candidate)]),
          ...e.results.map(
            (r) =>
              fmt`${r.task} ${r.arm}: ${r.step} · ci ${r.ciGreen ?? '-'} · pr ${r.prOpened ?? '-'} · ${r.costUsd ?? '-'} USD` +
              (r.reason === null ? '' : fmt` · ${r.reason}`),
          ),
        ],
        next:
          e.verdict === 'passed'
            ? `devrounds jobtype set <file.yaml> --experiment ${e.id}`
            : `devrounds experiment show ${e.id} --json`,
      }
    },
  },
  {
    path: ['experiment', 'list'],
    usage: 'experiment list   newest first',
    args: 0,
    options: {},
    run: async (_inv, connect) => {
      const api = await connect()
      const all = await api.get<ExperimentSummaryView[]>('/experiments')
      return {
        failures: [],
        body:
          all.length > 0
            ? all.map(
                (e) =>
                  fmt`${e.id} ${e.state} · ${e.jobType} on ${e.dataset}@${e.version} · verdict ${e.verdict ?? '-'}`,
              )
            : ['no experiments'],
        next: all.length > 0 ? 'devrounds experiment show <id>' : 'devrounds experiment dataset add --key <k>',
      }
    },
  },
  {
    path: ['experiment', 'cancel'],
    usage: 'experiment cancel <id>   stop it; its running steps end and every checkout is discarded',
    args: 1,
    options: {},
    run: async (inv, connect) => {
      const api = await connect()
      const e = await api.send<ExperimentView>('POST', path('experiments', arg(inv, 0, '<id>'), 'cancel'), {})
      return { failures: [], body: [fmt`experiment ${e.id} ${e.state}`], next: `devrounds experiment show ${e.id}` }
    },
  },
  {
    // Local to the machine, no API: experiment-checkout's command (roadmap/fixtures/job-types/experiment-checkout.yaml).
    path: ['experiment', 'checkout'],
    usage:
      'experiment checkout <repo> <base sha> <path>   clone the repo at the sha into a new folder without its remote, ' +
      'marked so experiment discard may remove it',
    args: 3,
    options: {},
    run: async (inv) => {
      const [repo, sha, target] = [arg(inv, 0, '<repo>'), arg(inv, 1, '<base sha>'), arg(inv, 2, '<path>')]
      if (!isAbsolute(target)) fail('DR101', { path: '<path>', reason: 'must be absolute' })
      await mkdir(dirname(target), { recursive: true })
      await git(dirname(target), ['clone', '--quiet', '--no-checkout', repo, target])
      await git(target, ['checkout', '--quiet', '--detach', sha])
      // No remote: the agent's push reaches nothing, whatever the candidate block asks for.
      await git(target, ['remote', 'remove', 'origin'])
      await writeFile(join(target, EXPERIMENT_MARKER), `${sha}\n`)
      return { failures: [], body: [fmt`checked out ${sha} in ${target}`], next: '' }
    },
  },
  {
    // Local to the machine, no API: experiment-discard's command. Only a folder experiment checkout made goes.
    path: ['experiment', 'discard'],
    usage: 'experiment discard <path>   remove a checkout experiment checkout made (refused without its marker)',
    args: 1,
    options: {},
    run: async (inv) => {
      const target = arg(inv, 0, '<path>')
      if (!isAbsolute(target)) fail('DR101', { path: '<path>', reason: 'must be absolute' })
      const exists = (p: string) =>
        stat(p).then(
          () => true,
          () => false,
        )
      // Already gone (a retried discard) is done; a folder without the marker is not one of ours.
      if (!(await exists(target))) return { failures: [], body: [fmt`${target} is already gone`], next: '' }
      if (!(await exists(join(target, EXPERIMENT_MARKER)))) {
        fail('DR101', { path: '<path>', reason: `${target} is not an experiment checkout` })
      }
      await rm(target, { recursive: true, force: true })
      return { failures: [], body: [fmt`discarded ${target}`], next: '' }
    },
  },
  {
    path: ['flow', 'runs'],
    usage: 'flow runs [--state <s>] [--flow <key>]   newest first, parked runs first',
    args: 0,
    pages: true,
    options: { state: str, flow: str },
    run: async (inv, connect) => {
      const api = await connect()
      const runs = await api.get<FlowRunJson[]>('/flow-runs', {
        state: text(inv, 'state'),
        flow: text(inv, 'flow'),
        limit: '200',
      })
      const parked = runs.filter((r) => r.state === 'parked')
      return {
        failures: parked.map(flowRunLine),
        body: runs.length > 0 ? runs.filter((r) => r.state !== 'parked').map(flowRunLine) : ['no flow runs'],
        next: runs.length > 0 ? `devrounds flow show ${shellArg((parked[0] ?? runs[0]).id)}` : 'devrounds flow list',
      }
    },
  },
  {
    path: ['flow', 'cancel'],
    usage:
      'flow cancel <run> [--reason <text>]   end a running run and stop the run of the job it waits on; a parked ' +
      'run is dismissed by a human member with --reason; a run that ended otherwise stays as it is',
    args: 1,
    options: { reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const body = { reason: text(inv, 'reason') }
      return flowRunResult(await api.send<FlowRunJson>('POST', path('flow-runs', arg(inv, 0, '<run>'), 'cancel'), body))
    },
  },
  {
    path: ['flow', 'resume'],
    usage:
      'flow resume <run> [--answer <json object>]   human members: go on from the park node the run stopped at; the ' +
      'answer must match what the park asks (flow show prints it)',
    args: 1,
    options: { answer: str },
    run: async (inv, connect) => {
      const api = await connect()
      const raw = text(inv, 'answer')
      let answer: unknown
      if (raw !== undefined) {
        try {
          answer = JSON.parse(raw)
        } catch {
          fail('DR101', { path: '--answer', reason: 'must be a JSON object' })
        }
      }
      const r = await api.send<FlowRunJson>('POST', path('flow-runs', arg(inv, 0, '<run>'), 'resume'), { answer })
      return flowRunResult(r)
    },
  },
  ...(['approve', 'reject'] as const).map((signal) => ({
    path: ['flow', signal],
    usage:
      `flow ${signal} <run> [--reason <text>]   human members: ${signal} the approval node the run waits on, ` +
      'before its deadline (past it the node leaves with timeout)',
    args: 1,
    options: { reason: str },
    run: async (inv: Invocation, connect: () => Promise<Api>) => {
      const api = await connect()
      const body = { reason: text(inv, 'reason') }
      return flowRunResult(await api.send<FlowRunJson>('POST', path('flow-runs', arg(inv, 0, '<run>'), signal), body))
    },
  })),
  {
    path: ['flow', 'rerun'],
    usage:
      'flow rerun <run> --from <node> [--reason <text>]   human members: run a parked or cancelled run again from a ' +
      'node it reached, on the version it started on; the nodes before it are not run again',
    args: 1,
    options: { from: str, reason: str },
    run: async (inv, connect) => {
      const api = await connect()
      const body = {
        from: text(inv, 'from') ?? fail('DR101', { path: '--from', reason: 'is required' }),
        reason: text(inv, 'reason'),
      }
      return flowRunResult(await api.send<FlowRunJson>('POST', path('flow-runs', arg(inv, 0, '<run>'), 'rerun'), body))
    },
  },
  {
    path: ['conventions', 'show'],
    usage:
      'conventions show [--version <n>] [--paths <a,b>] [--json]   the active version (or --version) one rule per ' +
      'line, blocking first, then warn, then judgment; --paths keeps the rules that cover those repo paths',
    args: 0,
    pages: true,
    options: { version: str, paths: str, json: { type: 'boolean' } },
    run: async (inv, connect) => {
      const api = await connect()
      const view = await api.get<ConventionsVersionJson>(path('conventions', conventionsVersion(inv)))
      if (inv.values.json === true)
        return {
          failures: [],
          body: [],
          next: '',
          raw: `${JSON.stringify(view)}
`,
        }
      const paths = text(inv, 'paths')
        ?.split(',')
        .map((p) => p.trim())
        .filter((p) => p !== '')
      return conventionsShow(view, paths)
    },
  },
  {
    path: ['conventions', 'export'],
    usage: 'conventions export [--version <n>]   the active version (or --version) as YAML, ready to edit and propose',
    args: 0,
    options: { version: str },
    run: async (inv, connect) => {
      const api = await connect()
      const view = await api.get<ConventionsVersionJson>(path('conventions', conventionsVersion(inv)))
      return { failures: [], body: [], next: '', raw: stringifyYaml(inSchemaOrder(view.document, ConventionsFile)) }
    },
  },
  {
    path: ['conventions', 'propose'],
    usage:
      'conventions propose <file.yaml> --cwd <repo> --task <key> [--head-sha <sha>] [--replace]   propose the next ' +
      'version, based on the active one; --replace withdraws the open proposal',
    args: 1,
    options: { cwd: str, task: str, 'head-sha': str, replace: { type: 'boolean' } },
    run: async (inv, connect) => {
      const file = arg(inv, 0, '<file.yaml>')
      const cwd = await repoDir(inv)
      const task = text(inv, 'task') ?? fail('DR101', { path: '--task', reason: 'is required' })
      const yaml = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) =>
        fail('DR101', { path: file, reason: `cannot be read (${err.code ?? err.message})` }),
      )
      // Checked here so a problem points at its line in the file; the server checks the document again.
      const document = parseYamlFile<ConventionsFile>(yaml, findConventionsIssue)
      // Every excerpt must be in its file at --cwd before anything is sent (design call 13).
      const [issue] = await verifyEvidence(cwd, document)
      if (issue) failYamlIssue(yaml, issue)
      const api = await connect()
      const { active } = await api.get<{ active: { version: number } | null }>('/conventions')
      const basedOn = active?.version ?? null
      const { version } = await api.send<{ version: number }>('POST', '/conventions/proposals', {
        document,
        basedOn,
        headSha: text(inv, 'head-sha') ?? null,
        task,
        replace: inv.values.replace === true ? true : undefined,
      })
      return {
        failures: [],
        body: [`proposed conventions version ${version} based on ${basedOn ?? 'none'}`],
        next: `devrounds conventions diff ${version}`,
      }
    },
  },
  {
    path: ['conventions', 'verify'],
    usage:
      'conventions verify --cwd <repo> [--open-tasks]   the active version against the worktree: stale evidence and ' +
      'enforced_by job types that do not exist, first; --open-tasks opens an F- task per stale rule, once while open',
    args: 0,
    options: { cwd: str, 'open-tasks': { type: 'boolean' } },
    run: async (inv, connect) => {
      const cwd = await repoDir(inv)
      const api = await connect()
      const view = await api.get<ConventionsVersionJson>(path('conventions', 'active'))
      const def = withDefaults(view.document)
      const { issues, moved } = await inspectEvidence(cwd, def)
      // Problems per item key, in document order: one finding per stale rule (or fact) holds all of them.
      const stale = new Map<string, string[]>()
      const note = (key: string, line: string) => stale.set(key, [...(stale.get(key) ?? []), line])
      for (const i of issues) note(i.key, `${i.key} ${i.path} ${i.reason}`)
      const enforcers = [
        ...new Set(def.rules.flatMap((r) => (r.check.kind === 'job_type' ? [r.check.enforced_by] : []))),
      ]
      const missing = new Set<string>()
      for (const key of enforcers) {
        await api.get(path('job-types', key)).catch((err: unknown) => {
          if (!(err instanceof ApiError) || err.code !== 'DR201') throw err
          missing.add(key)
        })
      }
      for (const r of def.rules) {
        if (r.check.kind === 'job_type' && missing.has(r.check.enforced_by)) {
          note(r.key, `${r.key} enforced_by ${r.check.enforced_by}: no such job type`)
        }
      }
      const failures = [...stale.values()].flat()
      // verify does not page (--open-tasks mutates), so the informational moved lines are capped to keep the body
      // bounded: one inserted line at the top of a cited file moves every recorded line.
      const body = [
        ...moved.slice(0, MOVED_SHOWN).map((m) => fmt`moved ${m.key} ${m.file}:${m.line} now at line ${m.now}`),
        ...(moved.length > MOVED_SHOWN ? [`${moved.length - MOVED_SHOWN} more moved excerpts not shown`] : []),
        fmt`verified version ${view.version} against ${cwd}: ${stale.size} stale of ${def.rules.length + def.facts.length} items`,
      ]
      const again = `devrounds conventions verify --cwd ${shellArg(cwd)} --open-tasks`
      if (inv.values['open-tasks'] !== true) {
        // Exit 1 on stale evidence, so a gate or a caller about to propose can stop on it; --open-tasks hands it over
        // as findings instead and exits 0.
        return {
          failures,
          body,
          next: stale.size > 0 ? again : 'devrounds conventions show',
          exitCode: stale.size > 0 ? 1 : 0,
        }
      }
      // As `report improvement --open-tasks`: one at a time, each tried, the first refusal's exit code.
      const refused: string[] = []
      let exitCode: number | undefined
      for (const [key, problems] of stale) {
        const sourceKey = `conventions:evidence:${key}`
        try {
          const lines = [`Version ${view.version}, checked against ${cwd}:`, ...problems.map((p) => `- ${p}`)]
          const opened = await api.send<{ key: string; created: boolean }>('POST', '/findings', {
            sourceKey,
            title: `Conventions ${key}: evidence no longer holds`,
            description: lines.join('\n'),
            criteria: [EVIDENCE_CRITERION],
          })
          body.push(
            opened.created ? fmt`opened ${opened.key} ${sourceKey}` : fmt`already open ${opened.key} ${sourceKey}`,
          )
        } catch (err) {
          const { output, exitCode: code } = failureOutput(err)
          refused.push(fmt`not opened ${sourceKey}: ${output.failures[0]}`)
          exitCode ??= code
        }
      }
      if (refused.length > 0) return { failures: [...refused, ...failures], body, next: again, exitCode }
      return { failures, body, next: stale.size > 0 ? 'devrounds plan show' : 'devrounds conventions show' }
    },
  },
  {
    path: ['conventions', 'candidates'],
    usage:
      'conventions candidates --cwd <repo> [--glob <g>]... [--cursor <n>]   imperative lines of the markdown files ' +
      `matched by the globs (default ${DEFAULT_CANDIDATE_GLOBS.join(', ')}), as path:line text; reads only the worktree`,
    args: 0,
    pages: true,
    options: { cwd: str, glob: many },
    run: async (inv) => {
      const cwd = await repoDir(inv)
      const globs = list(inv, 'glob')
      // The limits of a rule glob: past them the matcher matches nothing, which would read as a repo without rules.
      for (const glob of globs ?? []) {
        const reason = globIssue(glob)
        if (reason) fail('DR101', { path: '--glob', reason: `${glob}: ${reason}` })
      }
      const found = await findCandidates(cwd, globs)
      const files = new Set(found.map((c) => c.path)).size
      return {
        failures: [],
        body: [
          fmt`${found.length} candidates in ${files} files (extraction: docs/conventions/extract.md)`,
          ...found.map((c) => fmt`${c.path}:${c.line} ${c.text}`),
        ],
        next: `devrounds conventions propose <file.yaml> --cwd ${shellArg(cwd)} --task <key>`,
      }
    },
  },
  {
    path: ['conventions', 'diff'],
    usage:
      'conventions diff <version> [--against <n>]   what <version> changes from the active version (or --against), ' +
      'removed and changed blocking rules first',
    args: 1,
    pages: true,
    options: { against: str },
    run: async (inv, connect) => {
      const version = versionArg(inv)
      const against = integer(inv, 'against', 1)
      const api = await connect()
      const diff = await api.get<VersionDiff & { version: number; against: number | null }>(
        path('conventions', version, 'diff'),
        { against: against === undefined ? undefined : String(against) },
      )
      return conventionsDiffShow(diff)
    },
  },
  conventionsDecision('approve'),
  conventionsDecision('reject'),
  {
    path: ['conventions', 'render'],
    usage:
      'conventions render --cwd <repo> [--check]   write the active version into the generated blocks of its target ' +
      'files; --check writes nothing, prints the drift and exits 1 when there is any',
    args: 0,
    options: { cwd: str, check: { type: 'boolean' } },
    run: async (inv, connect) => {
      const cwd = await repoDir(inv, true)
      const api = await connect()
      const { view, def, files } = await conventionsWorktree(api, cwd)
      if (inv.values.check === true) {
        const drift = driftOf(def, view.version, files)
        return {
          failures: drift.map((d) => fmt`docs_drift ${d.path} ${d.reason}`),
          body: [fmt`conventions version ${view.version}: ${def.targets.length} targets, ${drift.length} drifted`],
          next: drift.length > 0 ? `devrounds conventions render --cwd ${shellArg(cwd)}` : 'devrounds plan show',
          exitCode: drift.length > 0 ? 1 : 0,
        }
      }
      const blocks = renderBlocks(def, view.version)
      // Every file is read and checked before the first write, so a malformed block or a link leaves all untouched.
      const writes: { target: string; next: string; line: string }[] = []
      const body: string[] = []
      for (const [target, current] of files) {
        const found = current === null ? null : readBlock(current)
        if (found === 'malformed') {
          fail('DR101', { path: target, reason: 'has a broken conventions block; fix or remove its marker lines' })
        }
        const block = blocks.get(target)
        // A former target (not in `blocks`) only loses its block; one without a block is left alone.
        if (block === undefined && found === null) continue
        const next = block === undefined ? removeBlock(current ?? '') : applyBlock(current ?? '', block)
        if (next === current) {
          body.push(fmt`unchanged ${target}`)
          continue
        }
        const link = await linkUnder(cwd, target)
        if (link !== null) fail('DR101', { path: target, reason: `${link} is a symbolic link; render writes no link` })
        const line =
          block === undefined
            ? fmt`removed the version ${found?.version} block from ${target}`
            : fmt`rendered version ${view.version} into ${target}`
        writes.push({ target, next, line })
      }
      // Not atomic across files: an I/O error midway leaves the earlier files at the new version; --check shows the
      // rest and a second render finishes them.
      for (const { target, next, line } of writes) {
        const file = join(cwd, target)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, next)
        body.push(line)
      }
      // A gate's check reads the committed change, so a render that is not committed leaves the gate red (uncommitted).
      const next =
        writes.length > 0
          ? `commit ${writes.map((w) => shellArg(w.target)).join(' ')}, then run the gate again`
          : `devrounds conventions render --cwd ${shellArg(cwd)} --check`
      return { failures: [], body, next }
    },
  },
  {
    path: ['conventions', 'check'],
    usage:
      'conventions check --cwd <repo> --diff <-|path> [--uncommitted <path>]...   check the added lines and new paths ' +
      'of a unified diff (- reads stdin) and the generated blocks against the active version; a target named by ' +
      '--uncommitted (a path changed since the diffed commit, a directory ending in /) is docs_drift uncommitted; ' +
      'blocking first, exits 1 on any; inside a run (DEVROUNDS_RUN_ID) it records the result first, and a refused ' +
      'record exits 6, and a refused connection is retried for 60 s (a control plane restarting)',
    args: 0,
    waitsForRestart: true,
    options: { cwd: str, diff: str, uncommitted: many },
    run: async (inv, connect, deps) => {
      const cwd = await repoDir(inv)
      const source = text(inv, 'diff') ?? fail('DR101', { path: '--diff', reason: 'is required' })
      const diff =
        source === '-'
          ? await readStdin()
          : await readFile(source, 'utf8').catch((err: NodeJS.ErrnoException) =>
              fail('DR101', { path: source, reason: `cannot be read (${err.code ?? err.message})` }),
            )
      const parsed = parseUnifiedDiff(diff)
      // Text that is no diff (an external diff driver's output, another format) would read as an empty change and pass.
      if (parsed.length === 0 && diff.trim() !== '') {
        fail('DR101', { path: '--diff', reason: 'is not a unified diff (no file header found)' })
      }
      const files = parsed.filter((file) => file.status !== 'deleted')
      const api = await connect()
      const { view, def, files: targets } = await conventionsWorktree(api, cwd)
      // The diff comes from commits but the targets from disk: a block hand-edited in a commit and then rendered on
      // disk only would pass while the commit keeps the edit. So a target the caller names as changed since that commit
      // is refused instead of read (case-insensitive, as on Windows).
      const dirty = (list(inv, 'uncommitted') ?? []).map((p) => p.toLowerCase())
      const isDirty = (target: string) => {
        const t = target.toLowerCase()
        return dirty.some((p) => p === t || (p.endsWith('/') && t.startsWith(p)))
      }
      const drift: Drift[] = [
        ...[...targets.keys()].filter(isDirty).map((path): Drift => ({ path, reason: 'uncommitted' })),
        ...driftOf(def, view.version, targets).filter((d) => !isDirty(d.path)),
      ]
      const violations = [...driftViolations(drift), ...checkChange(def, files)]
      // filesChecked is the count the output prints: the diff's files that are not deleted.
      const shown = conventionsCheckShow(view.version, def, files.length, violations, cwd)
      const runId = deps.env.DEVROUNDS_RUN_ID
      if (!runId) return shown
      // Recorded before printing; a refused record must not read as a pass, so it fails the run as infra (exit 6).
      try {
        await api.send('POST', '/conventions/checks', {
          runId,
          version: view.version,
          source: 'mechanical',
          filesChecked: files.length,
          violations: keptViolations(violations),
          blocking: violations.filter((v) => v.severity === 'block').length,
          warnings: violations.filter((v) => v.severity === 'warn').length,
          counts: ruleCounts(violations),
        })
      } catch (err) {
        const { output } = failureOutput(err)
        return {
          ...shown,
          failures: [fmt`not recorded for run ${runId}: ${output.failures[0]}`, ...shown.failures],
          exitCode: 6,
        }
      }
      return shown
    },
  },
  ...secretCommands,
  ...blueprintCommands,
  ...hubCommands,
  ...visualCommands,
  ...webhookCommands,
  ...sessionCommands,
]

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The active version and the files render and drift look at under `cwd`: its targets, then the targets of the
 * version it replaced that it dropped (a block left there is `stale_block`), each null when it does not exist.
 * `basedOn` of an active version is the one it superseded (approve checks it). Only one version back: a target dropped
 * two versions ago without a render in between, or a block pasted into a file that was never a target, is not seen.
 */
async function conventionsWorktree(
  api: Api,
  cwd: string,
): Promise<{ view: ConventionsVersionJson; def: ConventionsDef; files: Map<string, string | null> }> {
  const view = await api.get<ConventionsVersionJson>(path('conventions', 'active'))
  const def = withDefaults(view.document)
  const paths = def.targets.map((t) => t.path)
  if (view.basedOn !== null) {
    const former = await api.get<ConventionsVersionJson>(path('conventions', String(view.basedOn)))
    const current = new Set(paths.map((p) => p.toLowerCase()))
    paths.push(...former.document.targets.map((t) => t.path).filter((p) => !current.has(p.toLowerCase())))
  }
  const files = new Map<string, string | null>()
  for (const target of paths) {
    // Checked again here: render writes these paths, and they come from the server.
    const issue = targetPathIssue(target)
    if (issue) fail('DR101', { path: target, reason: issue })
    const content = await readFile(join(cwd, target), 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      return fail('DR101', { path: target, reason: `cannot be read (${err.code ?? err.message})` })
    })
    files.set(target, content)
  }
  return { view, def, files }
}

// The first part of `target` under `cwd` that is a symbolic link (Node reports a Windows junction as one too), or
// null; render must not write through one (a committed `AGENTS.md -> ~/.bashrc`).
async function linkUnder(cwd: string, target: string): Promise<string | null> {
  const parts = target.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/')
    const info = await lstat(join(cwd, sub)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      return fail('DR101', { path: target, reason: `cannot be read (${err.code ?? err.message})` })
    })
    if (info === null) return null
    if (info.isSymbolicLink()) return sub
  }
  return null
}

// GET /queues (queues/service.ts QueueView) and GET /batches/:id (jobs/enqueue.ts BatchView) as JSON.
type QueueJson = {
  key: string
  priority: number
  concurrency: number | null
  machineConcurrency: number | null
  // Absent from a control plane before 0057.
  paused?: boolean
  jobTypes: string[]
  // Absent from a control plane before 0089.
  pool?: string | null
  depth: number
  inFlight: number
  oldestQueuedAt: string | null
}
type BatchJson = {
  id: string
  jobs: { ref: string; jobId: string; runId: string; jobType: string; state: string; cachedFrom: string | null }[]
}

// GET /api/pools (compute/service.ts PoolView) as JSON.
type PoolJson = {
  key: string
  provider: string
  spec: { image?: string; memoryMb: number; cpus: number }
  min: number
  max: number
  perJob: boolean
  machineMinutesPerDay: number | null
  enabled: boolean
  live: number
  provisioning: number
  minutesToday: number
}

const poolLine = (p: PoolJson) =>
  fmt`${p.key}${p.enabled ? '' : ' (disabled)'}  ${p.provider} · machines ${p.min}..${p.max}` +
  fmt`${p.perJob ? ' · one run each' : ''} · live ${p.live} · provisioning ${p.provisioning} · ` +
  fmt`minutes today ${p.minutesToday}${p.machineMinutesPerDay === null ? '' : ` of ${p.machineMinutesPerDay}`}`

const queueLine = (q: QueueJson) =>
  fmt`${q.key}${q.paused ? ' (paused)' : ''}  priority ${q.priority} · concurrency ${q.concurrency ?? 'none'} · ` +
  fmt`per machine ${q.machineConcurrency ?? 'none'} · ${q.pool ? `pool ${q.pool} · ` : ''}` +
  fmt`job types ${q.jobTypes?.length ? q.jobTypes.join(', ') : 'any'} · depth ${q.depth} · in flight ${q.inFlight} · ` +
  fmt`oldest queued ${q.oldestQueuedAt}`

// Patrols (patrols/service.ts) as JSON.
type PatrolVersionJson = {
  key: string
  version: number
  sha: string
  created: boolean
  request: string | null
  document: PatrolDocument
}
type PatrolFlowVersionJson = { flow: string; version: number | null }
type PatrolFlowsJson = { sweep: PatrolFlowVersionJson; act: PatrolFlowVersionJson | null }
type PatrolJson = PatrolVersionJson & {
  armedVersion: number | null
  flows: PatrolFlowsJson
  armedFlows: PatrolFlowsJson | null
  versions: { version: number }[]
  task: string | null
  schedule: { key: string; enabled: boolean; nextDueAt: string } | null
  sweeps: { flowRun: string; state: string; outcome: string | null; data: Record<string, unknown> }[]
  findings: {
    task: string
    state: string
    title: string
    pullRequests: { repo: string; number: number; state: string }[]
  }[]
}
type PatrolSummaryJson = {
  key: string
  version: number
  armedVersion: number | null
  level: string
  source: string
  nextDueAt: string | null
  lastSweep: { state: string; outcome: string | null } | null
}

const flowVersionText = (f: PatrolFlowVersionJson) => `${f.flow} version ${f.version ?? 'missing'}`

// The flow versions arming confirms and pins (latest of this document's flows), and the ones the armed patrol runs.
const patrolFlowLines = (p: PatrolJson): string[] => [
  fmt`flows to arm: sweep ${flowVersionText(p.flows.sweep)}` +
    (p.flows.act === null ? '' : fmt` · act ${flowVersionText(p.flows.act)}`),
  p.armedFlows === null
    ? 'armed flows: none'
    : fmt`armed flows: sweep ${flowVersionText(p.armedFlows.sweep)}` +
      (p.armedFlows.act === null ? '' : fmt` · act ${flowVersionText(p.armedFlows.act)}`),
]

const patrolArmCommand = (p: PatrolJson) =>
  `devrounds patrol arm ${shellArg(p.key)} --version ${p.version} --sha ${p.sha} ` +
  `--flow-version ${p.flows.sweep.version ?? '<n>'}` +
  (p.flows.act === null ? '' : ` --act-flow-version ${p.flows.act.version ?? '<n>'}`)

// What a patrol document says, in the words its arming confirms.
const patrolDocLines = (p: PatrolVersionJson): string[] => {
  const d = p.document
  const source =
    d.source.kind === 'metrics'
      ? `yesterday's indicators${d.source.kinds ? ` (${d.source.kinds.join(', ')})` : ''}`
      : d.source.kind === 'review_comments'
        ? `yesterday's review comments by ${d.source.authors.join(', ')} on ${d.source.repo}`
        : d.source.kind === 'sentry'
          ? `new or growing monitor errors${d.source.projects ? ` of ${d.source.projects.join(', ')}` : ''}${d.source.text ? ` mentioning ${d.source.text.join(', ')}` : ''} (growing = ${d.source.grow_by ?? DEFAULT_GROW_BY} more events since the last sweep)`
          : d.source.kind === 'code_sweep'
            ? `an agent's read of ${d.source.paths.join(', ')} for: ${d.source.focus}`
            : `yesterday's commits to ${d.source.repo} ${d.source.branch} touching ${d.source.paths.join(', ')}`
  return [
    fmt`title: ${d.title}`,
    fmt`source: ${source}`,
    fmt`cadence: ${d.cadence.daily_at !== undefined ? `daily ${d.cadence.daily_at}` : `every ${d.cadence.every_s} s`}`,
    fmt`sha: ${p.sha}`,
    fmt`sweep flow: ${d.flow ?? DEFAULT_PATROL_FLOW}`,
    fmt`level: ${d.level}`,
    ...(d.act
      ? [fmt`act flow: ${d.act.flow}`, ...Object.entries(d.act.input ?? {}).map(([k, v]) => fmt`act input: ${k}=${v}`)]
      : []),
    fmt`held for a person: ${holdsInForce(d).join(', ') || 'nothing'}${d.lift?.length ? ` (lifted: ${d.lift.join(', ')})` : ''}`,
    ...Object.entries(d.holds ?? {}).map(([name, globs]) => fmt`holds ${name}: ${globs.join(', ')}`),
    fmt`budget: ${d.budget?.max_findings ?? DEFAULT_MAX_FINDINGS} new findings per run, ${d.budget?.max_dispatches_per_day ?? DEFAULT_MAX_DISPATCHES} dispatches per day`,
  ]
}

// GET /schedules (scheduler/schedules.ts ScheduleView) as JSON.
type ScheduleJson = {
  key: string
  jobType: string | null
  flow: string | null
  flowVersion: number | null
  task: string | null
  every: number | null
  dailyAt: string | null
  enabled: boolean
  nextDueAt: string
  timeZone: string
  lastJob: { id: string; state: string } | null
  lastFlowRun: { id: string; state: string } | null
}

const scheduleLine = (s: ScheduleJson) => {
  const next = new Intl.DateTimeFormat('sv-SE', {
    timeZone: s.timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(s.nextDueAt))
  const target =
    s.flow === null ? (s.jobType ?? '') : `flow ${s.flow} version ${s.flowVersion ?? ''} for ${s.task ?? ''}`
  const last =
    s.flow === null
      ? `last job ${s.lastJob?.id ?? 'none'} ${s.lastJob?.state ?? ''}`
      : `last flow run ${s.lastFlowRun?.id ?? 'none'} ${s.lastFlowRun?.state ?? ''}`
  return (
    fmt`${s.key}  ${target} · ${s.dailyAt === null ? `every ${s.every} s` : `daily ${s.dailyAt}`} · ` +
    fmt`${s.enabled ? `next due ${next} ${s.timeZone}` : 'disabled'} · ${last}`
  ).trimEnd()
}

const batchJobLine = (j: BatchJson['jobs'][number]) =>
  fmt`${j.ref}  ${j.state}${j.cachedFrom ? ' (cached)' : ''} · ${j.jobType} · run ${j.runId}`

type PairingCode = { code: string; expiresAt: string; machineName: string }
type MachineView = { name: string; os: string; executorVersion: string; lastSeenAt: string | null; connected: boolean }

const usageLine = (c: Spec) => `devrounds ${c.usage}`

export function usage(): string {
  const lines = COMMANDS.map((c) => `  ${usageLine(c)}`)
  return [
    'usage: devrounds <command> [options]',
    '',
    ...lines,
    '',
    'Every command except login takes --project <key> to use that project instead of the configured one.',
    'Reads (plan show, events, balance, machine list) take --cursor <n> to continue an output cut at 16384 bytes.',
    'Config: ~/.devrounds/config.json from `devrounds login`, or DEVROUNDS_URL, DEVROUNDS_TOKEN, DEVROUNDS_PROJECT.',
    'Exit codes: 0 ok, 1 state conflict, 2 input/usage, 3 not found, 4 control plane unreachable, 5 auth, 6 internal.',
  ].join('\n')
}

// The longest word path that matches the start of argv.
function findSpec(argv: string[]): Spec | undefined {
  return COMMANDS.filter((c) => c.path.every((word, i) => argv[i] === word)).sort(
    (a, b) => b.path.length - a.path.length,
  )[0]
}

// --cursor on every read command, so `more:` is always the same command with --cursor N. Mutations reject it.
// --project on every command that connects (login has its own, required one).
function optionsOf(spec: Spec): ParseArgsOptionsConfig {
  const base = spec.path[0] === 'login' ? spec.options : { ...spec.options, project: str }
  return spec.pages ? { ...base, cursor: str } : base
}

// parseArgs rejects `--title -h` as ambiguous (it wants `--title=-h`). A value that starts with one dash (-h, -5) is
// still a value after an option that takes one, so glue the pair. A `--` word stays a flag: `--title --help`
// is a missing title plus a help request, not a title.
function valuesWithDash(args: string[], options: ParseArgsOptionsConfig): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const name = /^--([^=]+)$/.exec(args[i])?.[1]
    const next = args[i + 1]
    if (name !== undefined && options[name]?.type === 'string' && /^-[^-]/.test(next ?? '')) {
      out.push(`${args[i]}=${next}`)
      i++
    } else out.push(args[i])
  }
  return out
}

// -h and --help ask for usage only where they are a flag: `--title -h` gives the title "-h". Telling the two apart
// needs the command's option table, so the scan reuses parseArgs instead of looking at raw words.
function wantsHelp(argv: string[]): boolean {
  const spec = findSpec(argv)
  try {
    const { tokens = [] } = parseArgs({
      args: spec ? valuesWithDash(argv.slice(spec.path.length), optionsOf(spec)) : argv,
      options: spec ? optionsOf(spec) : {},
      allowPositionals: true,
      strict: false,
      tokens: true,
    })
    return tokens.some((t) => t.kind === 'option' && (t.name === 'help' || t.name === 'h'))
  } catch {
    return false
  }
}

// Resolves the command (longest matching word path) and parses its flags strictly. Missing positionals and flag
// values are reported when the command runs, so `devrounds task start` alone parses (AGENTS.md quotes it so).
export function parseCommand(argv: string[]): { spec: Spec; inv: Invocation } {
  const spec = findSpec(argv)
  if (!spec) fail('DR101', { path: 'command', reason: `unknown command "${argv.join(' ')}"; see devrounds --help` })
  const options = optionsOf(spec)
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: valuesWithDash(argv.slice(spec.path.length), options),
      options,
      allowPositionals: true,
      strict: true,
    })
  } catch (err) {
    return fail('DR101', { path: spec.path.join(' '), reason: (err as Error).message })
  }
  if (parsed.positionals.length > spec.args) {
    // An extra word after `secret set <name>` is most likely the value typed on the command line: never echo it.
    const reason =
      spec.path[0] === 'secret'
        ? 'takes no value on the command line; pass it with --from-stdin or --from-file'
        : `unexpected argument "${parsed.positionals[spec.args]}"`
    fail('DR101', { path: spec.path.join(' '), reason })
  }
  const inv: Invocation = { args: parsed.positionals, values: parsed.values as Values, cursor: 0 }
  // Only paged commands read --cursor as a body line index; `run logs` reads its own.
  if (spec.pages) inv.cursor = integer(inv, 'cursor', 0) ?? 0
  return { spec, inv }
}

// The exact command that was run, with --cursor N in place of any cursor it had. Arguments are quoted (shellArg).
export function moreCommandFor(argv: string[]): (cursor: number) => string {
  const kept: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cursor') i++
    else if (!argv[i].startsWith('--cursor=')) kept.push(argv[i])
  }
  return (cursor) => ['devrounds', ...kept.map(shellArg), '--cursor', String(cursor)].join(' ')
}

function failureOutput(err: unknown): { output: AgentOutput; exitCode: number } {
  if (err instanceof Unreachable) {
    return { output: { failures: [err.message], body: [], next: err.next }, exitCode: 4 }
  }
  let code: string
  let words: { text: string; hint: string }
  if (err instanceof ApiError) {
    code = err.code
    words = err
  } else if (err instanceof DevRoundsError) {
    code = err.code
    words = explain(err.code, err.data)
  } else {
    // A bug in the CLI itself: say what broke instead of a bare "internal error".
    code = 'DR501'
    words = { text: `Internal error: ${(err as Error)?.message ?? String(err)}.`, hint: explain('DR501').hint }
  }
  const exitCode = exitCodeFor(code)
  // The configured project itself not found (wrong key, or a key of another tenant) is a config problem too.
  const projectMissing = err instanceof ApiError && code === 'DR201' && err.data.kind === 'project'
  // DR201 kind `conventions` keyed by the project (not a version number) means no version was ever approved; the
  // generic hint stays kind-neutral, so the way out goes here.
  const conventionsMissing = err instanceof ApiError && code === 'DR201' && err.data.kind === 'conventions'
  const noActiveVersion = conventionsMissing && !/^\d+$/.test(String(err.data.key))
  // A module the blueprint does not have becomes a roadmap task on DevRounds's own project (P7 design §2.B 11).
  const moduleMissing = err instanceof ApiError && code === 'DR201' && err.data.kind === 'module'
  const next =
    exitCode === 5 || projectMissing || err instanceof LoginNeeded
      ? LOGIN_NEXT
      : exitCode === 2
        ? 'devrounds --help'
        : moduleMissing
          ? `devrounds task add ${shellArg(`module-${String(err.data.key)}`)} --title ${shellArg(`Module ${String(err.data.key)}`)} --project devrounds`
          : noActiveVersion
            ? 'devrounds conventions propose <file.yaml> --cwd <repo> --task <key>'
            : conventionsMissing
              ? 'devrounds conventions show'
              : 'devrounds plan show'
  return { output: { failures: [`${code} ${words.text}`, `hint: ${words.hint}`], body: [], next }, exitCode }
}

export async function runCli(
  argv: string[],
  deps: Deps,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (argv.length === 0 || wantsHelp(argv)) {
    // A full command path gets its own line; anything else (no command, a prefix like `task`) gets the list.
    const spec = findSpec(argv)
    const text = `${spec ? `usage: ${usageLine(spec)}` : usage()}\n`
    return argv.length === 0 ? { exitCode: 2, stdout: '', stderr: text } : { exitCode: 0, stdout: text, stderr: '' }
  }
  try {
    const { spec, inv } = parseCommand(argv)
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let connected: Promise<Api> | undefined
    const connect = () => {
      const restart =
        spec.waitsForRestart && deps.env.DEVROUNDS_RUN_ID
          ? { now: deps.now ?? Date.now, sleep: deps.sleep ?? pause }
          : undefined
      connected ??= loadCliConfig(deps.env, deps.configPath, text(inv, 'project')).then((config) =>
        apiFor(config, timeoutMs, undefined, restart),
      )
      return connected
    }
    const result = await spec.run(inv, connect, deps)
    if (result.raw !== undefined) return { exitCode: result.exitCode ?? 0, stdout: result.raw, stderr: '' }
    // Other commands print bounded bodies (a summary line, or import's capped samples), so they are never cut and
    // never offer a `more:` that would run a mutation again.
    const budget = spec.pages ? BODY_BUDGET : Number.POSITIVE_INFINITY
    const opts = { budget, cursor: inv.cursor, moreCommand: moreCommandFor(argv) }
    const next = result.nextFor?.(fitBody(result.body, opts)) ?? result.next
    return { exitCode: result.exitCode ?? 0, stdout: `${renderAgent({ ...result, next }, opts)}\n`, stderr: '' }
  } catch (err) {
    const { output, exitCode } = failureOutput(err)
    const text = renderAgent(output, { budget: BODY_BUDGET, cursor: 0, moreCommand: () => '' })
    return { exitCode, stdout: '', stderr: `${text}\n` }
  }
}
