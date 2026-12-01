import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type CimProcess, type Progress, report, type Snapshot, track } from './test-executor.ts'

const p = (ProcessId: number, ParentProcessId: number, Name: string, path: string, cpuMs: number): CimProcess => ({
  ProcessId,
  ParentProcessId,
  Name,
  ExecutablePath: path,
  CommandLine: `"${path}" --flag`,
  ThreadCount: 3,
  KernelModeTime: 0,
  UserModeTime: cpuMs * 10_000,
  WorkingSetSize: 2 * 1_048_576,
})

test('the capture names the stalled tests, the binary with its threads and the busiest processes', () => {
  const progress: Progress = { binary: null, longTests: [] }
  // cargo's and libtest's own words; the capture fires on nothing else.
  assert.equal(track(progress, '     Running unittests src\\lib.rs (target\\debug\\deps\\conn-1a2b.exe)'), false)
  assert.equal(track(progress, 'test pair::a_pair_works ... ok'), false)
  assert.equal(track(progress, 'test pair::hello_times_out has been running for over 60 seconds'), true)
  assert.equal(track(progress, 'test pair::hello_times_out has been running for over 60 seconds'), true)

  const binary = 'C:\\r\\executor\\target\\debug\\deps\\conn-1a2b.exe'
  const before = [p(10, 1, 'node.exe', 'C:\\node.exe', 5), p(11, 10, 'cargo.exe', 'C:\\cargo.exe', 1)]
  before.push(p(12, 11, 'conn-1a2b.exe', binary, 100), p(50, 1, 'hog.exe', 'C:\\hog.exe', 1000))
  const after = [
    before[0],
    before[1],
    p(12, 11, 'conn-1a2b.exe', binary, 150),
    p(50, 1, 'hog.exe', 'C:\\hog.exe', 2900),
    // The capture's own probe.
    p(13, 10, 'powershell.exe', 'C:\\ps.exe', 0),
  ]
  const snap: Snapshot = {
    root: 10,
    before,
    after,
    threads: [
      {
        ProcessHandle: '12',
        Handle: '777',
        ThreadState: 5,
        ThreadWaitReason: 6,
        KernelModeTime: 0,
        UserModeTime: 0,
        ElapsedTime: 0,
      },
    ],
    sampleMs: 2000,
    cpuBusyPercent: 40,
    freeBytes: 0,
    totalBytes: 0,
    errors: [],
  }
  const text = report('a test ran past 60 s', progress, snap, new Date(0)).join('\n')

  assert.match(text, /test binary: target\\debug\\deps\\conn-1a2b\.exe/)
  assert.match(text, /long-running tests[^\n]*\n {2}pair::hello_times_out\n/)
  assert.match(
    text,
    /pid 12 ppid 11 conn-1a2b\.exe [^\n]*\n {4}"C:\\r\\executor[^\n]*--flag\n {4}threads \(1\):\n {6}tid 777 waiting wait-reason 6/,
  )
  // The hog is outside the run's tree: listed by CPU in the window, its command line left out.
  assert.match(text, /busiest processes[^\n]*\n {2}pid 50 ppid 1 hog\.exe [^\n]*\(\+1900 ms\)/)
  assert.doesNotMatch(text, /hog\.exe" --flag/)
  assert.doesNotMatch(text, /ps\.exe" --flag/)
})
