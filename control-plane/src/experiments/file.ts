import { createHash } from 'node:crypto'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ExperimentArm } from '../db/schema.ts'
import { agentWithDefaults, findAgentIssue } from '../engines/agent-runtime/agent-def.ts'
import { type AgentDef, AgentSchema, JobInput } from '../engines/agent-runtime/contract.ts'
import { GateFile } from '../gates/file.ts'
import type { Issue } from '../yaml-file.ts'

// Agent experiments (P6 design §2.G 27-28): the files and the scoring, with no database. experiments/service.ts stores
// them and experiments/driver.ts moves the cases.

const Key = Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' })
const Sha = Type.String({ pattern: '^[0-9a-f]{40}$' })

/** One case as `experiment dataset add` sends it: the CLI read base_ref and reference_sha from the repository. */
export const CaseInput = Type.Object(
  {
    task: Type.String({ minLength: 1, maxLength: 200 }),
    repo: Type.String({ minLength: 1, maxLength: 1000 }),
    baseRef: Sha,
    referenceSha: Sha,
    input: Type.Optional(JobInput),
  },
  { additionalProperties: false },
)

export const DatasetAddInput = Type.Object(
  { key: Key, cases: Type.Array(CaseInput, { minItems: 1, maxItems: 50 }) },
  { additionalProperties: false },
)
export type DatasetAddInput = Static<typeof DatasetAddInput>

/**
 * The thresholds file. Each comparison is the candidate's against the baseline's over the whole dataset: `ci_green`
 * and `pr_opened` are rates, `findings` the blocker and major findings the review counted (ignored without a review),
 * `cost_ratio` the candidate's cost per case over the baseline's. Defaults (§2.G 28) fill what the file leaves out.
 */
export const Thresholds = Type.Object(
  {
    ci_green: Type.Optional(Type.Union([Type.Literal('not_lower'), Type.Literal('ignore')])),
    pr_opened: Type.Optional(Type.Union([Type.Literal('not_lower'), Type.Literal('ignore')])),
    findings: Type.Optional(Type.Union([Type.Literal('not_higher'), Type.Literal('ignore')])),
    cost_ratio: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100 })),
  },
  { additionalProperties: false },
)
export type Thresholds = Static<typeof Thresholds>
export const DEFAULT_THRESHOLDS: Required<Thresholds> = {
  ci_green: 'not_lower',
  pr_opened: 'not_lower',
  findings: 'not_higher',
  cost_ratio: 1.2,
}

// The default budget (§7 6 leaves the amount to Guilherme; this one covers ten cases of a short agent task per arm).
export const DEFAULT_BUDGET_USD = 20

export const ExperimentRunInput = Type.Object(
  {
    dataset: Key,
    version: Type.Integer({ minimum: 1 }),
    jobType: Type.String({ minLength: 1, maxLength: 200 }),
    candidate: AgentSchema,
    thresholds: Type.Optional(Thresholds),
    scoreOnly: Type.Optional(Type.Boolean()),
    budgetUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 10000 })),
    machine: Type.String({ minLength: 1, maxLength: 200 }),
    // An absolute folder on the machine; each case and arm gets a fresh checkout below it.
    workdir: Type.String({ minLength: 1, maxLength: 800 }),
    gate: GateFile,
    review: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  },
  { additionalProperties: false },
)
export type ExperimentRunInput = Static<typeof ExperimentRunInput>

/** What jobs.experiment holds on a job an experiment made (dispatch reads `agent` over the job type's block). */
export type ExperimentJob = { experiment: string; arm: ExperimentArm; agent?: AgentDef }

/** The candidate's agent block: schema and runtime checks as `jobtype set` runs them, then its defaults. */
export function candidateAgent(value: unknown): AgentDef | Issue {
  const first = Value.Errors(AgentSchema, value).First()
  if (first) return { path: `/candidate${first.path}`, reason: first.message }
  const issue = findAgentIssue(value as Static<typeof AgentSchema>)
  if (issue) return { path: issue.path.replace(/^\/agent/, '/candidate'), reason: issue.reason }
  return agentWithDefaults(value as Static<typeof AgentSchema>)
}

