import { useEffect } from 'react'

// cx-env V2's one tooltip for every chart mark (page-v2.html @7d69dd2 `dkTipShow`): a `.dk-tip` on the body that
// follows the pointer over a `[data-dk-tip]`, or sits over a focused mark; text only (textContent). Mounted while a
// screen with charts is open.

let tip: HTMLDivElement | null = null

function show(text: string, x: number, y: number) {
  if (tip === null) {
    tip = document.createElement('div')
    tip.className = 'dk-tip'
    tip.setAttribute('role', 'tooltip')
    document.body.appendChild(tip)
  }
  tip.textContent = text
  tip.hidden = false
  const r = tip.getBoundingClientRect()
  tip.style.left = `${Math.min(window.innerWidth - r.width - 8, Math.max(8, x - r.width / 2))}px`
  tip.style.top = `${y - r.height - 14 < 8 ? y + 18 : y - r.height - 14}px`
}

const hide = () => {
  if (tip !== null) tip.hidden = true
}

const markOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('[data-dk-tip]') : null

export function useDkTip() {
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const el = markOf(e.target)
      if (el) show(el.dataset.dkTip ?? '', e.clientX, e.clientY)
      else hide()
    }
    const focus = (e: FocusEvent) => {
      const el = markOf(e.target)
      if (!el) return
      const r = el.getBoundingClientRect()
      show(el.dataset.dkTip ?? '', r.left + r.width / 2, r.top)
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerleave', hide)
    document.addEventListener('focusin', focus)
    document.addEventListener('focusout', hide)
    window.addEventListener('hashchange', hide)
    window.addEventListener('scroll', hide, true)
    return () => {
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerleave', hide)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('focusout', hide)
      window.removeEventListener('hashchange', hide)
      window.removeEventListener('scroll', hide, true)
      hide()
    }
  }, [])
}
