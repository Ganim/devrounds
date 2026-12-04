import type { BinaryReading, DiskReading } from '../executor/protocol.ts'

// The System view's health checks of one machine, read from its latest report: what a person would look at first
// when runs stop being placed or a disk fills. Pure, so the thresholds are tested without a machine.

export type Verdict = 'ok' | 'warn' | 'bad' | 'unknown'
export type HealthCheck = { key: string; verdict: Verdict; detail: string }
export type Health = { verdict: Verdict; checks: HealthCheck[] }

// The executor reports every 10 s and the scheduler places only on a recent report (scheduler/scheduler.ts).
const REPORT_OK_S = 30
const REPORT_WARN_S = 120
// The executor scans every 30 min (executor/bins/devrounds-executor/src/serve.rs DISK_EVERY); two missed scans warn.
const SCAN_WARN_S = 2 * 60 * 60
const COMMIT_WARN = 0.85
const COMMIT_BAD = 0.95
const FREE_WARN = 0.1
const FREE_BAD = 0.05

export type HealthInput = {
  reportAt: Date | null
  figures: {
    totalBytes: number
    availableBytes: number
    commitBytes: number
    commitLimitBytes: number
    pressure: 'normal' | 'warn' | 'critical'
  } | null
  disk: DiskReading | null
  // Absent from an executor that predates feature installed-binary.
  binary?: BinaryReading | null
}

const RANK: Record<Verdict, number> = { unknown: 0, ok: 1, warn: 2, bad: 3 }

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`
const pct = (share: number) => `${Math.round(share * 100)} %`

function ago(seconds: number): string {
  if (seconds < 120) return `${Math.round(seconds)} s ago`
  if (seconds < 2 * 3600) return `${Math.round(seconds / 60)} min ago`
  return `${Math.round(seconds / 3600)} h ago`
}

export function machineHealth(input: HealthInput, now: Date): Health {
  const checks: HealthCheck[] = []
  const { reportAt, figures, disk } = input
  if (reportAt === null || figures === null) {
    checks.push({ key: 'report', verdict: 'bad', detail: 'no report yet: the executor has not connected' })
  } else {
    const age = Math.max(0, (now.getTime() - reportAt.getTime()) / 1000)
    const verdict: Verdict = age <= REPORT_OK_S ? 'ok' : age <= REPORT_WARN_S ? 'warn' : 'bad'
    checks.push({
      key: 'report',
      verdict,
      detail:
        verdict === 'bad'
          ? `last report ${ago(age)}: the executor is offline or stuck, and no run is placed here`
          : `last report ${ago(age)}`,
    })
    const inUse = figures.totalBytes - figures.availableBytes
    checks.push({
      key: 'memory',
      verdict: figures.pressure === 'critical' ? 'bad' : figures.pressure === 'warn' ? 'warn' : 'ok',
      detail: `pressure ${figures.pressure}, ${gib(inUse)} of ${gib(figures.totalBytes)} in use`,
    })
    if (figures.commitLimitBytes > 0) {
      const share = figures.commitBytes / figures.commitLimitBytes
      checks.push({
        key: 'commit',
        verdict: share >= COMMIT_BAD ? 'bad' : share >= COMMIT_WARN ? 'warn' : 'ok',
        detail: `${pct(share)} of the commit limit (${gib(figures.commitLimitBytes)})`,
      })
    }
  }
  if (disk === null) {
    if (figures !== null) {
      checks.push({
        key: 'disk-scan',
        verdict: 'unknown',
        detail: 'no disk scan: the executor predates it, or its first scan has not ended',
      })
    }
  } else {
    for (const v of disk.volumes) {
      const share = v.total_bytes > 0 ? v.free_bytes / v.total_bytes : 1
      checks.push({
        key: `volume:${v.root}`,
        verdict: share < FREE_BAD ? 'bad' : share < FREE_WARN ? 'warn' : 'ok',
        detail: `${gib(v.free_bytes)} free of ${gib(v.total_bytes)} (${pct(share)})`,
      })
    }
    const age = Math.max(0, (now.getTime() - Date.parse(disk.scanned_at)) / 1000)
    checks.push({
      key: 'disk-scan',
      verdict: age > SCAN_WARN_S || !disk.complete ? 'warn' : 'ok',
      detail: `scanned ${ago(age)} in ${(disk.duration_ms / 1000).toFixed(1)} s${
        disk.complete ? '' : '; cut by its budget, so sizes are lower bounds'
      }`,
    })
  }
  // An upgrade that could not replace the scheduled task's copy (F-0069): the next logon starts the old build.
  const binary = input.binary
  if (binary?.installed) {
    checks.push({
      key: 'executor-binary',
      verdict: binary.same ? 'ok' : 'warn',
      detail: binary.same
        ? 'the scheduled task starts the binary running now'
        : `the scheduled task's copy ${binary.installed} differs from the running ${binary.running}: the next logon starts the old build; run upgrade again`,
    })
  }
  const verdict = checks.reduce<Verdict>((worst, c) => (RANK[c.verdict] > RANK[worst] ? c.verdict : worst), 'unknown')
  return { verdict, checks }
}
