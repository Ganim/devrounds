import { posix, win32 } from 'node:path'
import { fail } from '../errors/error.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import type { SlotAction, SlotHealth, SlotOptions, SlotReport, SlotsView, SlotVerb, SlotView } from './contract.ts'

/**
 * Work slots (P5-T63), cx-env's slots/service.ts over DevRounds: a slot is a row here and every long verb is one run of
 * the project's `work-slot` job type on the slot's machine (slots/machine.ts does the git and devlanes work there and
 * reports back). Nothing here touches a disk, so the rules that need the folder (dirty, a lane running) are the
 * machine's, and the ones that need history (busy, the last outcome, the steps of a refresh) are read off the run.
 *
 * The folder is `<checkout>/../WorkTree/slot-<name>`, cx-env's layout, and the checkout and machine are the project's
 * Novo terminal defaults (session_defaults), the one place a person already said where the repo lives.
 */

export const SLOT_JOB_TYPE = 'work-slot'
const ACTIVE = ['queued', 'offered', 'admitted', 'running']
/** A finished verb stays on its card this long (its URL or its error), unless a newer one replaces it (cx-env). */
const ACTION_KEEP_MS = 30 * 60_000
/** A failed refresh is retried by the tick only after this, unless the base moved (a broken trunk must not loop). */
const FAILED_RETRY_MS = 60 * 60_000
const NO_OPTIONS: SlotOptions = { profiles: [], units: [], errors: [] }

// The folder is the machine's path, not the control plane's: a Windows checkout gets Windows joins wherever this runs.
function slotFolder(checkout: string, name: string) {
  const path = /^[A-Za-z]:|\\/.test(checkout) ? win32 : posix
  return path.join(path.dirname(checkout), 'WorkTree', `slot-${name}`)
}

const ms = (d: Date | string | null) => (d === null ? null : new Date(d).getTime())

type Row = Awaited<ReturnType<typeof loadRows>>[number]

function loadRows(trx: Trx, projectId: string, name?: string) {
  let q = trx
    .selectFrom('work_slots as s')
    .innerJoin('machines as m', 'm.id', 's.machine_id')
    .leftJoin('runs as r', 'r.id', 's.action_run_id')
    .selectAll('s')
    .select([
      'm.name as machine_name',
      'r.state as run_state',
      'r.queued_at as run_queued_at',
      'r.finished_at as run_finished_at',
      'r.failure_summary as run_failure',
    ])
    .select((eb) =>
      eb
        .selectFrom('run_steps as st')
        .select('st.name')
        .whereRef('st.run_id', '=', 's.action_run_id')
        .where('st.finished_at', 'is', null)
        .orderBy('st.step', 'desc')
        .limit(1)
        .as('run_step'),
    )
    .where('s.project_id', '=', projectId)
    .orderBy('s.created_at')
  if (name !== undefined) q = q.where('s.name', '=', name)
  return q.execute()
}

const isBusy = (r: Row) => r.action_run_id !== null && r.run_state !== null && ACTIVE.includes(r.run_state)

async function stepTimes(trx: Trx, runId: string): Promise<Record<string, number>> {
  const steps = await trx
    .selectFrom('run_steps')
    .select(['name', 'started_at', 'finished_at'])
    .where('run_id', '=', runId)
    .where('finished_at', 'is not', null)
    .orderBy('step')
    .execute()
  return Object.fromEntries(steps.map((s) => [s.name, (ms(s.finished_at) ?? 0) - (ms(s.started_at) ?? 0)]))
}

async function view(trx: Trx, r: Row, now: number): Promise<SlotView> {
  const busy = isBusy(r)
  const verb = r.action_verb ?? ''
  const finishedAt = ms(r.run_finished_at)
  let action: SlotAction | null = null
  // `health` is the screen's own reading, never an outcome a person waits for.
  if (r.action_run_id !== null && verb !== 'health' && r.run_state !== null) {
    const ok = busy ? null : r.run_state === 'finished'
    if (busy || (finishedAt !== null && now - finishedAt <= ACTION_KEEP_MS))
      action = {
        action: verb,
        startedAt: ms(r.run_queued_at) ?? now,
        finishedAt: busy ? null : (finishedAt ?? now),
        ok,
        detail: ok === false ? (r.last_error ?? r.run_failure) : r.action_detail,
        result: null,
      }
  }
  const health = r.health as SlotHealth | null
  // While a refresh runs, its finished steps are the card's "Preparo em andamento" chips.
  const lastRefresh =
    busy && verb === 'refresh' && r.action_run_id !== null
      ? await stepTimes(trx, r.action_run_id)
      : (r.last_refresh as Record<string, number> | null)
  const preparedAt = ms(r.prepared_at)
  return {
    name: r.name,
    state: busy && verb === 'refresh' ? 'refreshing' : r.state,
    path: r.path,
    baseRef: r.base_ref,
    profile: r.profile,
    extraUnits: (r.extra_units as string[]) ?? [],
    autoRefresh: r.auto_refresh,
    prepHead: r.prep_head,
    preparedAt,
    templateDb: r.template_db,
    lastError: r.last_error,
    lastRefresh,
    lastStartMs: r.last_start_ms,
    machine: r.machine_name,
    health: health
      ? {
          ...health,
          marker: {
            fresh: r.prep_head !== null && health.worktree.head === r.prep_head,
            prepHead: r.prep_head,
            preparedAt,
          },
        }
      : null,
    healthAt: ms(r.health_at),
    action,
    busy: busy ? `${verb}${r.run_step ? `: ${r.run_step}` : ''}` : null,
  }
}

