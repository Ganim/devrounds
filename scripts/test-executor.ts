#!/usr/bin/env node
// pnpm test:executor: `cargo test --workspace` in executor/, with its output passed through unchanged and its exit
// code kept, plus a capture of the first stall (P2-T35). P2-T25 saw the suite stall once (several tests of one binary
// past libtest's 60 s warning, about 100 s, likely from outside the code) and never again in ~75 tries, so the next
// sighting has to be enough to diagnose it: on libtest's first "has been running for over 60 seconds", or when the
// whole suite runs past SUITE_DEADLINE_MS, the run's own log gets the long-running tests and a process snapshot of
// the test binary and the machine. The capture never changes the outcome; the job still passes, fails or times out
// as cargo does.
//
//   pnpm test:executor                 the suite
//   pnpm test:executor --force-stall   the suite plus the ignored `forced_stall` test (crates/test-fixtures), which
//                                      sleeps past the 60 s warning: a manual check of the capture
//
// A gate check takes no args, so a gate run gets the forced stall from the marker file executor/target/force-stall
// instead (target/ is ignored by git): the next run consumes it, so a forgotten marker costs one run, never every one.
import { execFile, spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { cpus, freemem, totalmem } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { isMain } from '../control-plane/src/is-main.ts'

const run = promisify(execFile)

// Normal runs take 1 to 3 min with the build; the job type times out at 30 min, so this fires well before the kill.
export const SUITE_DEADLINE_MS = 20 * 60_000
// libtest warns per test, a few ms apart when several stall together; waiting a moment lists them all in one capture.
const GATHER_MS = 5_000
// Two process samples this far apart give each process's CPU use during the stall, not its lifetime total.
const SAMPLE_MS = 2_000
// A machine-wide I/O stall may slow the capture itself; past this it reports what it has instead of hanging.
const PROBE_TIMEOUT_MS = 60_000
const TOP_PROCESSES = 25

const LONG_TEST = /^test (\S+) has been running for over \d+ seconds/
const RUNNING = /^\s*Running .*\((.+)\)\s*$/

export type Progress = { binary: string | null; longTests: string[] }

/** Folds one output line of cargo or libtest into what the capture reports; true when it is a long-test warning. */
export function track(progress: Progress, line: string): boolean {
  const running = RUNNING.exec(line)
  if (running) {
    progress.binary = running[1]
    return false
  }
  const long = LONG_TEST.exec(line)
  if (!long) return false
  if (!progress.longTests.includes(long[1])) progress.longTests.push(long[1])
  return true
}

export type CimProcess = {
  ProcessId: number
  ParentProcessId: number
  Name: string
  ExecutablePath: string | null
  CommandLine: string | null
  ThreadCount: number
  // 100 ns units, as WMI reports them.
  KernelModeTime: number
  UserModeTime: number
  WorkingSetSize: number
}

export type CimThread = {
  ProcessHandle: string
  Handle: string
  ThreadState: number
  ThreadWaitReason: number
  KernelModeTime: number
  UserModeTime: number
  ElapsedTime: number
}

export type Snapshot = {
  root: number
  before: CimProcess[]
  after: CimProcess[]
  threads: CimThread[]
  // The time between the two process samples, which the CPU figures cover: the probes' own start-up adds to it.
  sampleMs: number
  cpuBusyPercent: number
  freeBytes: number
  totalBytes: number
  errors: string[]
}

// The capture's own probes run under the script; they would show in the run's tree as noise.
const isProbe = (p: CimProcess, root: number) => p.ParentProcessId === root && p.Name.toLowerCase() === 'powershell.exe'

/** `root` and every process started under it but the capture's probes, by the later sample's parent links. */
export function descendants(processes: CimProcess[], root: number): CimProcess[] {
  const found = new Set([root])
  for (let grew = true; grew; ) {
    grew = false
    for (const p of processes) {
      if (!found.has(p.ProcessId) && found.has(p.ParentProcessId) && !isProbe(p, root)) {
        found.add(p.ProcessId)
        grew = true
      }
    }
  }
  return processes.filter((p) => found.has(p.ProcessId))
}

// The programs cargo built (test binaries, fixtures) live under a target directory; cargo, rustup and node do not.
export const isBuilt = (p: CimProcess) => /[\\/]target[\\/]/i.test(p.ExecutablePath ?? '')

const cpuMs = (p: CimProcess) => (p.KernelModeTime + p.UserModeTime) / 10_000
const mib = (bytes: number) => Math.round(bytes / 1_048_576)
const seconds = (ms: number) => (ms / 1000).toFixed(1)
// Win32_Thread.ThreadState; ThreadWaitReason is printed as its number (KWAIT_REASON, e.g. 4 DelayExecution,
// 6 UserRequest, 15 WrQueue).
const THREAD_STATES = ['initialized', 'ready', 'running', 'standby', 'terminated', 'waiting', 'transition', 'unknown']

/** The capture as log lines: why, the long-running tests, the run's process tree with threads, the busiest processes. */
export function report(reason: string, progress: Progress, snap: Snapshot, at: Date): string[] {
  const lines = [`=== test-executor stall capture: ${reason} at ${at.toISOString()} ===`]
  lines.push(`test binary: ${progress.binary ?? '(none started yet)'}`)
  lines.push(`long-running tests (libtest's 60 s warning):${progress.longTests.length === 0 ? ' none' : ''}`)
  for (const name of progress.longTests) lines.push(`  ${name}`)
  lines.push(
    `machine: cpu ${snap.cpuBusyPercent}% busy over ${seconds(snap.sampleMs)} s, memory ${mib(snap.freeBytes)} MiB free of ${mib(snap.totalBytes)} MiB`,
  )
  for (const error of snap.errors) lines.push(`probe failed: ${error}`)

  const earlier = new Map(snap.before.map((p) => [p.ProcessId, cpuMs(p)]))
  const windowMs = (p: CimProcess) => Math.max(0, cpuMs(p) - (earlier.get(p.ProcessId) ?? cpuMs(p)))
  const row = (p: CimProcess) =>
    `pid ${p.ProcessId} ppid ${p.ParentProcessId} ${p.Name} cpu ${seconds(cpuMs(p))} s (+${Math.round(windowMs(p))} ms) threads ${p.ThreadCount} ws ${mib(p.WorkingSetSize)} MiB`

  lines.push('process tree of this run:')
  const tree = descendants(snap.after, snap.root)
  for (const p of tree) {
    lines.push(`  ${row(p)}`)
    lines.push(`    ${p.CommandLine ?? p.ExecutablePath ?? '(no command line)'}`)
    const threads = snap.threads.filter((t) => Number(t.ProcessHandle) === p.ProcessId)
    if (threads.length === 0) continue
    lines.push(`    threads (${threads.length}):`)
    for (const t of threads) {
      const state = THREAD_STATES[t.ThreadState] ?? String(t.ThreadState)
      const wait = t.ThreadState === 5 ? ` wait-reason ${t.ThreadWaitReason}` : ''
      lines.push(
        `      tid ${t.Handle} ${state}${wait} cpu ${seconds(t.KernelModeTime + t.UserModeTime)} s age ${seconds(t.ElapsedTime)} s`,
      )
    }
  }

  // Command lines stay out of this list: other programs of the user may carry tokens in theirs.
  lines.push(`busiest processes on the machine over ${seconds(snap.sampleMs)} s:`)
  const busiest = snap.after
    .filter((p) => p.ProcessId !== 0)
    .sort((a, b) => windowMs(b) - windowMs(a))
    .slice(0, TOP_PROCESSES)
  for (const p of busiest) lines.push(`  ${row(p)}`)
  lines.push('=== end of stall capture ===')
  return lines
}

async function powershellJson<T>(script: string): Promise<T[]> {
  // `@()` and -InputObject keep a single result a JSON list.
  const command = `$ProgressPreference = 'SilentlyContinue'\nConvertTo-Json -Compress -Depth 3 -InputObject @(${script})`
  const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout.trim() === '' ? [] : (JSON.parse(stdout) as T[])
}

const PROCESS_FIELDS =
  'ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,ThreadCount,KernelModeTime,UserModeTime,WorkingSetSize'
const THREAD_FIELDS = 'ProcessHandle,Handle,ThreadState,ThreadWaitReason,KernelModeTime,UserModeTime,ElapsedTime'

const processes = () => powershellJson<CimProcess>(`Get-CimInstance Win32_Process | Select-Object ${PROCESS_FIELDS}`)

const threadsOf = (pids: number[]) =>
  pids.length === 0
    ? Promise.resolve([])
    : powershellJson<CimThread>(
        `Get-CimInstance Win32_Thread -Filter "${pids.map((pid) => `ProcessHandle='${pid}'`).join(' OR ')}" | Select-Object ${THREAD_FIELDS}`,
      )

const cpuTotals = () =>
  cpus().reduce(
    (sum, cpu) => {
      const t = cpu.times
      return { idle: sum.idle + t.idle, all: sum.all + t.idle + t.user + t.nice + t.sys + t.irq }
    },
    { idle: 0, all: 0 },
  )

async function snapshot(root: number): Promise<Snapshot> {
  const errors: string[] = []
  const attempt = async <T>(what: string, probe: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await probe()
    } catch (error) {
      errors.push(`${what}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
      return []
    }
  }
  const before = await attempt('process list', processes)
  const startCpu = cpuTotals()
  const startedAt = performance.now()
  await sleep(SAMPLE_MS)
  const after = await attempt('process list', processes)
  const endCpu = cpuTotals()
  const sampleMs = performance.now() - startedAt
  const built = descendants(after, root).filter(isBuilt)
  const threads = await attempt('threads', () => threadsOf(built.map((p) => p.ProcessId)))
  const all = endCpu.all - startCpu.all
  return {
    root,
    before,
    after,
    threads,
    sampleMs,
    cpuBusyPercent: all > 0 ? Math.round((100 * (all - (endCpu.idle - startCpu.idle))) / all) : 0,
    freeBytes: freemem(),
    totalBytes: totalmem(),
    errors,
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'force-stall': { type: 'boolean', default: false } } })
  const executor = join(import.meta.dirname, '..', 'executor')
  const marker = await rm(join(executor, 'target', 'force-stall')).then(
    () => true,
    () => false,
  )
  const forced = values['force-stall'] || marker
  if (marker) process.stderr.write('forced stall: executor/target/force-stall found and removed\n')
  const args = ['test', '--workspace', ...(forced ? ['--', '--include-ignored'] : [])]
  const cargo = spawn('cargo', args, {
    cwd: executor,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const progress: Progress = { binary: null, longTests: [] }
  let capture: Promise<void> | null = null
  const captureOnce = (reason: string, delayMs: number) => {
    capture ??= (async () => {
      await sleep(delayMs)
      const lines = report(reason, progress, await snapshot(process.pid), new Date())
      process.stderr.write(`${lines.join('\n')}\n`)
    })()
  }

  const follow = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) => {
    let pending = ''
    stream.on('data', (chunk: Buffer) => {
      out.write(chunk)
      const text = pending + chunk.toString('utf8')
      const lines = text.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (track(progress, line)) captureOnce('a test ran past 60 s', GATHER_MS)
      }
    })
  }
  follow(cargo.stdout, process.stdout)
  follow(cargo.stderr, process.stderr)

  const deadline = setTimeout(
    () => captureOnce(`the suite ran past ${SUITE_DEADLINE_MS / 60_000} min`, 0),
    SUITE_DEADLINE_MS,
  )
  const code = await new Promise<number>((resolve) => {
    cargo.on('error', (error) => {
      process.stderr.write(`cargo did not start: ${error.message}\n`)
      resolve(1)
    })
    cargo.on('close', (exit) => resolve(exit ?? 1))
  })
  clearTimeout(deadline)
  if (capture) {
    await capture
    // The capture sits mid-log; the tail is where a reader of a long log looks first.
    process.stderr.write(
      `stall captured (search the log for "stall capture"); long-running tests: ${progress.longTests.join(', ') || 'none'}\n`,
    )
  }
  process.exitCode = code
}

if (await isMain(import.meta.url)) await main()
