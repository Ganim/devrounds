import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useDeliveryReport, useRefreshDelivery, useSaveGoals } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import { useDkTip } from '../../ui/v2/tip.ts'
import {
  type GoalView,
  MX_INPUT,
  metricsScreen,
  mxGoalsForm,
  mxTitle,
  type Period,
  rangeOf,
  type Tab,
} from './metrics-html.ts'

// cx-env V2's Métricas (#metricas[/fluxo|qualidade|volume|custo], P5-T64): the delivery report of a period, its goals
// and the goals dialog. The markup comes from metrics-html.ts; this file holds the state and the clicks, read the way
// cx-env reads them (delegated `data-mx-*` attributes), so the DOM stays the panel's.

// The period and the open custom range, shared by the title row and the screen; per page, as on the panel.
type View = { period: Period; customOpen: boolean; goalsOpen: boolean }
let view: View = { period: { days: 30 }, customOpen: false, goalsOpen: false }
const listeners = new Set<() => void>()
const setView = (patch: Partial<View>) => {
  view = { ...view, ...patch }
  for (const l of listeners) l()
}
const useView = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => view,
  )

/** The title row: "Métricas", the period, 7d/14d/30d/90d, Personalizado (a day range) and Ler de novo. */
export function V2MetricsTitle() {
  const v = useView()
  const refresh = useRefreshDelivery()
  const toast = useToast()
  // The title row has no element of its own (cx-env's markup starts at <h1>), so its clicks are read off the document.
  useEffect(() => {
    const click = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null
      const days = el?.closest<HTMLElement>('[data-mx-days]')
      if (days) return setView({ period: { days: Number(days.dataset.mxDays) }, customOpen: false })
      if (el?.closest('[data-mx-custom]')) return setView({ customOpen: !view.customOpen })
      if (el?.closest('[data-mx-refresh]')) void refresh()
    }
    const submit = (e: SubmitEvent) => {
      const form = e.target instanceof HTMLFormElement && e.target.matches('[data-mx-range]') ? e.target : null
      if (!form) return
      e.preventDefault()
      const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value ?? ''
      const range = rangeOf(field('from'), field('to'))
      if ('error' in range) return toast({ text: range.error, tone: 'danger' })
      setView({ period: range, customOpen: false })
    }
    document.addEventListener('click', click)
    document.addEventListener('submit', submit)
    return () => {
      document.removeEventListener('click', click)
      document.removeEventListener('submit', submit)
    }
  }, [refresh, toast])
  const markup = mxTitle(v.period, v.customOpen)
  return useMemo(() => htmlOf(markup), [markup])
}

/** The screen: tabs, the comparison line and the tab's sections, then the goals dialog when open. */
export function V2Metrics({ tab }: { tab: Tab }) {
  const v = useView()
  const report = useDeliveryReport(v.period)
  useDkTip()
  useEffect(() => {
    const click = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-mx-goals-edit]')) setView({ goalsOpen: true })
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [])
  const markup = report.data
    ? metricsScreen(tab, report.data, null)
    : report.error
      ? null
      : metricsScreen(tab, undefined, null)
  const body = useMemo(() => (markup === null ? null : htmlOf(markup)), [markup])
  const refresh = useRefreshDelivery()
  if (body === null)
    return (
      <EmptyState
        kind="error"
        title="Não deu para ler as métricas"
        text={report.error?.message}
        action={{ label: 'Tentar de novo', onClick: () => void refresh() }}
      />
    )
  return (
    <>
      {body}
      {v.goalsOpen && report.data ? (
        <GoalsDialog goals={report.data.goals} onClose={() => setView({ goalsOpen: false })} />
      ) : null}
    </>
  )
}

/** "Metas de entrega" (cx-env `mxGoalsDialog`): one field per goal in its unit, Restaurar padrões, Cancelar, Salvar. */
function GoalsDialog({ goals, onClose }: { goals: GoalView[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const toast = useToast()
  const { save, pending } = useSaveGoals()
  // The form is drawn once when the dialog opens: a refetch under it must not reset what is being typed.
  const form = useMemo(() => htmlOf(mxGoalsForm(goals)), [goals])
  useEffect(() => {
    const dlg = ref.current
    if (!dlg || dlg.open) return
    dlg.showModal()
    const first = dlg.querySelector<HTMLInputElement>('input')
    first?.focus()
    first?.select()
  }, [])
  const send = async (patch: Record<string, number | null>) => {
    try {
      await save(patch)
      toast({ text: 'Metas salvas.', tone: 'ok' })
      onClose()
    } catch (err) {
      toast({ text: err instanceof Error ? err.message : String(err), tone: 'danger' })
    }
  }
  return (
    <dialog
      ref={ref}
      className="dlg sl-wide"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) return onClose()
        const el = e.target instanceof Element ? e.target : null
        if (el?.closest('[data-dlg-cancel]')) return onClose()
        if (el?.closest('[data-mx-goals-reset]') && !pending)
          void send(Object.fromEntries(goals.map((g) => [g.key, null])))
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
      onSubmit={(e) => {
        e.preventDefault()
        const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
        if (submitter?.value !== 'go' || pending) return
        const fields = e.target as HTMLFormElement
        const patch: Record<string, number | null> = {}
        for (const g of goals) {
          const input = fields.elements.namedItem(g.key) as HTMLInputElement | null
          const raw = Number(String(input?.value ?? '').replace(',', '.'))
          if (!Number.isFinite(raw)) return toast({ text: `Valor inválido em ${g.label}.`, tone: 'danger' })
          const value = raw * MX_INPUT[g.unit][1]
          // A field left on the default keeps following the default; a changed one is saved as the owner's target.
          patch[g.key] = Math.abs(value - g.default) < 1e-9 ? null : value
        }
        void send(patch)
      }}
    >
      {form}
    </dialog>
  )
}
