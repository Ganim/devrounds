import { useEffect, useSyncExternalStore } from 'react'
import { endpoints } from './contract.ts'
import { urlOf } from './http.ts'
import { useDevicePref } from './prefs.ts'
import { queryClient } from './query.tsx'
import { queriesOf } from './topics.ts'

// The live stream of the selected project (P5 design §3 call 5): GET /api/projects/:key/live sends what changed, ids
// only, and this file refetches the queries that show it (topics.ts), through the normal routes. Nothing is pushed
// into the cache.

// Whether the stream is open: while it is not, queries poll (resources.ts).
let connected = false
const connectionListeners = new Set<() => void>()
function setConnected(value: boolean) {
  if (connected === value) return
  connected = value
  for (const listener of connectionListeners) listener()
}
const subscribeConnection = (listener: () => void) => {
  connectionListeners.add(listener)
  return () => {
    connectionListeners.delete(listener)
  }
}
export const useLiveConnected = (): boolean => useSyncExternalStore(subscribeConnection, () => connected)

const logListeners = new Map<string, Set<() => void>>()

/** Calls `onSegment` each time new log lines of run `runId` are stored. */
export function onRunLog(runId: string, onSegment: () => void): () => void {
  let set = logListeners.get(runId)
  if (!set) {
    set = new Set()
    logListeners.set(runId, set)
  }
  set.add(onSegment)
  return () => {
    set.delete(onSegment)
    if (set.size === 0) logListeners.delete(runId)
  }
}

// A burst of events (a run claimed, started and logging) refetches each query once per window, not once per event.
const COALESCE_MS = 250
const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 30_000

type LiveMessage = { topic: string; key: string | null }

function connect(project: string): () => void {
  let source: EventSource | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let flush: ReturnType<typeof setTimeout> | undefined
  let retryMs = FIRST_RETRY_MS
  const topics = new Set<string>()

  const refresh = () => {
    flush = undefined
    const names = queriesOf(topics)
    topics.clear()
    if (names === 'all') void queryClient.invalidateQueries({ queryKey: [project] })
    else for (const name of names) void queryClient.invalidateQueries({ queryKey: [project, name] })
  }

  const open = () => {
    retry = undefined
    source = new EventSource(urlOf(endpoints.live))
    source.onopen = () => {
      retryMs = FIRST_RETRY_MS
      setConnected(true)
      // Every open, the first included: what changed before the stream was up (or while it was down) sent nothing here.
      topics.add('reset')
      flush ??= setTimeout(refresh, 0)
    }
    source.onmessage = (event) => {
      const message = JSON.parse(event.data) as LiveMessage
      if (message.topic === 'log' && message.key !== null) {
        for (const listener of logListeners.get(message.key) ?? []) listener()
      }
      topics.add(message.topic)
      flush ??= setTimeout(refresh, COALESCE_MS)
    }
    source.onerror = () => {
      setConnected(false)
      // CONNECTING: the browser reconnects by itself (the server's `retry`). CLOSED: it gave up (an error status such as
      // DR401, or the server is down), so reconnect here with backoff; the polls go on meanwhile.
      if (source?.readyState !== EventSource.CLOSED) return
      source.close()
      retry = setTimeout(open, retryMs)
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }
  }

  open()
  return () => {
    clearTimeout(retry)
    clearTimeout(flush)
    source?.close()
    setConnected(false)
  }
}

/** Keeps the selected project's live stream open while mounted (the signed-in shell, app/main.tsx). */
export function useLive(): void {
  const project = useDevicePref('project')
  useEffect(() => connect(project), [project])
}
