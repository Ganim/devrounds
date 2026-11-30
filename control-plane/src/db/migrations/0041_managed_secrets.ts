import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import type { MigrationOptions } from './index.ts'

// Secrets a provider keeps fresh (P4-T15, engines/credentials): a short-lived token derived from a human's login (a
// code host's user-to-server token, P4 design §2.A 5 and §2.G 34), rewritten by the control plane before it ends.
//
// `managed_by` names the provider that rewrites the value; a human `secret set` clears it, since a value typed by
// hand is nobody's to refresh. `expires_at` is when the value stops working: dispatch refuses an expired secret
// (DR320) instead of handing a run a token that fails on its first call. Both are null for an ordinary secret.
//
// Why security definer: the refresh loop finds the tenants holding managed secrets before any tenant is chosen, as
// webhook_relay_tenants (0040) does; each refresh then happens inside its tenant. Only tenant ids come out.
export function managedSecrets({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        'alter table secrets add column expires_at timestamptz',
        `alter table secrets add column managed_by text check (managed_by ~ '^[a-z0-9][a-z0-9/._-]{0,127}$')`,
        `create function managed_secret_tenants(p_provider text)
          returns table (tenant_id uuid)
          language sql stable security definer set search_path = pg_catalog, public, pg_temp
          as $$
            select distinct s.tenant_id from public.secrets s
            where s.managed_by = p_provider and s.deleted_at is null
          $$`,
        'revoke all on function managed_secret_tenants(text) from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function managed_secret_tenants(text) to ${sql.id(appRole)}`.execute(db)
    },
  }
}
