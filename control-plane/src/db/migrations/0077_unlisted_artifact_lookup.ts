import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import type { MigrationOptions } from './index.ts'

// An unlisted artifact is served by the control plane at /a/<key> (P6-T11), not from a public bucket URL, so the
// request that reads it names only the object key: no member, no tenant. This function is the one place that turns a
// key into the owning tenant and artifact, and only for an unlisted artifact that has not expired. Security definer for
// the same reason as expired_artifacts (0048): the lookup runs before any tenant is chosen. Same hardening; the key's
// 128-bit random prefix is what makes it unguessable, so the function returns ids only.
const FUNCTION = 'unlisted_artifact(text)'

export function unlistedArtifactLookup({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        // Partial: only unlisted rows are ever looked up by key.
        `create index artifacts_unlisted_key on artifacts (object_key) where visibility = 'unlisted'`,
        `create function ${FUNCTION}
          returns table (tenant_id uuid, artifact_id uuid)
          language sql stable security definer set search_path = pg_catalog, public, pg_temp
          as $$
            select a.tenant_id, a.id from public.artifacts a
            where a.visibility = 'unlisted' and a.object_key = $1 and a.expires_at > now()
            limit 1
          $$`,
        `revoke all on function ${FUNCTION} from public`,
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function ${sql.raw(FUNCTION)} to ${sql.id(appRole)}`.execute(db)
    },
  }
}
