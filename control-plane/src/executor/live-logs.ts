// Live output of running runs for the web's log tail (GET /runs/:id/logs/live, P5-T34). An executor sends a LogChunk
// per poll of a run's output; the gateway hands it here and it goes to whoever watches that run, nowhere else. Nothing
// is kept: a watcher sees what arrives while it watches, and the stored log segments stay the record (runs/log-store).
// No database read per chunk: the watch route resolved the run in its tenant when it opened.

export type LogChunk = { run: string; stream: 'stdout' | 'stderr'; text: string }

type Watcher = {
  tenantId: string
  // The machine the run was placed on when the watch opened; null while it was queued, then any machine of the
  // tenant may feed it (the run is placed on one of them).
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
   * A chunk an executor of machine `machineId` in tenant `tenantId` sent. It reaches only watchers of the same tenant,
   * and of the same machine once the run had one, so a machine can never write into another tenant's run, or into a
   * run another machine holds.
   */
  publish(tenantId: string, machineId: string, chunk: LogChunk): void {
    for (const watcher of this.#watchers.get(chunk.run) ?? []) {
      if (watcher.tenantId !== tenantId) continue
      if (watcher.machineId !== null && watcher.machineId !== machineId) continue
      watcher.send(chunk)
    }
  }

  /** Runs watched now; for tests. */
  get watched(): number {
    return this.#watchers.size
  }
}
