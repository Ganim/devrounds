import { type ReactElement, useEffect, useRef, useState } from 'react'
import {
  fluxoAct,
  refreshFluxo,
  useFluxoAgent,
  useFluxoAgents,
  useFluxoDigest,
  useFluxoFlowStats,
  useFluxoOverview,
  useFluxoProposal,
  useFluxoProposals,
  useFluxoQueue,
  useFluxoQueues,
  useFluxoRun,
  useFluxoRunStats,
  useFluxoRuns,
} from '../../data/resources.ts'
import { showTagOnTrace } from '../../lib/trace-view.ts'
import { useV1Toast, type V1Panel, V1PanelTitle } from '../../ui/v1/kit.tsx'
import { dkPage, dkSide } from '../../ui/v2/detail-kit.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import {
  fluxoAgentHtml,
  fluxoAgentsHtml,
  fluxoProposalHtml,
  fluxoProposalsHtml,
  fluxoQueueHtml,
  fluxoQueuesHtml,
} from './fluxo-areas-html.ts'
import {
  FLUXO_RUN_FILTERS,
  type FluxoAct,
  fluxoHomeHtml,
  fluxoRunHtml,
  fluxoRunsHtml,
  fluxoRunWaitHtml,
} from './fluxo-html.ts'

// The Fluxo home, Execuções and areas of the V1 page (P5-T80, P5-T81, P5-T110, P5-T84, P5-T85), drawn from fluxo-html.ts. Clicks go through the
// markup's `data-flow-*` / `data-dk-trace` attributes, listened on the document as cx-env's are, so the run's side
// panel (drawn by V1Page, outside this screen) answers too.

/** Module state, as cx-env's `flowRunsFilter`: the segment survives opening a run and coming back. */
let runsFilter = 'attention'
/** cx-env's `flowProposalFilter`, kept the same way. */
let proposalsFilter = 'open'

function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** One write per click: no confirmation (DevRounds keeps who and when), a toast with the result, every read again. */
function useFlowEvents(redraw: () => void) {
  const toast = useV1Toast()
  const live = useRef({ redraw, toast })
  live.current = { redraw, toast }
  const busy = useRef(false)
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element
      const at = (sel: string) => t.closest<HTMLElement>(sel)
      const act = at('[data-flow-confirm]')
      if (act) {
        if (busy.current) return
        const o = JSON.parse(act.dataset.flowConfirm ?? '{}') as FluxoAct
        busy.current = true
        fluxoAct(o.path, o.params, o.body ?? {})
          .then(
            () => live.current.toast(o.ok, 'ok'),
            (err: Error) => live.current.toast(`${o.label}: ${err.message}`),
          )
          .finally(() => {
            busy.current = false
          })
        return
      }
      const seg = at('[data-flow-runs]')
      if (seg) {
        runsFilter = seg.dataset.flowRuns ?? 'attention'
        return live.current.redraw()
      }
      const props = at('[data-flow-props]')
      if (props) {
        proposalsFilter = props.dataset.flowProps ?? 'open'
        return live.current.redraw()
      }
      if (at('[data-flow-refresh]')) return void refreshFluxo()
      const trace = at('[data-dk-trace]')
      if (trace) {
        e.preventDefault()
        showTagOnTrace(trace.dataset.dkTrace ?? '')
      }
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
}

function Home(): ReactElement {
  const overview = useFluxoOverview()
  const digest = useFluxoDigest()
  const now = useNow()
  useFlowEvents(() => undefined)
  return <div>{htmlOf(fluxoHomeHtml(overview.data, digest.data, overview.error?.message ?? null, now))}</div>
}

function Runs(): ReactElement {
  const [, setTick] = useState(0)
  useFlowEvents(() => setTick((t) => t + 1))
  const statuses = (FLUXO_RUN_FILTERS.find(([id]) => id === runsFilter) ?? FLUXO_RUN_FILTERS[0])[2]
  const runs = useFluxoRuns(statuses)
  const now = useNow()
  return <div>{htmlOf(fluxoRunsHtml(runsFilter, runs.data?.runs ?? null, runs.error?.message ?? null, now))}</div>
}

