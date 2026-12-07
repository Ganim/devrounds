import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Run capture (P7-T06, P7 design §2.C 21, §3.F).
//
// job_types.capture: the commands the executor runs in the run's cwd before and after the run (feature capture);
// the stdout of the last `after` one comes back on RunFinished and is stored as a private `patch` artifact.
// The artifacts kind check gains `patch`. Written only by the control plane, never through the hub upload, so a
// `patch` is always a run's own capture. The check was inline in 0048, so Postgres named it artifacts_kind_check.
const STATEMENTS = [
  'alter table job_types add column capture jsonb',
  'alter table artifacts drop constraint artifacts_kind_check',
  `alter table artifacts add constraint artifacts_kind_check
    check (kind in ('screenshot', 'video', 'trace', 'har', 'diff', 'baseline', 'file', 'patch'))`,
]

export const runCapture: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
