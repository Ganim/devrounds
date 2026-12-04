import type { ControlPlaneMessage } from './protocol.ts'

// Live output of running runs for the web's log tail (GET /runs/:id/logs/live, P5-T34). An executor sends a LogChunk
// per poll of a run's output; the gateway hands it here and it goes to whoever watches that run, nowhere else. Nothing
// is kept: a watcher sees what arrives while it watches, and the stored log segments stay the record (runs/log-store).
// No database read per chunk: the watch route resolved the run in its tenant when it opened, and moves `machineId`
// along when the run is placed (`place`).
// Feature log-watch (P5-T40): the executor holding a run sends its chunks only while this says someone watches it
// (LogWatch / LogUnwatch), so an unwatched run's lines never leave the machine. What each machine was told is kept
// here and told again after every HelloAck (`reopen`), since a new session starts with no run watched.

export type LogChunk = { run: string; stream: 'stdout' | 'stderr'; text: string }

export type Watcher = {
  tenantId: string
  // The machine the run is placed on. Null while it is not placed: then no machine may feed it, so another machine of
  // the tenant can never write lines into a run it does not hold. The route sets it with `place` once the run is offered.
  machineId: string | null
  send: (chunk: LogChunk) => void
}

type WatchMessage = Extract<ControlPlaneMessage, { type: 'LogWatch' | 'LogUnwatch' }>

export class LiveLogs {
  #watchers = new Map<string, Set<Watcher>>()
  // The machines told to send each run's chunks.
  #told = new Map<string, Set<string>>()
  // Sends to the machine's session when it speaks log-watch; a machine without one hears it again on `reopen`.
  readonly #tell: (machineId: string, message: WatchMessage) => void

  constructor(tell: (machineId: string, message: WatchMessage) => void = () => {}) {
    this.#tell = tell
  }

  /** Calls `watcher.send` with each chunk of run `runId` until the returned function is called. */
  watch(runId: string, watcher: Watcher): () => void {
    let set = this.#watchers.get(runId)
    if (!set) {
      set = new Set()
      this.#watchers.set(runId, set)
    }
    set.add(watcher)
    this.#sync(runId)
    return () => {
      set.delete(watcher)
      if (set.size === 0) this.#watchers.delete(runId)
      this.#sync(runId)
    }
  }

  /** The run of `watcher` is now held by `machineId` (null: not placed, or ended). */
  place(runId: string, watcher: Watcher, machineId: string | null): void {
    if (watcher.machineId === machineId) return
    watcher.machineId = machineId
    this.#sync(runId)
  }

  /** A new session of `machineId` negotiated log-watch: the runs watched on it, again. */
  reopen(machineId: string): void {
    for (const [runId, machines] of this.#told) {
      if (machines.has(machineId)) this.#tell(machineId, { type: 'LogWatch', run: runId })
    }
  }

  /**
   * A chunk an executor of machine `machineId` in tenant `tenantId` sent. It reaches only watchers of the same tenant
   * whose run is placed on that same machine.
   */
  publish(tenantId: string, machineId: string, chunk: LogChunk): void {
    for (const watcher of this.#watchers.get(chunk.run) ?? []) {
      if (watcher.tenantId !== tenantId || watcher.machineId !== machineId) continue
      watcher.send(chunk)
    }
  }

  /** Runs watched now; for tests. */
  get watched(): number {
    return this.#watchers.size
  }

  // Tells each machine the change in whether it should feed `runId`.
  #sync(runId: string): void {
    const wanted = new Set<string>()
    for (const watcher of this.#watchers.get(runId) ?? []) if (watcher.machineId) wanted.add(watcher.machineId)
    const told = this.#told.get(runId) ?? new Set<string>()
    for (const machineId of wanted) if (!told.has(machineId)) this.#tell(machineId, { type: 'LogWatch', run: runId })
    for (const machineId of told) if (!wanted.has(machineId)) this.#tell(machineId, { type: 'LogUnwatch', run: runId })
    if (wanted.size === 0) this.#told.delete(runId)
    else this.#told.set(runId, wanted)
  }
}
