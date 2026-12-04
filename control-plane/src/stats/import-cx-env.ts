import { DatabaseSync } from 'node:sqlite'
import type { Insertable, Kysely } from 'kysely'
import type { Database, ImportedHistoryTable } from '../db/schema.ts'
import { fail } from '../errors/error.ts'

/**
 * Imports a project's delivery history from cx-env's database (P5-T75, `devrounds-admin import cx-env`), so the
 * Métricas screen counts what cx-env's panel counts before the project moves over:
 * - every actionable top-level `pr-round` run is a correction round of its pull request (cx-env stats/delivery.ts);
 * - every top-level `task-to-pr` run is a start of work on its TAG; the earliest is the card's start.
 * cx-env's other card-start source, /work pipeline runs read from its trace markers, is left out.
 *
 * The file is opened read-only and nothing is written to cx-env. Rows are keyed by cx-env's run id, so running the
 * import again (the file keeps growing until the cut-over) only adds the runs that are new.
 */
export type CxImport = { rounds: number; cardStarts: number; added: number }

type CxRun = { id: number; flow: string; input: string; created_at: number }

const PR_URL = /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/

function parse(input: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(input)
    return value !== null && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

export async function importCxEnv(
  admin: Kysely<Database>,
  o: { tenantId: string; projectKey: string; file: string },
): Promise<CxImport> {
  const project = await admin
    .selectFrom('projects')
    .select('id')
    .where('tenant_id', '=', o.tenantId)
    .where('key', '=', o.projectKey)
    .executeTakeFirst()
  if (!project) return fail('DR201', { kind: 'project', key: o.projectKey })
  const cx = new DatabaseSync(o.file, { readOnly: true })
  let runs: CxRun[]
  try {
    runs = cx
      .prepare(
        `SELECT id, flow, input, created_at FROM runs
         WHERE parent_run_id IS NULL AND flow IN ('pr-round', 'task-to-pr') ORDER BY id`,
      )
      .all() as CxRun[]
  } finally {
    cx.close()
  }
  const rows = runs.flatMap((r): Insertable<ImportedHistoryTable>[] => {
    const input = parse(r.input)
    const tag = typeof input?.tag === 'string' && input.tag !== '' ? input.tag : null
    const base = { tenant_id: o.tenantId, project_id: project.id, source: 'cx-env' as const, source_id: `runs:${r.id}` }
    const at = new Date(Number(r.created_at))
    if (r.flow === 'task-to-pr')
      return tag === null ? [] : [{ ...base, kind: 'card_start', tag, repo: null, pr: null, at }]
    const repo = typeof input?.url === 'string' ? PR_URL.exec(input.url)?.[1] : undefined
    if (input?.change !== 'actionable' || typeof input.pr !== 'number' || repo === undefined) return []
    return [{ ...base, kind: 'round', tag, repo, pr: input.pr, at }]
  })
  let added = 0
  for (let i = 0; i < rows.length; i += 500) {
    const result = await admin
      .insertInto('imported_history')
      .values(rows.slice(i, i + 500))
      .onConflict((c) => c.columns(['tenant_id', 'project_id', 'source', 'source_id']).doNothing())
      .executeTakeFirst()
    added += Number(result.numInsertedOrUpdatedRows ?? 0)
  }
  return {
    rounds: rows.filter((r) => r.kind === 'round').length,
    cardStarts: rows.filter((r) => r.kind === 'card_start').length,
    added,
  }
}
