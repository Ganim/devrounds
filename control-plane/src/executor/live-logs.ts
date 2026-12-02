// Live output of running runs for the web's log tail (GET /runs/:id/logs/live, P5-T34). An executor sends a LogChunk
// per poll of a run's output; the gateway hands it here and it goes to whoever watches that run, nowhere else. Nothing
// is kept: a watcher sees what arrives while it watches, and the stored log segments stay the record (runs/log-store).
// No database read per chunk: the watch route resolved the run in its tenant when it opened, and moves `machineId`
// along when the run is placed.

export type LogChunk = { run: string; stream: 'stdout' | 'stderr'; text: string }

export type Watcher = {
  tenantId: string
  // The machine the run is placed on. Null while it is not placed: then no machine may feed it, so another machine of
  // the tenant can never write lines into a run it does not hold. The route sets it once the run is offered.
  machineId: string | null
  send: (chunk: LogChunk) => void
}

export class LiveLogs {
  #watchers = new Map<string, Set<Watcher>>()

  /** Calls `watcher.send` with each chunk of run `runId` until the returned function is called. */
  watch(runId: string, watcher: Watcher): () => void {
    let set = this.#watchers.get(runId)
    if (!set) {
      set = new Set()
      this.#watchers.set(runId, set)
    }
    set.add(watcher)
    return () => {
      set.delete(watcher)
      if (set.size === 0) this.#watchers.delete(runId)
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
}
