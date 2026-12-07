import { sql } from 'kysely'
import { DevRoundsError, explain } from '../errors/error.ts'
import type { Trx } from '../planning/resolve.ts'

// The label of the run_results row a run's out/result.json is stored as (feature run-result, P7 design §2.C 13).
export const FILE_RESULT_LABEL = 'result'

// run_results.data holds at most 64 KiB in jsonb's text form (0032_agent_runs.ts), which adds a space after every
// colon and comma that the executor's 64 KiB file limit does not count.
const STORED_MAX_BYTES = 65536

/**
 * Stores the result a run returned on RunFinished as its run_results row, once: a row the run already reported stays.
 * Returns null when it is stored, or the failure summary (DR562) when the value does not fit the column, so the run
 * ends infra instead of the event failing again at every replay.
 */
export async function storeFileResult(
  trx: Trx,
  tenantId: string,
  runId: string,
  value: unknown,
): Promise<string | null> {
  const json = JSON.stringify(value)
  const { rows } = await sql<{ bytes: number }>`select octet_length(${json}::jsonb::text) as bytes`.execute(trx)
  if (rows[0].bytes > STORED_MAX_BYTES) {
    const error = new DevRoundsError('DR562', {
      run: runId,
      reason: `its result is ${rows[0].bytes} bytes once stored, over ${STORED_MAX_BYTES}`,
    })
    return `${error.code} ${explain(error.code, error.data).text}`
  }
  await trx
    .insertInto('run_results')
    .values({ tenant_id: tenantId, run_id: runId, label: FILE_RESULT_LABEL, data: json })
    .onConflict((oc) => oc.column('run_id').doNothing())
    .execute()
  return null
}
