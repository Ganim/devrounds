import { sql } from 'kysely'

/**
 * A run's agent block, for a query that joins `jobs` and `job_types` under those names: an experiment arm's block
 * (jobs.experiment, 0086, experiments/driver.ts) over its job type's, so the arm runs, is read and settles as the
 * block it tests while the stored job type stays what it was.
 */
export const RUN_AGENT = sql<unknown>`coalesce(jobs.experiment->'agent', job_types.agent)`
