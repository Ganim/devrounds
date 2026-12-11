import type { SessionState } from '../db/schema.ts'
import { TERMINAL } from '../runs/states.ts'
import { run, type TenantCtx } from './resolve.ts'

// The projects a member can switch between in the web view's header (P5 parity row 3, cx-env `v2ProjectsHtml`): every
// project of the member's tenant, since membership is per tenant, with what each one has going on right now.

export type ProjectSummary = {
  key: string
  name: string
  // Sessions whose run is still live (sessions/service.ts effectiveState): not parked, not ended.
  online: number
  // Of those, the ones whose agent waits for a person: a question, or an idle prompt waiting for the next instruction.
  // cx-env's blue badge ("esperando você").
  waiting: number
  // Runs executing on a machine now that no session shows (no tab): the header's "em segundo plano", which cx-env counts
  // apart from the terminals (v2Header). A session's own run is already in `online` (F-0111).
  running: number
  // The tenant's default project (P5-T124): listed first, and what a device opens before it picked one.
  isDefault: boolean
  // What "Novo terminal" opens in it (session_defaults): the folder, the skip-permissions box and the start commands;
  // null path = never set.
  path: string | null
  skipPermissions: boolean
  startCommands: string[]
}

const ONLINE: SessionState[] = ['working', 'waiting_input', 'question']
const WAITING: SessionState[] = ['waiting_input', 'question']

export function listProjects(ctx: TenantCtx): Promise<ProjectSummary[]> {
  return run(ctx, async (trx) => {
    // A removed project (archived_at) leaves the list only; the default comes first, as in cx-env's.
    const projects = await trx
      .selectFrom('projects as p')
      .leftJoin('session_defaults as d', 'd.project_id', 'p.id')
      .select(['p.id', 'p.key', 'p.name', 'p.is_default', 'd.cwd', 'd.skip_permissions', 'd.start_commands'])
      .where('p.archived_at', 'is', null)
      .orderBy('p.is_default', 'desc')
      .orderBy('p.name')
      .orderBy('p.key')
      .execute()
    // A session row keeps its last reported state after its run ends; only a live run makes it online, as in the
    // sessions list.
    const sessions = await trx
      .selectFrom('sessions as s')
      .innerJoin('runs as r', 'r.id', 's.run_id')
      .select((eb) => [
        's.project_id',
        eb.fn.countAll<string>().as('online'),
        eb.fn.countAll<string>().filterWhere('s.state', 'in', WAITING).as('waiting'),
      ])
      .where('s.state', 'in', ONLINE)
      .where('r.state', 'not in', TERMINAL)
      .groupBy('s.project_id')
      .execute()
    const runs = await trx
      .selectFrom('runs')
      .select((eb) => ['project_id', eb.fn.countAll<string>().as('running')])
      .where('state', '=', 'running')
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('sessions as s').select('s.id').whereRef('s.run_id', '=', 'runs.id'))),
      )
      .groupBy('project_id')
      .execute()
    const live = new Map(sessions.map((s) => [s.project_id, s]))
    const running = new Map(runs.map((r) => [r.project_id, Number(r.running)]))
    return projects.map((p) => ({
      key: p.key,
      name: p.name,
      online: Number(live.get(p.id)?.online ?? 0),
      waiting: Number(live.get(p.id)?.waiting ?? 0),
      running: running.get(p.id) ?? 0,
      isDefault: p.is_default,
      path: p.cwd,
      skipPermissions: p.skip_permissions ?? false,
      startCommands: (p.start_commands as string[] | null) ?? [],
    }))
  })
}
