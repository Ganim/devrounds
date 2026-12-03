import { type ReactElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { publishReviewsOf, refreshPullRequests, useMessagingDirectory } from '../../data/resources.ts'
import { useV1Toast } from '../../ui/v1/kit.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import type { PrRow, PrSettings } from './prs-html.ts'
import {
  PRS_AC_MAX,
  type PrsSlackData,
  type PrsSlackState,
  prsAcHtml,
  prsAcList,
  prsAcQuery,
  prsBlocked,
  prsEditFor,
  prsPickApply,
  prsSlackHtml,
  prsSlackState,
  type SlackPerson,
} from './prs-slack.ts'

// The "Publicar no Slack" modal (P5-T112): cx-env page.html `prsSlackOpen` and its `dlg` listeners. The markup is
// prs-slack.ts's; every change to the state re-renders it (React keeps the editor's node, so focus and caret stay), and
// the "@" list is a popover placed at the caret, so the modal's overflow never clips it.

type Ac = {
  ta: HTMLTextAreaElement
  key: string
  start: number
  end: number
  q: string
  list: SlackPerson[]
  sel: number
}

/** Viewport point of the "@" in the textarea, by a mirror with the same metrics (a textarea has no caret rect). */
function caretPoint(ta: HTMLTextAreaElement, index: number) {
  const cs = getComputedStyle(ta)
  const m = document.createElement('div')
  for (const p of [
    'boxSizing',
    'width',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
    'borderTopWidth',
    'borderRightWidth',
    'borderBottomWidth',
    'borderLeftWidth',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'lineHeight',
    'letterSpacing',
    'tabSize',
    'whiteSpace',
    'overflowWrap',
    'wordBreak',
  ] as const)
    m.style[p] = cs[p]
  Object.assign(m.style, {
    position: 'fixed',
    visibility: 'hidden',
    top: '0',
    left: '-9999px',
    borderStyle: 'solid',
    height: 'auto',
  })
  m.textContent = ta.value.slice(0, index)
  const mark = document.createElement('span')
  mark.textContent = '@'
  m.appendChild(mark)
  document.body.appendChild(m)
  const r = ta.getBoundingClientRect()
  const pt = {
    x: r.left + mark.offsetLeft - ta.scrollLeft,
    y: r.top + mark.offsetTop - ta.scrollTop,
    h: Number.parseFloat(cs.lineHeight) || 18,
  }
  m.remove()
  return pt
}

/** Grows the editor with its text where `field-sizing: content` is missing (iOS Safari): its box never scrolls. */
function fit(ta: HTMLTextAreaElement) {
  if (CSS.supports?.('field-sizing', 'content')) return
  ta.style.height = 'auto'
  ta.style.height = `${ta.scrollHeight + 2}px`
}

/**
 * The modal for the PRs `numbers` (null = closed). `suggested` is a PR's first destination (the project's channel for
 * its TAG); `fallback` the member's review conversation id, taken as the first destination once the channels arrive.
 */
export function PrsSlackDialog({
  numbers,
  rows,
  settings,
  suggested,
  fallback,
  onClose,
  onPosted,
}: {
  numbers: number[] | null
  rows: Map<number, PrRow>
  settings: PrSettings | null
  suggested: (x: PrRow) => string | null
  fallback: string | null
  onClose: () => void
  onPosted: (prs: number[]) => void
}): ReactElement {
  const toast = useV1Toast()
  const ref = useRef<HTMLDialogElement>(null)
  const [state, setState] = useState<PrsSlackState | null>(null)
  const [, setTick] = useState(0)
  const redraw = useCallback(() => setTick((t) => t + 1), [])
  const ac = useRef<Ac | null>(null)
  const directory = useMessagingDirectory(numbers !== null)
  const data: PrsSlackData = {
    rows,
    people: directory.data?.people ?? null,
    peopleError: directory.data ? null : (directory.error?.message ?? null),
    channels: directory.data?.channels ?? null,
    channelsError: directory.data ? null : (directory.error?.message ?? null),
    settings,
  }
  const live = useRef({ state, data, toast, onClose, onPosted })
  live.current = { state, data, toast, onClose, onPosted }

  // Opening builds the state from the open PRs; closing drops it.
  const key = numbers?.join(',') ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: the state is built once per opening, from that moment's rows.
  useEffect(() => {
    if (numbers === null) return setState(null)
    const open = numbers.map((n) => rows.get(n)).filter((x): x is PrRow => x !== undefined && x.state === 'open')
    setState(open.length === 0 ? null : prsSlackState(open, suggested))
    if (open.length === 0) onClose()
  }, [key])

  // The member's own review channel fills a PR left without one, once the channel list says its name.
  const channels = directory.data?.channels
  useEffect(() => {
    if (!state || !channels || fallback === null) return
    const name = channels.find((c) => c.id === fallback)?.name
    if (!name) return
    let changed = false
    for (const n of state.prs) {
      const list = state.dests[n] as string[]
      if (list.length === 1 && list[0] === '' && state.done[`${n}|`] === undefined) {
        list[0] = name
        changed = true
      }
    }
    if (changed) redraw()
  }, [state, channels, fallback, redraw])

  // Drawn on every render: the state is mutated in place and each change ticks.
  const a = ac.current
  const acView = a ? { key: a.key, word: `@${a.q}`.split(/\s/)[0] as string, html: prsAcHtml(a.list, a.sel) } : null
  const markup = state === null ? null : prsSlackHtml(state, data, Date.now(), acView)
  const content = useMemo(() => (markup === null ? null : htmlOf(markup)), [markup])

  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (state !== null && !dlg.open) {
      dlg.classList.add('prs-wide')
      dlg.showModal()
    }
    if (state === null && dlg.open) dlg.close()
  }, [state])

  // After each render: the editors show their text (a restored one included), the "@" list is shown and placed, and an
  // open picker's search keeps the focus.
  useLayoutEffect(() => {
    const dlg = ref.current
    const s = live.current.state
    if (!dlg || s === null) return
    for (const ta of dlg.querySelectorAll<HTMLTextAreaElement>('[data-prs-edit]')) {
      const x = rows.get(Number(ta.dataset.pr))
      if (!x) continue
      const text = prsEditFor(s, live.current.data, x, ta.dataset.ref ?? '').text
      if (ta.value !== text) ta.value = text
      fit(ta)
    }
    const pop = dlg.querySelector<HTMLElement>('[data-prs-ac]')
    const a = ac.current
    if (pop) {
      if (a && !pop.matches(':popover-open')) pop.showPopover()
      if (!a && pop.matches(':popover-open')) pop.hidePopover()
      if (a) place(pop, a)
    }
    const q = dlg.querySelector<HTMLInputElement>('[data-prs-pick-q]')
    if (q && document.activeElement !== q) {
      q.focus({ preventScroll: true })
      q.setSelectionRange(q.value.length, q.value.length)
      q.closest('.prs-pick')?.scrollIntoView({ block: 'nearest' })
    }
  })

  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    const cur = () => live.current
    const acClose = () => {
      const a = ac.current
      ac.current = null
      if (a) {
        a.ta.removeAttribute('aria-activedescendant')
        a.ta.setAttribute('aria-expanded', 'false')
      }
      redraw()
    }
    const acOpen = (ta: HTMLTextAreaElement) => {
      const { state: s, data: d } = cur()
      const at = prsAcQuery(ta)
      if (!at || d.people === null || !s || s.busy || ta.readOnly) return acClose()
      const list = prsAcList(d.people, at.q)
      // Past the first word a miss means the person is just writing ("@Paulo e o resto"): close instead.
      if (list.length === 0 && /\s/.test(at.q)) return acClose()
      const prev = ac.current
      const keep = prev && prev.ta === ta && prev.start === at.start ? prev.list[prev.sel]?.id : null
      const shown = list.slice(0, PRS_AC_MAX)
      const sel = Math.max(
        0,
        shown.findIndex((p) => p.id === keep),
      )
      ac.current = { ta, key: ta.dataset.prsEdit ?? '', start: at.start, end: at.end, q: at.q, list: shown, sel }
      ta.setAttribute('aria-expanded', 'true')
      if (shown.length > 0) ta.setAttribute('aria-activedescendant', `prs-ac-${sel}`)
      redraw()
    }
    /** Keeps one destination's edit; the tokens it had stay (a token no longer in the text is inert). */
    const editSet = (ta: HTMLTextAreaElement, text: string, extra?: { name: string; id: string }) => {
      const { state: s, data: d } = cur()
      const x = d.rows.get(Number(ta.dataset.pr))
      if (!s || !x) return
      const tokens = [...prsEditFor(s, d, x, ta.dataset.ref ?? '').tokens, ...(extra ? [extra] : [])].filter(
        (t, i, all) => all.findIndex((o) => o.name === t.name && o.id === t.id) === i,
      )
      s.edits[ta.dataset.prsEdit ?? ''] = { text, tokens }
      redraw()
    }
    const acInsert = (i: number) => {
      const a = ac.current
      const p = a?.list[i]
      if (!a || !p) return
      const ta = a.ta
      const name = p.name || p.realName || p.handle
      const insert = `@${name} `
      const text = ta.value.slice(0, a.start) + insert + ta.value.slice(a.end).replace(/^ /, '')
      ta.value = text
      const caret = a.start + insert.length
      ta.setSelectionRange(caret, caret)
      acClose()
      editSet(ta, text, { name, id: p.id })
      ta.focus({ preventScroll: true })
    }
    const acMove = (step: number) => {
      const a = ac.current
      if (!a || a.list.length === 0) return
      a.sel = (a.sel + step + a.list.length) % a.list.length
      a.ta.setAttribute('aria-activedescendant', `prs-ac-${a.sel}`)
      redraw()
    }
    const onInput = (e: Event) => {
      const s = cur().state
      const t = e.target as HTMLElement
      if (s === null) return
      if (t.matches('[data-prs-edit]')) {
        const ta = t as HTMLTextAreaElement
        editSet(ta, ta.value)
        acOpen(ta)
        return
      }
      if (t.matches('[data-prs-pick-q]')) {
        s.q = (t as HTMLInputElement).value
        redraw()
      }
    }
    const onChange = (e: Event) => {
      const s = cur().state
      const t = e.target as HTMLInputElement
      if (s !== null && t.matches('[data-prs-again]')) {
        s.again = t.checked
        redraw()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const a = ac.current
      // The open "@" list owns the arrows, Enter, Tab and Escape (Escape closes the list, not the modal).
      if (a && e.target === a.ta && !e.isComposing) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          return acMove(e.key === 'ArrowDown' ? 1 : -1)
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && a.list.length > 0) {
          e.preventDefault()
          return acInsert(a.sel)
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          return acClose()
        }
      }
      const s = cur().state
      if (s === null || s.pick === null || !(e.target as HTMLElement).matches('[data-prs-pick-q]')) return
      // Enter picks the first match (instead of submitting the form); Escape closes the picker, not the modal.
      if (e.key === 'Enter') {
        e.preventDefault()
        const first = dlg.querySelector<HTMLElement>('[data-prs-pick-opt]')
        if (first) {
          prsPickApply(s, first.dataset.prsPickOpt ?? '')
          redraw()
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        s.pick = null
        s.q = ''
        redraw()
      }
    }
    // A moved caret opens or closes the "@" list for where it now is.
    const onKeyUp = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.matches('[data-prs-edit]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))
        acOpen(t as HTMLTextAreaElement)
    }
    // A tap on an option must not blur the editor (the phone keyboard would drop and the caret be lost).
    const onPointerDown = (e: PointerEvent) => {
      if ((e.target as Element).closest?.('[data-prs-ac-opt]')) e.preventDefault()
    }
    const onFocusOut = (e: FocusEvent) => {
      if (ac.current && e.target === ac.current.ta) acClose()
    }
    const onClick = (e: MouseEvent) => {
      const s = cur().state
      const t = e.target as Element
      if (e.target === dlg || t.closest('[data-dlg-cancel]')) return dlg.close()
      if (s === null || s.busy) return
      const at = (sel: string) => t.closest<HTMLElement>(sel)
      const acOpt = at('[data-prs-ac-opt]')
      if (acOpt) return acInsert(Number(acOpt.dataset.prsAcOpt))
      if (t.matches('[data-prs-edit]')) return acOpen(t as HTMLTextAreaElement)
      const restore = at('[data-prs-restore]')
      if (restore) {
        delete s.edits[restore.dataset.prsRestore ?? '']
        return redraw()
      }
      const opt = at('[data-prs-pick-opt]')
      if (opt) {
        prsPickApply(s, opt.dataset.prsPickOpt ?? '')
        return redraw()
      }
      const pick = at('[data-prs-pick]')
      if (pick) {
        const where = { pr: Number(pick.dataset.prsPick), i: Number(pick.dataset.i) }
        s.pick = s.pick !== null && s.pick.pr === where.pr && s.pick.i === where.i ? null : where
        s.q = ''
        return redraw()
      }
      const del = at('[data-prs-dest-del]')
      if (del) {
        const list = s.dests[Number(del.dataset.prsDestDel)] as string[]
        const [gone] = list.splice(Number(del.dataset.i), 1)
        delete s.errors[`${del.dataset.prsDestDel}|${gone}`]
        s.pick = null
        redraw()
      }
    }
    const onSubmit = async (e: SubmitEvent) => {
      const submitter = e.submitter instanceof HTMLButtonElement ? e.submitter : null
      const { state: s, data: d } = cur()
      if (submitter?.value !== 'go' || s === null) return
      e.preventDefault()
      if (prsBlocked(s, d)) return
      // One item per destination not yet published. An edited one carries the text and the mentions still in it (the
      // server checks and composes them); an untouched one is generated there.
      const items = s.prs.flatMap((pr) => {
        const x = d.rows.get(pr)
        if (!x) return []
        return (s.dests[pr] ?? [])
          .filter((r) => s.done[`${pr}|${r}`] === undefined)
          .map((to) => {
            const edit = s.edits[`${pr}|${to}`]
            const item = { pullRequest: x.id, to, pr }
            if (edit === undefined) return item
            const mentions = edit.tokens.filter((t) => edit.text.includes(`@${t.name}`)).slice(0, 50)
            return { ...item, text: edit.text, mentions }
          })
      })
      if (items.length === 0) return dlg.close()
      s.busy = true
      s.pick = null
      s.errors = {}
      ac.current = null
      redraw()
      try {
        const out = await publishReviewsOf({
          items: items.map(({ pr: _pr, ...item }) => item),
          again: s.again,
        })
        out.results.forEach((r, i) => {
          const k = `${items[i]?.pr}|${r.to}`
          if (r.outcome === 'posted') s.done[k] = r.url
          else s.errors[k] = r.message
        })
        const posted = out.results.filter((r) => r.outcome === 'posted').length
        // A PR leaves the selection once every one of its destinations went out.
        cur().onPosted(s.prs.filter((pr) => (s.dests[pr] ?? []).every((r) => s.done[`${pr}|${r}`] !== undefined)))
        void refreshPullRequests()
        if (posted === items.length) {
          dlg.close()
          return cur().toast(posted === 1 ? 'RFR publicado no Slack.' : `${posted} RFRs publicados no Slack.`, 'ok')
        }
        if (posted > 0) {
          const failed = items.length - posted
          cur().toast(
            `${posted} ${posted === 1 ? 'publicada' : 'publicadas'}; ${failed} ${failed === 1 ? 'falhou' : 'falharam'}.`,
          )
        }
      } catch (err) {
        for (const it of items) s.errors[`${it.pr}|${it.to}`] = (err as Error).message ?? String(err)
      }
      s.busy = false
      redraw()
    }
    const onClose = () => {
      dlg.classList.remove('prs-wide')
      ac.current = null
      cur().onClose()
    }
    const onScroll = () => {
      const pop = dlg.querySelector<HTMLElement>('[data-prs-ac]')
      if (pop && ac.current) place(pop, ac.current)
    }
    dlg.addEventListener('input', onInput)
    dlg.addEventListener('change', onChange)
    dlg.addEventListener('keydown', onKeyDown)
    dlg.addEventListener('keyup', onKeyUp)
    dlg.addEventListener('pointerdown', onPointerDown)
    dlg.addEventListener('focusout', onFocusOut)
    dlg.addEventListener('click', onClick)
    dlg.addEventListener('submit', onSubmit)
    dlg.addEventListener('close', onClose)
    dlg.addEventListener('scroll', onScroll, true)
    window.visualViewport?.addEventListener('resize', onScroll)
    return () => {
      dlg.removeEventListener('input', onInput)
      dlg.removeEventListener('change', onChange)
      dlg.removeEventListener('keydown', onKeyDown)
      dlg.removeEventListener('keyup', onKeyUp)
      dlg.removeEventListener('pointerdown', onPointerDown)
      dlg.removeEventListener('focusout', onFocusOut)
      dlg.removeEventListener('click', onClick)
      dlg.removeEventListener('submit', onSubmit)
      dlg.removeEventListener('close', onClose)
      dlg.removeEventListener('scroll', onScroll, true)
      window.visualViewport?.removeEventListener('resize', onScroll)
    }
  }, [redraw])

  return (
    <dialog className="dlg" ref={ref}>
      {content}
    </dialog>
  )
}

/** Under the caret when it fits, else above it (on a phone the keyboard takes the bottom); a phone's spans the sheet. */
function place(pop: HTMLElement, a: Ac) {
  const vv = window.visualViewport
  const vw = vv ? vv.width : innerWidth
  const vh = vv ? vv.height + vv.offsetTop : innerHeight
  const pt = caretPoint(a.ta, a.start)
  const phone = vw < 600
  const w = phone ? vw - 16 : Math.min(320, vw - 16)
  pop.style.width = `${w}px`
  pop.style.left = `${phone ? 8 : Math.max(8, Math.min(pt.x, vw - w - 8))}px`
  const h = pop.offsetHeight
  const below = pt.y + pt.h + 4
  pop.style.top = `${below + h <= vh - 8 || pt.y - h - 4 < 8 ? below : pt.y - h - 4}px`
}
