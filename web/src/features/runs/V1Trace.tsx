import { type ReactNode, useEffect, useMemo, useState } from 'react'
import {
  usePullRequests,
  useRefreshTrace,
  useTraceRun,
  useTraceRuns,
  useTraceRunsRead,
  useTraceStats,
  useTraceTagRuns,
} from '../../data/resources.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { useDkTip } from '../../ui/v2/tip.ts'
import {
  type TracePr,
  type TraceRow,
  type TraceRun,
  type TraceView,
  traceListHtml,
  traceRunHtml,
} from './trace-html.ts'

// The Atividade screen (P5-T55): cx-env V1's Rastro list and run. The filter lives in the module, as cx-env's
// `traceQuery`, `tracePipeline`, `traceGroupSel` and `traceHideSuperseded` do, so it survives opening a run and coming
// back. The live stream refreshes the reads (topic `flow`), where cx-env re-reads every minute.

// A superseded run was retried or continued by a newer one: hidden by default, as cx-env does.
const view: TraceView = { query: '', pipeline: '', group: 'all', hideSuperseded: true }
const listeners = new Set<() => void>()
const setView = (patch: Partial<TraceView>) => {
  Object.assign(view, patch)
  for (const fn of listeners) fn()
}
/** The pipelines in the segment after Todas: cx-env's /work and /ship first, then any other flow seen, by name. */
const FIRST = ['work', 'ship']
const flowsOf = (rows: readonly TraceRow[]) =>
  [...new Set(rows.map((x) => x.pipeline))].sort((a, b) => {
    const ia = FIRST.indexOf(a)
    const ib = FIRST.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
  })
const PULLS = new URLSearchParams({ state: 'all', limit: '200' })
const TICK_MS = 30_000

function useView(): TraceView {
  const [, redraw] = useState(0)
  useEffect(() => {
    const fn = () => redraw((n) => n + 1)
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }, [])
  return { ...view }
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

function usePrs(): TracePr[] | null {
  const pulls = usePullRequests(PULLS).data
  return useMemo(
    () =>
      pulls === null
        ? null
        : pulls.pullRequests.map((p) => ({
            id: p.id,
            pr: p.number,
            tag: p.task ?? '',
            state: p.state,
            red: p.ci === 'failure',
            title: p.title ?? '',
          })),
    [pulls],
  )
}

/** cx-env's Rastro handlers (page.html `[data-trace-*]`, `[data-pr-chip]`, `[data-dk-trace]`), on the document. */
function useTraceHandlers() {
  const refresh = useRefreshTrace()
  useEffect(() => {
    const input = (e: Event) => {
      if (e.target instanceof HTMLInputElement && e.target.matches('[data-trace-q]')) setView({ query: e.target.value })
    }
    const click = (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return
      const chip = e.target.closest<HTMLElement>('[data-pr-chip]')
      if (chip) {
        e.preventDefault()
        location.hash = `#/pulls/${encodeURIComponent(chip.dataset.prChip ?? '')}`
        return
      }
      const trace = e.target.closest<HTMLElement>('[data-dk-trace]')
      if (trace) {
        e.preventDefault()
        setView({ query: trace.dataset.dkTrace ?? '', group: 'all', hideSuperseded: false })
        location.hash = '#trace'
        return
      }
      const pipeline = e.target.closest<HTMLElement>('[data-trace-pipeline]')
      if (pipeline) return setView({ pipeline: pipeline.dataset.tracePipeline ?? '' })
      const group = e.target.closest<HTMLElement>('[data-trace-group]')
      if (group) return setView({ group: group.dataset.traceGroup ?? 'all' })
      if (e.target.closest('[data-trace-superseded]')) return setView({ hideSuperseded: !view.hideSuperseded })
      if (e.target.closest('[data-trace-refresh]')) void refresh()
    }
    document.addEventListener('input', input)
    document.addEventListener('click', click)
    return () => {
      document.removeEventListener('input', input)
      document.removeEventListener('click', click)
    }
  }, [refresh])
}

/** The list (cx-env `traceScreen`). */
export function V1TraceList() {
  const v = useView()
  const now = useNow()
  const list = useTraceRuns()
  const prs = usePrs()
  useTraceHandlers()
  const rows = list.data?.runs ?? null
  const markup = traceListHtml(v, rows, list.error?.message ?? null, flowsOf(rows ?? []), prs, now)
  return useMemo(() => htmlOf(markup), [markup])
}

/**
 * One run (cx-env `traceRunScreen` + `dkPage`): the main column, and the context column as the side panel when wide
 * (`side`, null otherwise), after the main column on a phone.
 */
export function useTraceRunPage(id: string, wide: boolean): { body: ReactNode; side: ReactNode; title: string } {
  const now = useNow()
  const run = useTraceRun(id)
  const list = useTraceRunsRead()
  const stats = useTraceStats()
  const prs = usePrs()
  const t: TraceRun | null | undefined = run.data ?? (run.error?.code === 'DR201' ? null : undefined)
  const tries = useTraceTagRuns(t?.run.tag ?? '')
  useDkTip()
  useTraceHandlers()
  const row = list?.runs.find((x) => x.id === id)
  const page = traceRunHtml(
    id,
    t,
    run.error && run.error.code !== 'DR201' ? run.error.message : null,
    row,
    stats.data?.stats ?? null,
    t ? (tries.data?.runs ?? null) : null,
    prs,
    now,
  )
  const split = wide && page.side !== null
  const main =
    page.side === null ? page.main : `<div class="rs dk" data-key="rs-run">${page.main}${split ? '' : page.side}</div>`
  const side = split ? `<div class="rs dk-side" data-key="rs-run-side">${page.side}</div>` : ''
  const body = useMemo(() => htmlOf(main), [main])
  const panelBody = useMemo(() => (side ? htmlOf(side) : null), [side])
  return { body, side: panelBody, title: page.title }
}
