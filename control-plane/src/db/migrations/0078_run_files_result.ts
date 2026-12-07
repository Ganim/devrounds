import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Run files and run result (P7-T05, P7 design §2.C 13, §3.C).
//
// job_files: files a job starts with, written by the executor under `in/` of the run's directory (feature
// run-files). The bytes live here, in the job, so a retry of the job gets the same files. At most 1 MiB in all and 50
// files per job, checked by jobs/files.ts; the check here is one file's size only. Paths are unique ignoring case,
// as the executor refuses two that a Windows file system would read as one.
//
// job_types.expect_result: the run leaves `out/result.json` and the executor returns it (feature run-result). The
// control plane stores it as the run's run_results row, so `run show` reads it like any reported result.
const STATEMENTS = [
  `create table job_files (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    job_id uuid not null,
    path text not null check (char_length(path) between 1 and 200),
    content bytea not null check (octet_length(content) <= 1048576),
    unique (tenant_id, id),
    foreign key (tenant_id, job_id) references jobs (tenant_id, id)
  )`,
  ...isolate('job_files', 'tenant_id'),
  'create unique index job_files_path on job_files (tenant_id, job_id, lower(path))',
  'alter table job_types add column expect_result boolean not null default false',
]

export const runFilesResult: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
