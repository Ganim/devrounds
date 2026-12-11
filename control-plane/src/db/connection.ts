import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from './schema.ts'

export function createDb(url: string): Kysely<Database> {
  const pool = new pg.Pool({ connectionString: url })
  // An idle client's error (its backend terminated by a server restart, a pg_terminate_backend or a DROP DATABASE ...
  // WITH (FORCE)) is re-emitted on the pool after the pool has discarded that client; with no listener it is an
  // uncaught 'error' that ends the process. The next query opens a new client, and a query in flight still gets its own
  // error. pool.end() does not wait for its clients' sockets to close either, so a database dropped right after a
  // destroy() hits a closing client this way (F-0120).
  pool.on('error', () => {})
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
}
