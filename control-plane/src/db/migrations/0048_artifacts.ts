import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Artifacts (P4-T07, engines/storage/artifacts.ts; P4 design §2.E 27): a file a run uploaded through its machine's hub
// (screenshot, video, trace, HAR, diff, baseline, other), as a row here and an object in a storage provider. A private
// artifact lives on the control plane's own disk and is served only to the tenant's members; an unlisted one lives in
// an object store, public to whoever has its exact URL, under a key with a 128-bit random prefix.
//
// The checks repeat the engine's rules so no writer can store what the criterion forbids: only screenshots and diffs
// may be unlisted (HAR files and traces carry cookies and tokens), and only as an image (its type proven by its magic
// bytes at upload), an unlisted artifact has its URL and expires within 15 days. `expires_at` null is kept until removed by hand (a baseline, which P4-T06 supersedes); the hourly sweep
// deletes the object, then the row, of every artifact past it.
const TABLE = `create table artifacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  project_id uuid not null,
  run_id uuid not null,
  task_id uuid,
  kind text not null check (kind in ('screenshot', 'video', 'trace', 'har', 'diff', 'baseline', 'file')),
  name text not null check (name ~ '^[A-Za-z0-9._-]{1,120}$'),
  content_type text not null check (content_type ~ '^[a-z]+/[a-z0-9.+-]{1,80}$'),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  provider text not null check (provider ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  object_key text not null check (char_length(object_key) between 1 and 300),
  visibility text not null check (visibility in ('private', 'unlisted')),
  url text check (url ~ '^https?://' and length(url) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id),
  foreign key (tenant_id, run_id) references runs (tenant_id, id),
  foreign key (tenant_id, task_id) references tasks (tenant_id, id),
  foreign key (tenant_id, created_by) references members (tenant_id, id),
  check (visibility = 'private' or kind in ('screenshot', 'diff')),
  check (visibility = 'private' or content_type in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  check ((visibility = 'unlisted') = (url is not null)),
  check (visibility = 'private' or expires_at <= created_at + interval '15 days')
)`

// Why security definer: the sweep (engines/storage/artifacts.ts pruneExpiredArtifacts) finds the expired artifacts of
// every tenant before any tenant is chosen, then deletes each inside its tenant. Same hardening as idle_sessions
// (0042); ids only, a batch at a time.
const EXPIRED_ARTIFACTS = `create function expired_artifacts(p_now timestamptz, p_limit int)
  returns table (tenant_id uuid, artifact_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select a.tenant_id, a.id from public.artifacts a
    where a.expires_at < p_now
    order by a.expires_at
    limit p_limit
  $$`

const FUNCTION = 'expired_artifacts(timestamptz, int)'

export function artifacts({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        TABLE,
        ...isolate('artifacts', 'tenant_id'),
        // The gallery reads by run, by task and by project, newest first; the sweep by expiry.
        'create index artifacts_run_id on artifacts (tenant_id, run_id, created_at)',
        // Not partial: it also serves the (tenant_id, task_id) foreign key's checks when a task goes.
        'create index artifacts_task_id on artifacts (tenant_id, task_id, created_at)',
        'create index artifacts_project_id on artifacts (tenant_id, project_id, created_at desc)',
        'create index artifacts_created_by on artifacts (tenant_id, created_by)',
        'create index artifacts_expires_at on artifacts (expires_at) where expires_at is not null',
        // The gallery strips and the artifacts page (web/src/data/topics.ts `artifact`).
        `create trigger artifacts_live after insert or update or delete on artifacts
          for each row execute function live_notify('artifact', 'project_id', 'run_id')`,
        EXPIRED_ARTIFACTS,
        `revoke all on function ${FUNCTION} from public`,
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function ${sql.raw(FUNCTION)} to ${sql.id(appRole)}`.execute(db)
    },
  }
}