// Keys sorted at every level, so two blocks that differ only in key order hash the same.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

/** sha256 of the agent block with its defaults: what an experiment tested and what `jobtype set` ships must match. */
export function agentHash(agent: AgentDef): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(agent)))
    .digest('hex')
}

export type Findings = { blocker: number; major: number; minor: number }

/** One case and arm, as the tick scored it. */
export type ArmResult = {
  ciGreen: boolean
  prOpened: boolean
  findings: Findings | null
  costUsd: number
}

export type ArmSummary = {
  cases: number
  ciGreenRate: number
  prOpenedRate: number
  // Blocker plus major findings over the arm's cases; null when no case had a review.
  findings: number | null
  costPerCase: number
}

export function summarize(results: ArmResult[]): ArmSummary {
  const n = results.length
  const reviewed = results.filter((r) => r.findings !== null)
  return {
    cases: n,
    ciGreenRate: n === 0 ? 0 : results.filter((r) => r.ciGreen).length / n,
    prOpenedRate: n === 0 ? 0 : results.filter((r) => r.prOpened).length / n,
    findings:
      reviewed.length === 0
        ? null
        : reviewed.reduce((sum, r) => sum + (r.findings?.blocker ?? 0) + (r.findings?.major ?? 0), 0),
    costPerCase: n === 0 ? 0 : results.reduce((sum, r) => sum + r.costUsd, 0) / n,
  }
}

export type Verdict = { verdict: 'passed' | 'scored' | 'failed'; reason: string }

/**
 * The verdict of a finished experiment from both arms' summaries: scored without thresholds, else passed only when
 * the candidate meets every threshold, and failed naming each one it missed.
 */
export function verdictOf(baseline: ArmSummary, candidate: ArmSummary, thresholds: Thresholds | null): Verdict {
  if (thresholds === null) return { verdict: 'scored', reason: 'score only: no thresholds' }
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds }
  const missed: string[] = []
  const pct = (rate: number) => `${Math.round(rate * 100)}%`
  if (t.ci_green === 'not_lower' && candidate.ciGreenRate < baseline.ciGreenRate) {
    missed.push(`ci_green ${pct(candidate.ciGreenRate)} below the baseline's ${pct(baseline.ciGreenRate)}`)
  }
  if (t.pr_opened === 'not_lower' && candidate.prOpenedRate < baseline.prOpenedRate) {
    missed.push(`pr_opened ${pct(candidate.prOpenedRate)} below the baseline's ${pct(baseline.prOpenedRate)}`)
  }
  if (
    t.findings === 'not_higher' &&
    candidate.findings !== null &&
    baseline.findings !== null &&
    candidate.findings > baseline.findings
  ) {
    missed.push(`${candidate.findings} blocker and major findings, the baseline ${baseline.findings}`)
  }
  // A free baseline (no usage reported) compares nothing: any ratio over zero is undefined, not a regression.
  if (baseline.costPerCase > 0 && candidate.costPerCase > t.cost_ratio * baseline.costPerCase) {
    const ratio = (candidate.costPerCase / baseline.costPerCase).toFixed(2)
    missed.push(`cost per case ${ratio} × the baseline's, over ${t.cost_ratio} ×`)
  }
  return missed.length === 0
    ? { verdict: 'passed', reason: 'the candidate met every threshold' }
    : { verdict: 'failed', reason: missed.join('; ') }
}

/** The review's findings from its reported data: { blocker, major, minor } counts, missing ones zero. */
export function findingsOf(data: unknown): Findings | null {
  if (data === null || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  const count = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0)
  if (!['blocker', 'major', 'minor'].some((key) => key in d)) return null
  return { blocker: count(d.blocker), major: count(d.major), minor: count(d.minor) }
}
