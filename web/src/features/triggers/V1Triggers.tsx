import { type ReactElement, type RefObject, useEffect, useRef, useState } from 'react'
import type { TriggerJson } from '../../data/contract.ts'
import { useTrigger, useTriggerFire, useTriggers, useTriggerToggle } from '../../data/resources.ts'
import { useV1Toast, type V1Panel, V1PanelTitle } from '../../ui/v1/kit.tsx'
import { dkPage, dkSide } from '../../ui/v2/detail-kit.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { triggerDetailHtml, triggersListHtml } from './triggers-html.ts'

// The Gatilhos screen of the V1 page (P5-T56), drawn from triggers-html.ts; clicks go through the markup's
// `data-trigger-*` / `data-dk-days` attributes on the screen's root, as cx-env's document listeners.

/** Module state, as cx-env's: the chip and the period survive opening a trigger and coming back. */
let groupSel = 'all'
let days = 14

function useTriggerEvents(
  root: RefObject<HTMLDivElement | null>,
  redraw: () => void,
  onToggle: () => void,
  onFire: () => void = () => undefined,
) {
  const live = useRef({ redraw, onToggle, onFire })
  live.current = { redraw, onToggle, onFire }
  const refresh = useTriggers().refresh
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    const el = root.current
    if (!el) return
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element
      const group = t.closest<HTMLElement>('[data-trigger-group]')
      if (group) {
        groupSel = group.dataset.triggerGroup ?? 'all'
        return live.current.redraw()
      }
      const d = t.closest<HTMLElement>('[data-dk-days]')
      if (d) {
        days = Number(d.dataset.dkDays)
        return live.current.redraw()
      }
      if (t.closest('[data-trigger-toggle]')) return live.current.onToggle()
      if (t.closest('[data-trigger-fire]')) return live.current.onFire()
      if (t.closest('[data-triggers-refresh]')) refreshRef.current()
    }
    el.addEventListener('click', onClick)
    return () => el.removeEventListener('click', onClick)
  }, [root])
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

function List(): ReactElement {
  const triggers = useTriggers()
  const [, setTick] = useState(0)
  const now = useNow()
  const root = useRef<HTMLDivElement>(null)
  useTriggerEvents(
    root,
    () => setTick((t) => t + 1),
    () => undefined,
  )
  const markup = triggersListHtml(triggers.data?.triggers ?? null, triggers.error?.message ?? null, groupSel, now)
  return <div ref={root}>{htmlOf(markup)}</div>
}

function Detail({ name, wide }: { name: string; wide: boolean }): ReactElement {
  const one = useTrigger(name, days)
  const toggle = useTriggerToggle()
  const fire = useTriggerFire()
  const toast = useV1Toast()
  const [, setTick] = useState(0)
  const now = useNow()
  const root = useRef<HTMLDivElement>(null)
  const trigger: TriggerJson | null = one.data?.trigger ?? null
  useTriggerEvents(
    root,
    () => setTick((t) => t + 1),
    () => {
      if (!trigger) return
      toggle.toggle(trigger).then(
        () => {
          toast(trigger.enabled ? 'Gatilho pausado.' : 'Gatilho retomado.', 'ok')
          one.refresh()
        },
        (err: Error) => toast(`${trigger.enabled ? 'Pausar' : 'Retomar'}: ${err.message}`),
      )
    },
    () => {
      if (!trigger || fire.pending) return
      fire.fire(trigger.key).then(
        (r) => {
          toast(`Gatilho disparado para ${r.subject}.`, 'ok')
          one.refresh()
        },
        (err: Error) => toast(`Disparar agora: ${err.message}`),
      )
    },
  )
  const d = triggerDetailHtml(
    name,
    one.data,
    { missing: one.error?.code === 'DR201', error: one.error?.message ?? null, days },
    now,
  )
  const markup = d.side === '' ? d.main : dkPage('tg-one', d.main, d.side, wide)
  return <div ref={root}>{htmlOf(markup)}</div>
}

export function V1Triggers({ name, wide }: { name: string | null; wide: boolean }): ReactElement {
  return name === null ? <List /> : <Detail name={name} wide={wide} />
}

/** The right panel of an open trigger (cx-env `detailAside`): its properties and what its runs did. */
export function useTriggerPanel(name: string): V1Panel | null {
  const one = useTrigger(name, days)
  if (!one.data) return null
  const d = triggerDetailHtml(name, one.data, { missing: false, error: null, days }, Date.now())
  return { head: <V1PanelTitle kicker="Detalhes" title={d.title} />, body: htmlOf(dkSide('tg-one', d.side)) }
}
