import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DiskReading } from '../executor/protocol.ts'
import { type HealthInput, machineHealth } from './system-health.ts'

const GIB = 1024 ** 3
const ROOT = 'C:/'
const VOLUME = `volume:${ROOT}`
const now = new Date('2026-12-02T12:00:00Z')
const figures: NonNullable<HealthInput['figures']> = {
  totalBytes: 32 * GIB,
  availableBytes: 16 * GIB,
  commitBytes: 20 * GIB,
  commitLimitBytes: 64 * GIB,
  pressure: 'normal',
}
const disk: DiskReading = {
  scanned_at: '2026-12-02T11:50:00Z',
  duration_ms: 4200,
  complete: true,
  volumes: [{ root: ROOT, total_bytes: 1000 * GIB, free_bytes: 300 * GIB }],
  paths: [],
  worktrees: [],
}
const verdicts = (input: HealthInput) =>
  Object.fromEntries(machineHealth(input, now).checks.map((c) => [c.key, c.verdict]))

test('a fresh report with room is healthy, and the worst check sets the verdict', () => {
  const healthy = machineHealth({ reportAt: new Date('2026-12-02T11:59:50Z'), figures, disk }, now)
  assert.equal(healthy.verdict, 'ok')
  assert.deepEqual(
    healthy.checks.map((c) => c.key),
    ['report', 'memory', 'commit', VOLUME, 'disk-scan'],
  )

  const full = { ...disk, volumes: [{ root: ROOT, total_bytes: 1000 * GIB, free_bytes: 40 * GIB }] }
  const sick = machineHealth(
    { reportAt: new Date('2026-12-02T11:58:00Z'), figures: { ...figures, commitBytes: 62 * GIB }, disk: full },
    now,
  )
  assert.equal(sick.verdict, 'bad')
  assert.deepEqual(verdicts({ reportAt: new Date('2026-12-02T11:58:00Z'), figures, disk: full }), {
    report: 'warn',
    memory: 'ok',
    commit: 'ok',
    [VOLUME]: 'bad',
    'disk-scan': 'ok',
  })
})

test('a stale report, pressure and an old or cut scan are flagged', () => {
  assert.deepEqual(
    verdicts({
      reportAt: new Date('2026-12-02T11:50:00Z'),
      figures: { ...figures, pressure: 'critical' },
      disk: { ...disk, scanned_at: '2026-12-02T08:00:00Z' },
    }),
    { report: 'bad', memory: 'bad', commit: 'ok', [VOLUME]: 'ok', 'disk-scan': 'warn' },
  )
  assert.equal(verdicts({ reportAt: now, figures, disk: { ...disk, complete: false } })['disk-scan'], 'warn')
  // An executor without the scan is unknown, which never raises the verdict.
  const older = machineHealth({ reportAt: now, figures, disk: null }, now)
  assert.equal(older.verdict, 'ok')
  assert.equal(older.checks.at(-1)?.verdict, 'unknown')
  // No report at all: only that check, and it fails.
  assert.deepEqual(
    machineHealth({ reportAt: null, figures: null, disk: null }, now).checks.map((c) => c.key),
    ['report'],
  )
})

test('an installed copy that is not the running binary warns; none installed adds no check (F-0069)', () => {
  const reportAt = new Date('2026-12-02T11:59:50Z')
  const binary = { running: 'bin/devrounds-executor-2.exe', installed: 'bin/devrounds-executor.exe', same: false }
  assert.equal(verdicts({ reportAt, figures, disk, binary })['executor-binary'], 'warn')
  assert.equal(verdicts({ reportAt, figures, disk, binary: { ...binary, same: true } })['executor-binary'], 'ok')
  assert.equal(
    verdicts({ reportAt, figures, disk, binary: { ...binary, installed: null } })['executor-binary'],
    undefined,
  )
})
