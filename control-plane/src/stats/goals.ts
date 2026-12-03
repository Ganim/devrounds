import { Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'

/**
 * Delivery goals of the Métricas screen (P5-T64), cx-env's stats/goals.ts over DevRounds: a target per delivery KPI
 * (`kpisOf` in delivery.ts), stored per project in `delivery_goals` (0062_delivery.ts) only when a member changed it; no
 * row means the default below. `GET /stats/delivery` returns each goal already evaluated, `PUT /stats/goals` writes.
 *
 * Status bands: `met` = on the right side of the target; `near` = within 25% past it (20% under it for a "higher is
 * better" goal); `far` = beyond that; `none` = no value in the period. Trend compares with the previous period of the
 * same length: under 5% relative change is `flat`.
 *
 * cx-env's two lane goals (card → PR on the fast lane, /ship p50) are left out: DevRounds runs no lanes, so they would
 * read "Sem dado" forever.
 */

export type GoalUnit = 'ms' | 'ratio' | 'pct' | 'usd'
export type GoalDef = {
  key: string
  label: string
  unit: GoalUnit
  /** `lower`: the value must stay at or under the target; `higher`: at or over it. */
  better: 'lower' | 'higher'
  default: number
  /** Accepted target range, in the unit's raw value (ms, a fraction for `pct`). */
  min: number
  max: number
}

const H = 3_600_000
const M = 60_000
// cx-env's defaults of 28/11/2026, set against its Nov/2026 numbers: each one still asks for a change.
export const GOAL_DEFS: readonly GoalDef[] = [
  {
    key: 'cardToMergeP50',
    label: 'Card → merge (p50)',
    unit: 'ms',
    better: 'lower',
    default: 1.5 * H,
    min: M,
    max: 30 * 24 * H,
  },
  {
    key: 'cardToPrP50',
    label: 'Card → PR (p50)',
    unit: 'ms',
    better: 'lower',
    default: 45 * M,
    min: M,
    max: 30 * 24 * H,
  },
  {
    key: 'prToReadyP50',
    label: 'PR → pronta (p50)',
    unit: 'ms',
    better: 'lower',
    default: 30 * M,
    min: M,
    max: 30 * 24 * H,
  },
  {
    key: 'roundsPerPr',
    label: 'Rodadas de correção por PR',
    unit: 'ratio',
    better: 'lower',
    default: 1.2,
    min: 0,
    max: 50,
  },
  {
    key: 'firstPassRate',
    label: 'Mergeadas sem rodada',
    unit: 'pct',
    better: 'higher',
    default: 0.45,
    min: 0,
    max: 1,
  },
  {
    key: 'conflictsPerPr',
    label: 'Conflitos por PR aberta',
    unit: 'ratio',
    better: 'lower',
    default: 0.1,
    min: 0,
    max: 50,
  },
  {
    key: 'errorsPerPr',
    label: 'Erros de pipeline por PR aberta',
    unit: 'ratio',
    better: 'lower',
    default: 0.5,
    min: 0,
    max: 100,
  },
  {
    key: 'prepFailRate',
    label: 'Falhas de preparação',
    unit: 'pct',
    better: 'lower',
    default: 0.02,
    min: 0,
    max: 1,
  },
  {
    key: 'usdPerMergedPr',
    label: 'Gasto por PR mergeada',
    unit: 'usd',
    better: 'lower',
    default: 7,
    min: 0,
    max: 10_000,
  },
]

export type Goal = GoalDef & {
  target: number
  /** True when the target is the default (no row). */
  isDefault: boolean
}

export async function readGoals(trx: Trx, projectId: string): Promise<Goal[]> {
  const rows = await trx
    .selectFrom('delivery_goals')
    .select(['key', 'target'])
    .where('project_id', '=', projectId)
    .execute()
  const saved = new Map(rows.map((r) => [r.key, Number(r.target)]))
  return GOAL_DEFS.map((d) => {
    const target = saved.get(d.key)
    return { ...d, target: target ?? d.default, isDefault: target === undefined }
  })
}

/** `{ key: number }` sets a target, `{ key: null }` goes back to the default. */
export const GoalsInput = Type.Object(
  {
    goals: Type.Record(Type.String({ minLength: 1, maxLength: 100 }), Type.Union([Type.Number(), Type.Null()]), {
      maxProperties: 50,
    }),
  },
  { additionalProperties: false },
)

/**
 * Sets the project's goals. Human only: an agent must not move the targets its own work is measured against (DR453).
 * Unknown keys (DR101) and out-of-range values (DR101) change nothing.
 */
export function saveGoals(ctx: Ctx, projectKey: string, patch: Record<string, number | null>): Promise<Goal[]> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'change the delivery goals' })
  const defs = new Map(GOAL_DEFS.map((d) => [d.key, d]))
  for (const [key, v] of Object.entries(patch)) {
    const d = defs.get(key) ?? fail('DR101', { path: `/goals/${key}`, reason: 'unknown goal' })
    if (v !== null && (!Number.isFinite(v) || v < d.min || v > d.max)) {
      fail('DR101', { path: `/goals/${key}`, reason: `must be between ${d.min} and ${d.max}` })
    }
  }
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    for (const [key, v] of Object.entries(patch)) {
      if (v === null) {
        await trx.deleteFrom('delivery_goals').where('project_id', '=', project.id).where('key', '=', key).execute()
        continue
      }
      await trx
        .insertInto('delivery_goals')
        .values({ tenant_id: ctx.tenantId, project_id: project.id, key, target: v, updated_by: ctx.actor.id })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'project_id', 'key'])
            .doUpdateSet({ target: v, updated_by: ctx.actor.id, updated_at: sql`now()` }),
        )
        .execute()
    }
    return readGoals(trx, project.id)
  })
}

/** The goals of a project, for a caller that only reads them. */
export function getGoals(ctx: TenantCtx, projectKey: string): Promise<Goal[]> {
  return run(ctx, async (trx) => readGoals(trx, (await findProject(trx, projectKey)).id))
}

export type GoalStatus = 'met' | 'near' | 'far' | 'none'
export type Trend = 'better' | 'worse' | 'flat'

export function goalStatus(g: Pick<GoalDef, 'better'> & { target: number }, value: number | null): GoalStatus {
  if (value === null) return 'none'
  if (g.better === 'lower') return value <= g.target ? 'met' : value <= g.target * 1.25 ? 'near' : 'far'
  return value >= g.target ? 'met' : value >= g.target * 0.8 ? 'near' : 'far'
}

/** Relative change from `previous` to `value` (null when either is missing; ±1 from a zero base). */
export function relChange(value: number | null, previous: number | null): number | null {
  if (value === null || previous === null) return null
  if (previous === 0) return value === 0 ? 0 : Math.sign(value)
  return (value - previous) / Math.abs(previous)
}

export function trendOf(better: 'lower' | 'higher', value: number | null, previous: number | null): Trend | null {
  const c = relChange(value, previous)
  if (c === null) return null
  if (Math.abs(c) < 0.05) return 'flat'
  return c < 0 === (better === 'lower') ? 'better' : 'worse'
}

export type GoalView = Goal & { value: number | null; previous: number | null; status: GoalStatus; trend: Trend | null }

export function evaluateGoals(
  goals: readonly Goal[],
  kpis: Record<string, number | null>,
  previous: Record<string, number | null>,
): GoalView[] {
  return goals.map((g) => {
    const value = kpis[g.key] ?? null
    const prev = previous[g.key] ?? null
    return { ...g, value, previous: prev, status: goalStatus(g, value), trend: trendOf(g.better, value, prev) }
  })
}