function useRunHtml(id: string) {
  const one = useFluxoRun(id)
  const stats = useFluxoRunStats(id)
  const usual = useFluxoFlowStats(one.data?.run.flow ?? '')
  const now = useNow()
  return {
    one,
    html: one.data ? fluxoRunHtml(one.data, stats.data ?? undefined, usual.data, now) : null,
  }
}

function Run({ id, wide }: { id: string; wide: boolean }): ReactElement {
  useFlowEvents(() => undefined)
  const { one, html } = useRunHtml(id)
  if (!html) return <div>{htmlOf(fluxoRunWaitHtml(one.error?.code === 'DR201', one.error?.message ?? null))}</div>
  return <div>{htmlOf(dkPage('fr-one', html.main, html.side, wide))}</div>
}

function Queues(): ReactElement {
  useFlowEvents(() => undefined)
  const q = useFluxoQueues()
  return <div>{htmlOf(fluxoQueuesHtml(q.data ?? null, q.error?.message ?? null))}</div>
}

function Queue({ name }: { name: string }): ReactElement {
  useFlowEvents(() => undefined)
  const q = useFluxoQueue(name)
  const now = useNow()
  return (
    <div>{htmlOf(fluxoQueueHtml(name, q.data ?? null, q.error?.code === 'DR201', q.error?.message ?? null, now))}</div>
  )
}

function Agents(): ReactElement {
  useFlowEvents(() => undefined)
  const a = useFluxoAgents()
  return <div>{htmlOf(fluxoAgentsHtml(a.data ?? null, a.error?.message ?? null))}</div>
}

function Agent({ name }: { name: string }): ReactElement {
  useFlowEvents(() => undefined)
  const a = useFluxoAgent(name)
  const now = useNow()
  return (
    <div>{htmlOf(fluxoAgentHtml(name, a.data ?? null, a.error?.code === 'DR201', a.error?.message ?? null, now))}</div>
  )
}

function Proposals(): ReactElement {
  const [, setTick] = useState(0)
  useFlowEvents(() => setTick((t) => t + 1))
  const p = useFluxoProposals(proposalsFilter)
  const now = useNow()
  return <div>{htmlOf(fluxoProposalsHtml(proposalsFilter, p.data ?? null, p.error?.message ?? null, now))}</div>
}

function Proposal({ id }: { id: string }): ReactElement {
  useFlowEvents(() => undefined)
  const p = useFluxoProposal(id)
  const now = useNow()
  return (
    <div>{htmlOf(fluxoProposalHtml(id, p.data ?? null, p.error?.code === 'DR201', p.error?.message ?? null, now))}</div>
  )
}

export const FLOW_VIEWS = ['home', 'runs', 'queues', 'agents', 'proposals'] as const
export type FlowView = (typeof FLOW_VIEWS)[number]

export function V1Flow({
  view,
  run,
  item,
  wide,
}: {
  view: FlowView
  run: string | null
  item: string | null
  wide: boolean
}) {
  if (run) return <Run id={run} wide={wide} />
  if (view === 'queues') return item ? <Queue name={item} /> : <Queues />
  if (view === 'agents') return item ? <Agent name={item} /> : <Agents />
  if (view === 'proposals') return item ? <Proposal id={item} /> : <Proposals />
  return view === 'runs' ? <Runs /> : <Home />
}

/** The right panel of an open run (cx-env `detailAside`): its properties, related screens and the flow's 14 days. */
export function useFlowRunPanel(id: string | null): V1Panel | null {
  const { html } = useRunHtml(id ?? '')
  if (!id || !html) return null
  return { head: <V1PanelTitle kicker="Detalhes" title={html.title} />, body: htmlOf(dkSide('fr-one', html.side)) }
}
