import { sql } from 'kysely'
import { fail } from '../errors/error.ts'

// A keyset cursor over (time, id), base64url of `<microseconds since epoch>.<uuid>`. Microseconds, not a Date:
// timestamptz keeps them and a JS Date does not, so a cursor built from a Date would repeat or skip rows queued in
// the same millisecond. Shared by the list routes (api/view-routes.ts) and the work board (flows/service.ts).
export type Cursor = { us: string; id: string }
const CURSOR = /^(\d{1,17})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

const encodeCursor = (us: string, id: string): string => Buffer.from(`${us}.${id}`).toString('base64url')

export function decodeCursor(cursor: string | undefined): Cursor | null {
  if (cursor === undefined) return null
  const match = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'))
  if (!match) fail('DR101', { path: 'querystring/cursor', reason: 'is not a cursor this list returned' })
  return { us: match[1], id: match[2] }
}

// Rows strictly after the cursor in (time desc, id desc) order. The bigint times an interval of one microsecond is
// exact: the product stays below 2^53.
export const before = (time: string, id: string, c: Cursor) =>
  sql<boolean>`(${sql.ref(time)}, ${sql.ref(id)}) < (timestamptz 'epoch' + ${c.us}::bigint * interval '1 microsecond', ${c.id}::uuid)`
export const micros = (time: string) => sql<string>`(extract(epoch from ${sql.ref(time)}) * 1000000)::bigint`

// One page plus one row: the extra row says whether there is a next page, and is not returned.
export function paged<T>(rows: (T & { us: string; id: string })[], limit: number) {
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return { page, nextCursor: rows.length > limit && last ? encodeCursor(last.us, last.id) : null }
}