async function settingsOf(trx: Trx, projectId: string) {
  return trx
    .selectFrom('work_slot_settings')
    .select(['auto_refresh_minutes', 'options'])
    .where('project_id', '=', projectId)
    .executeTakeFirst()
}

/** `GET /slots[?fresh=1]`: every slot as cx-env's screen reads it; `fresh` asks each idle slot's machine to look again. */
export async function slotsView(ctx: Ctx, projectKey: string, o: { fresh?: boolean } = {}): Promise<SlotsView> {
  const now = Date.now()
  const out: SlotsView & { idle: string[] } = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await loadRows(trx, project.id)
    const settings = await settingsOf(trx, project.id)
    // The handoff dialog names the branch it opens, and that prefix is the job type's (work-slot.yaml).
    const type = await trx
      .selectFrom('job_types')
      .select('env_set')
      .where('project_id', '=', project.id)
      .where('key', '=', SLOT_JOB_TYPE)
      .executeTakeFirst()
    const envSet = (type?.env_set ?? {}) as Record<string, unknown>
    return {
      slots: await Promise.all(rows.map((r) => view(trx, r, now))),
      settings: {
        autoRefreshMinutes: settings?.auto_refresh_minutes ?? 10,
        branchPrefix: typeof envSet.DEVROUNDS_BRANCH_PREFIX === 'string' ? envSet.DEVROUNDS_BRANCH_PREFIX : '',
      },
      options: (settings?.options as SlotOptions | null) ?? NO_OPTIONS,
      at: now,
      idle: rows.filter((r) => !isBusy(r)).map((r) => r.name),
    }
  })
  if (o.fresh) for (const name of out.idle) await startVerb(ctx, projectKey, name, 'health').catch(() => undefined)
  const { idle: _idle, ...slots } = out
  return slots
}

export type SlotSetup = { profile?: string; units?: string[]; autoRefresh?: boolean }

async function slotRow(trx: Trx, projectId: string, name: string) {
  const rows = await loadRows(trx, projectId, name)
  return rows[0] ?? fail('DR201', { kind: 'slot', key: name })
}

/** `POST /slots`: the row, then its first refresh (which adds the worktree). */
export async function createSlot(ctx: Ctx, projectKey: string, i: { name: string } & SlotSetup) {
  await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const defaults = await trx
      .selectFrom('session_defaults')
      .select(['cwd', 'machine_id'])
      .where('project_id', '=', project.id)
      .executeTakeFirst()
    const machineId =
      defaults?.machine_id ??
      (await trx.selectFrom('machines').select('id').where('revoked_at', 'is', null).execute()).map((m) => m.id).at(0)
    if (!defaults || !machineId) fail('DR341', { project: projectKey })
    const taken = await trx
      .selectFrom('work_slots')
      .select('id')
      .where('project_id', '=', project.id)
      .where('name', '=', i.name)
      .executeTakeFirst()
    if (taken) fail('DR101', { path: 'name', reason: `slot ${i.name} already exists` })
    await trx
      .insertInto('work_slots')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        machine_id: machineId,
        name: i.name,
        checkout: defaults.cwd,
        path: slotFolder(defaults.cwd, i.name),
        profile: i.profile ?? 'default',
        extra_units: JSON.stringify(i.units ?? []),
        auto_refresh: i.autoRefresh ?? true,
      })
      .execute()
  })
  return startVerb(ctx, projectKey, i.name, 'refresh')
}

