import { request } from 'node:http'
import type { EnvironmentProvider, Lane } from './provider.ts'

// devlanes runs one lane (ports, hostnames, env, containers) per git worktree. `devlanes with -- <command>` starts the
// cwd's lane, waits until it is ready, runs the command with the lane's env, stops what it started and exits with the
// command's code; DevRounds never starts or stops a lane itself. `devlanes status --json` lists the lanes of the cwd's
// project, `here` naming the cwd's (`here_error` when the cwd has none), and exits 1 while a lane has failed, still
// printing the list.

const MAX_UNITS = 100
const MAX_URLS = 10
const MAX_TEXT = 500

const text = (value: unknown): string | null => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : null)
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

function laneOf(item: Record<string, unknown>, reference: string): Lane {
  return {
    reference,
    branch: text(item.branch),
    path: text(item.path),
    state: text(item.state) ?? 'unknown',
    units: list(item.units)
      .slice(0, MAX_UNITS)
      .map((unit) => {
        const u = record(unit)
        const urls = list(u.urls)
          .map(text)
          .filter((url) => url !== null)
        return {
          name: text(u.name) ?? '',
          state: text(u.state) ?? 'unknown',
          urls: urls.slice(0, MAX_URLS),
          reason: text(u.reason),
          pid: count(u.pid),
          memoryBytes: count(u.memory_bytes),
          cpuPct: count(u.cpu_percent),
        }
      }),
  }
}

/** A unit's HTTP answer: `ok` below 500, `detail` the short reason the slot panel shows (`HTTP 503`, `timeout 2s`). */
export type HealthCheck = (port: number) => Promise<{ ok: boolean; detail: string }>

const HEALTH_PATH = '/-/health'
const HEALTH_TIMEOUT_MS = 2_000
// devlanes' states for a unit whose process runs and passed its ready check (it never rechecks one, so a server that
// later stops answering stays `ready`).
const SERVING = new Set(['ready', 'running'])

/** cx-env's health-probe.ts rule: any answer below 500 is alive (a Vite server answers any path, miniflare 404). */
export const httpHealth: HealthCheck = (port) =>
  new Promise((done) => {
    const req = request(
      { host: '127.0.0.1', port, path: HEALTH_PATH, method: 'GET', timeout: HEALTH_TIMEOUT_MS },
      (res) => {
        res.resume()
        const status = res.statusCode ?? 0
        done({ ok: status > 0 && status < 500, detail: `HTTP ${status}` })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (err: NodeJS.ErrnoException) =>
      done({
        ok: false,
        detail: err.message === 'timeout' ? `timeout ${HEALTH_TIMEOUT_MS / 1000}s` : (err.code ?? err.message),
      }),
    )
    req.end()
  })

/**
 * `devlanes status --json` with each serving unit's default port asked once over HTTP: a unit that answers nothing or
 * 5xx reads `unhealthy` with the answer as its `reason`, which the slot panel shows with Reiniciar (P5-T122, cx-env's
 * `health: 'unhealthy'`, "de pé, sem resposta"). devlanes checks readiness only while a unit starts, so without this a
 * stuck server keeps reading ready. The probe runs on the machine (`devrounds environment probe`), where the ports are.
 */
export async function withHealth(status: unknown, check: HealthCheck = httpHealth): Promise<unknown> {
  const out = structuredClone(status)
  const units = list(record(out).items)
    .flatMap((item) => list(record(item).units))
    .map(record)
    .filter((u) => SERVING.has(String(u.state)) && typeof record(u.ports).default === 'number')
  await Promise.all(
    units.map(async (u) => {
      const answer = await check(record(u.ports).default as number)
      if (answer.ok) return
      u.state = 'unhealthy'
      u.reason = answer.detail
    }),
  )
  return out
}

export const devlanes: EnvironmentProvider = {
  wrap: (command) => ({ program: 'devlanes', args: ['with', '--', command.program, ...command.args] }),
  // `devlanes status --json` plus the HTTP check above (cli `environment probe`).
  probe: { program: 'devrounds', args: ['environment', 'probe'] },
  lane(output) {
    const status = record(output)
    const here = text(status.here)
    if (here === null) {
      const code = text(record(status.here_error).code) ?? 'unknown'
      return { error: `no lane for this directory (${code})` }
    }
    const item = list(status.items)
      .map(record)
      .find((candidate) => candidate.reference === here)
    return item ? { lane: laneOf(item, here) } : { error: `lane ${here} is not in the status output` }
  },
}
