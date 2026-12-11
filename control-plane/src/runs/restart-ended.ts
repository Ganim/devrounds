import { sql } from 'kysely'
import { UNSUPERVISED_SUMMARY } from './record.ts'

/**
 * SQL predicate on runs alias `alias`: a run of a service job type (job_types.service set) that an executor restart
 * ended, found dead while unsupervised or orphaned (runs/record.ts applyOrphans). The scheduler starts the service
 * again (scheduler/services.ts), so such an end says the machine restarted, not that the service failed; run
 * indicators, the improvement report and measured indicators leave it out (F-0119). A service run that failed on its
 * own still counts.
 */
export function restartEndedService(alias: string) {
  // failure_summary is null on most runs: `is not distinct from` keeps the predicate false there, never null, so
  // `not` of it keeps the run.
  return sql`((${sql.ref(`${alias}.state`)} = 'orphaned'
      or (${sql.ref(`${alias}.state`)} = 'failed'
        and ${sql.ref(`${alias}.failure_summary`)} is not distinct from ${UNSUPERVISED_SUMMARY}))
    and exists (select 1 from job_types restart_jt
      where restart_jt.id = ${sql.ref(`${alias}.job_type_id`)} and restart_jt.service is not null))`
}
