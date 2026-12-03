// The Atividade screen's filter (P5-T55), as cx-env's `traceQuery`, `tracePipeline`, `traceGroupSel` and
// `traceHideSuperseded` module state: it survives opening a run and coming back. In lib so another screen's
// `[data-dk-trace]` link (the PRs detail's "No Rastro", P5-T78) can open Atividade on a TAG.

export type TraceView = {
  query: string
  pipeline: string
  group: string
  hideSuperseded: boolean
}

// A superseded run was retried or continued by a newer one: hidden by default, as cx-env does.
export const traceView: TraceView = { query: '', pipeline: '', group: 'all', hideSuperseded: true }
export const traceViewListeners = new Set<() => void>()

export function setTraceView(patch: Partial<TraceView>) {
  Object.assign(traceView, patch)
  for (const fn of traceViewListeners) fn()
}

/** Opens Atividade on every run of `tag`, superseded ones included, as cx-env's Rastro link does. */
export function showTagOnTrace(tag: string) {
  setTraceView({ query: tag, group: 'all', hideSuperseded: false })
  location.hash = '#trace'
}
