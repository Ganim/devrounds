import { SlotFailure } from './failure.ts'

// The lane-DB half of a work slot (P5-T117), as cx-env's slots/plan.ts does it: after a refresh the lane DB is copied
// to `<db>_tpl` (the "banco modelo"), and a reset copies it back, so a reset takes seconds instead of a reseed. Only a
// lane DB is ever touched: devlanes names it `<base>_lane<N>` for a lane N ≥ 1, and lane 0 is the main checkout's own
// DB, which a slot must never drop.

const LANE_DB = /^[a-z][a-z0-9_]{0,40}_lane[1-9]\d{0,2}$/

export function assertLaneDb(db: string): string {
  if (!LANE_DB.test(db))
    throw new SlotFailure(`SLOT_DB_UNSAFE: ${JSON.stringify(db)} is not a lane DB; not touching it`)
  return db
}

export function templateDbName(laneDb: string): string {
  return `${assertLaneDb(laneDb)}_tpl`
}

/** `template` back to the lane DB it was taken from, checked against the formula above. */
export function laneDbOfTemplate(template: string): string {
  return assertLaneDb(template.replace(/_tpl$/, ''))
}

/** SQL that replaces `target` with a copy of `source` (both checked names); connections are forced out first. */
export function cloneDbSql(source: string, target: string): string[] {
  return [
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('${source}', '${target}') AND pid <> pg_backend_pid()`,
    `DROP DATABASE IF EXISTS "${target}" WITH (FORCE)`,
    `CREATE DATABASE "${target}" TEMPLATE "${source}"`,
  ]
}

// devlanes unit states that hold no process (cx-env plan.ts UNIT_DORMANT).
const DORMANT = new Set(['idle', 'stopped', 'exited', 'failed', 'external'])

/**
 * After a reset the APIs reconnect by themselves, but queue workers keep schedulers registered against the old rows,
 * so the running services tagged `queue` restart (cx-env plan.ts dbResetRestartUnits, measured there).
 */
export function resetRestartUnits(units: { name: string; state: string; kind: string; tags: string[] }[]): string[] {
  return units
    .filter((u) => u.kind === 'service' && !DORMANT.has(u.state) && u.tags.includes('queue'))
    .map((u) => u.name)
}

/** The lane's Postgres user: `*_DB_USER` of the lane env, else of the `.env` devlanes reads, else the image default. */
export function dbUserOf(laneEnv: Record<string, string>, dotenv: string | null): string {
  const fromLane = Object.entries(laneEnv).find(([k]) => /_DB_USER$/.test(k))?.[1]
  const line = dotenv?.split(/\r?\n/).find((l) => /^[A-Z0-9_]*_DB_USER=/.test(l))
  const value = (fromLane ?? line?.slice(line.indexOf('=') + 1) ?? '').trim().replace(/^["']|["']$/g, '')
  return /^[A-Za-z0-9_]{1,63}$/.test(value) ? value : 'postgres'
}

/** The lane's own Redis DB, the trailing `/<n>` of its `*_REDIS_URL`. */
export function redisDbOf(laneEnv: Record<string, string>): number | null {
  const url = Object.entries(laneEnv).find(([k]) => /_REDIS_URL$/.test(k))?.[1] ?? ''
  const n = /\/(\d{1,2})$/.exec(url)?.[1]
  return n === undefined ? null : Number(n)
}