/** `POST /slots/<name>/configure`: what the next start or refresh uses. */
export function configureSlot(ctx: Ctx, projectKey: string, name: string, i: SlotSetup) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await slotRow(trx, project.id, name)
    await trx
      .updateTable('work_slots')
      .set({
        ...(i.profile !== undefined ? { profile: i.profile } : {}),
        ...(i.units !== undefined ? { extra_units: JSON.stringify(i.units) } : {}),
        ...(i.autoRefresh !== undefined ? { auto_refresh: i.autoRefresh } : {}),
        updated_at: new Date(),
      })
      .where('project_id', '=', project.id)
      .where('name', '=', name)
      .execute()
    return { name }
  })
}

/** `POST /slots/<name>/rename`: the row only; the folder and the lane stay (cx-env). */
export function renameSlot(ctx: Ctx, projectKey: string, name: string, to: string) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await slotRow(trx, project.id, name)
    if (isBusy(row)) fail('DR340', { slot: name, verb: row.action_verb ?? '' })
    const taken = await trx
      .selectFrom('work_slots')
      .select('id')
      .where('project_id', '=', project.id)
      .where('name', '=', to)
      .executeTakeFirst()
    if (taken && to !== name) fail('DR101', { path: 'to', reason: `slot ${to} already exists` })
    await trx.updateTable('work_slots').set({ name: to, updated_at: new Date() }).where('id', '=', row.id).execute()
    return { name: to }
  })
}

/** `PUT /slots/settings`: the auto-refresh interval of the project's slots. */
export function saveSlotSettings(ctx: Ctx, projectKey: string, autoRefreshMinutes: number) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await trx
      .insertInto('work_slot_settings')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, auto_refresh_minutes: autoRefreshMinutes })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'project_id'])
          .doUpdateSet({ auto_refresh_minutes: autoRefreshMinutes, updated_at: new Date() }),
      )
      .execute()
    return { autoRefreshMinutes }
  })
}

/**
 * `stop` and `health` only read or stop a lane, but a `work-slot` run is admitted by the memory a refresh needs (its
 * learned need is the p90 of every verb's runs), so they queued behind a refresh of another slot. A project with the
 * `work-slot-light` job type (roadmap/fixtures/job-types/work-slot-light.yaml) runs them there instead; one without it
 * keeps the old single type. The light type lists the template-DB variables in job_env and gets their values from the
 * `work-slot` type's env_set, so the project configures them once.
 */
export const SLOT_LIGHT_JOB_TYPE = 'work-slot-light'
const LIGHT_VERBS: readonly SlotVerb[] = ['stop', 'health']
const LIGHT_ENV = ['DEVROUNDS_SLOT_PG_CONTAINER', 'DEVROUNDS_SLOT_REDIS_CONTAINER', 'DEVROUNDS_SLOT_ENV_PULL']

async function jobTypeOf(trx: Trx, projectId: string, verb: SlotVerb) {
  if (!LIGHT_VERBS.includes(verb)) return { jobTypeKey: SLOT_JOB_TYPE, env: undefined }
  const types = await trx
    .selectFrom('job_types')
    .select(['key', 'env_set'])
    .where('project_id', '=', projectId)
    .where('key', 'in', [SLOT_JOB_TYPE, SLOT_LIGHT_JOB_TYPE])
    .execute()
  if (!types.some((t) => t.key === SLOT_LIGHT_JOB_TYPE)) return { jobTypeKey: SLOT_JOB_TYPE, env: undefined }
  const set = (types.find((t) => t.key === SLOT_JOB_TYPE)?.env_set ?? {}) as Record<string, unknown>
  const env = Object.fromEntries(
    LIGHT_ENV.flatMap((name) => (typeof set[name] === 'string' ? [[name, set[name]]] : [])),
  )
  return { jobTypeKey: SLOT_LIGHT_JOB_TYPE, env }
}

/**
 * One verb as a run of `work-slot` on the slot's machine (`slot exec <verb> <name> …`). The cwd is the slot's folder,
 * except where it may not exist yet or is about to go (a first refresh, a delete): Windows does not remove a folder a
 * process runs in.
 */
export async function startVerb(
  ctx: Ctx,
  projectKey: string,
  name: string,
  verb: SlotVerb,
  extra: { slug?: string; tag?: string; force?: boolean } = {},
) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await slotRow(trx, project.id, name)
    if (isBusy(row)) fail('DR340', { slot: name, verb: row.action_verb ?? '' })
    // The last reading already shows changes: refused here, so the screen opens the modal again with the force box
    // (cx-env SLOT_DIRTY). A reading too old to know is caught by the machine, which reports `SLOT_DIRTY` the same way.
    const changes = (row.health as SlotHealth | null)?.worktree.changes ?? 0
    if (verb === 'delete' && !extra.force && changes > 0) fail('DR342', { slot: name, changes: String(changes) })
    const outside = verb === 'delete' || (verb === 'refresh' && row.prepared_at === null && row.health === null)
    const args = [verb, name]
    if (extra.slug) args.push('--slug', extra.slug)
    if (extra.tag) args.push('--tag', extra.tag)
    if (extra.force) args.push('--force')
    const { jobTypeKey, env } = await jobTypeOf(trx, project.id, verb)
    const queued = await enqueueRun(
      { ...ctx, trx },
      {
        projectKey,
        jobTypeKey,
        cwd: outside ? row.checkout : row.path,
        machineName: row.machine_name,
        args,
        env,
      },
    )
    await trx
      .updateTable('work_slots')
      .set({ action_verb: verb, action_run_id: queued.id, action_detail: null, updated_at: new Date() })
      .where('id', '=', row.id)
      .execute()
    return { name, verb, run: queued.id }
  })
}

