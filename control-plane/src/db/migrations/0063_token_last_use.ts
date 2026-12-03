import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Configurações › Conta e acesso (P5-T68) shows when each token was last used, so a person can tell a forgotten token
// from one an agent still needs before revoking it. auth/tokens.ts writes it at most once a minute per token.
export const tokenLastUse: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`alter table api_tokens add column last_used_at timestamptz`.execute(db)
  },
}
