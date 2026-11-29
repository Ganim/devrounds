import { handleRelay, type RelayEnv, type RelayStore, type StoredDelivery } from './relay.ts'

// The relay as a Cloudflare Worker (wrangler.toml beside this file): every request goes to one Durable Object, whose
// SQLite storage is the queue, so a put and a pull never race across isolates. Durable Objects with SQLite storage are
// on the Workers free plan. Secrets: `wrangler secret put WEBHOOK_SECRET` (the GitHub App's webhook secret, the same
// value as vault secret github-webhook-secret) and `wrangler secret put RELAY_TOKEN` (the same value as vault secret
// webhook-relay-token). Deploy with `wrangler deploy` from this directory. The relay logs nothing about a delivery.
//
// The few Cloudflare runtime types used are declared here, so the control plane's typecheck covers this file without
// the Workers type package.

type SqlCursor = { toArray(): Record<string, unknown>[]; rowsWritten: number }
type DurableObjectState = { storage: { sql: { exec(query: string, ...bindings: unknown[]): SqlCursor } } }
type DurableObjectStub = { fetch(request: Request): Promise<Response> }
type DurableObjectNamespace = { idFromName(name: string): unknown; get(id: unknown): DurableObjectStub }
type Env = RelayEnv & { RELAY: DurableObjectNamespace }

class SqliteRelayStore implements RelayStore {
  readonly #sql: DurableObjectState['storage']['sql']

  constructor(state: DurableObjectState) {
    this.#sql = state.storage.sql
    this.#sql.exec(`create table if not exists deliveries (
      id text primary key, source text not null, received_at text not null, headers text not null, body text not null
    )`)
    this.#sql.exec('create index if not exists deliveries_received_at on deliveries (received_at)')
  }

  async put(d: StoredDelivery): Promise<boolean> {
    const cursor = this.#sql.exec(
      'insert into deliveries (id, source, received_at, headers, body) values (?, ?, ?, ?, ?) on conflict (id) do nothing',
      d.id,
      d.source,
      d.received_at,
      JSON.stringify(d.headers),
      d.body,
    )
    return cursor.rowsWritten > 0
  }

  async list(limit: number): Promise<StoredDelivery[]> {
    return this.#sql
      .exec('select id, source, received_at, headers, body from deliveries order by received_at, id limit ?', limit)
      .toArray()
      .map((row) => ({
        id: String(row.id),
        source: String(row.source),
        received_at: String(row.received_at),
        headers: JSON.parse(String(row.headers)) as Record<string, string>,
        body: String(row.body),
      }))
  }

  async remove(ids: string[]): Promise<number> {
    let removed = 0
    for (const id of ids) removed += this.#sql.exec('delete from deliveries where id = ?', id).rowsWritten
    return removed
  }

  async prune(before: string): Promise<void> {
    this.#sql.exec('delete from deliveries where received_at < ?', before)
  }
}

export class RelayQueue {
  readonly #store: SqliteRelayStore
  readonly #env: Env

  constructor(state: DurableObjectState, env: Env) {
    this.#store = new SqliteRelayStore(state)
    this.#env = env
  }

  fetch(request: Request): Promise<Response> {
    return handleRelay(request, this.#env, this.#store)
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.RELAY.get(env.RELAY.idFromName('relay')).fetch(request)
  },
}