/** `GET /slots/<name>/job`: what the machine needs to do a verb (slots/machine.ts SlotJob, less the run's own args). */
export function slotJob(ctx: TenantCtx, projectKey: string, name: string) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const r = await slotRow(trx, project.id, name)
    return {
      name: r.name,
      path: r.path,
      checkout: r.checkout,
      baseRef: r.base_ref,
      profile: r.profile,
      extraUnits: (r.extra_units as string[]) ?? [],
      prepHead: r.prep_head,
      templateDb: r.template_db,
      state: r.state,
    }
  })
}

/** `PUT /slots/<name>/report`: what a slot run found. A delete's report removes the row. */
export function reportSlot(ctx: TenantCtx, projectKey: string, name: string, r: SlotReport) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await slotRow(trx, project.id, name)
    if (r.options)
      await trx
        .insertInto('work_slot_settings')
        .values({ tenant_id: ctx.tenantId, project_id: project.id, options: JSON.stringify(r.options) })
        .onConflict((oc) =>
          oc
            .columns(['tenant_id', 'project_id'])
            .doUpdateSet({ options: JSON.stringify(r.options), updated_at: new Date() }),
        )
        .execute()
    if (r.deleted) {
      await trx.deleteFrom('work_slots').where('id', '=', row.id).execute()
      return { name, deleted: true }
    }
    await trx
      .updateTable('work_slots')
      .set({
        ...(r.state !== undefined ? { state: r.state } : {}),
        ...(r.preparedAt !== undefined ? { prepared_at: new Date(r.preparedAt) } : {}),
        ...(r.prepHead !== undefined ? { prep_head: r.prepHead } : {}),
        ...(r.templateDb !== undefined ? { template_db: r.templateDb } : {}),
        ...(r.lastRefresh !== undefined ? { last_refresh: JSON.stringify(r.lastRefresh) } : {}),
        ...(r.lastStartMs !== undefined ? { last_start_ms: r.lastStartMs } : {}),
        ...(r.lastError !== undefined ? { last_error: r.lastError } : {}),
        ...(r.state !== undefined ? { failed_at: r.state === 'failed' ? new Date() : null } : {}),
        ...(r.health !== undefined ? { health: JSON.stringify(r.health), health_at: new Date() } : {}),
        ...(r.detail !== undefined && r.verb !== 'health' ? { action_detail: r.detail } : {}),
        updated_at: new Date(),
      })
      .where('id', '=', row.id)
      .execute()
    return { name }
  })
}

/**
 * `POST /slots/tick` (the `work-slot-tick` schedule, cx-env's auto-refresh tick): every idle slot whose reading is
 * older than the project's interval is read again, and one that wants it is refreshed: never prepared, marked stale,
 * failed over an hour ago, or behind its base with nothing in the way (clean, detached, lane stopped).
 */
export async function tickSlots(ctx: Ctx, projectKey: string, now = Date.now()) {
  const due = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const minutes = (await settingsOf(trx, project.id))?.auto_refresh_minutes ?? 10
    const rows = await loadRows(trx, project.id)
    return rows
      .filter((r) => !isBusy(r))
      .flatMap((r): { name: string; verb: SlotVerb }[] => {
        const health = r.health as SlotHealth | null
        const failedAt = ms(r.failed_at) ?? 0
        const wants =
          r.auto_refresh &&
          (r.state === 'new' ||
            r.state === 'stale' ||
            (r.state === 'failed' && now - failedAt > FAILED_RETRY_MS) ||
            (health !== null && (health.worktree.behind ?? 0) > 0 && health.refreshBlocker === null))
        if (wants) return [{ name: r.name, verb: 'refresh' }]
        const read = ms(r.health_at) ?? 0
        return now - read > minutes * 60_000 ? [{ name: r.name, verb: 'health' }] : []
      })
  })
  for (const d of due) await startVerb(ctx, projectKey, d.name, d.verb).catch(() => undefined)
  return { queued: due }
}
