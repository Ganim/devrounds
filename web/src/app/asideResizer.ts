import { useEffect } from 'react'
import { getDevicePref, hasDevicePref, setDevicePref } from '../data/prefs.ts'

// cx-env page-v2.html: the right panel's width is the reader's choice. Drag its left edge (`#resizer`), double-click
// to restore; kept in this browser (device pref asideWidth). Every screen that draws an `aside.panel` draws the same
// `#resizer`, so one document listener serves them all; in a session modal (body.v2-expanded) the CSS hides it.

/** cx-env's ASIDE_DEFAULT, the `--aside` of v1.css and v2.css. */
const ASIDE_DEFAULT = 411
// Narrower than this the panel's header no longer fits (cx-env's floor).
const ASIDE_MIN = 320
// What the drag leaves to <main> (cx-env's `innerWidth - 520`).
const MAIN_MIN = 520

const setAside = (width: number) => document.documentElement.style.setProperty('--aside', `${Math.round(width)}px`)

/** The width a drag to `clientX` gives in a window `innerWidth` wide. */
function dragWidth(clientX: number, innerWidth: number): number {
  return Math.max(ASIDE_MIN, Math.min(innerWidth - MAIN_MIN, innerWidth - clientX))
}

export function useAsideResizer(): void {
  useEffect(() => {
    // Only a saved width goes inline; with none the stylesheet's `--aside` stays in charge.
    if (hasDevicePref('asideWidth')) setAside(getDevicePref('asideWidth'))
    const onDown = (e: PointerEvent) => {
      const resizer = (e.target as Element | null)?.closest?.<HTMLElement>('#resizer')
      if (!resizer) return
      e.preventDefault()
      resizer.setPointerCapture(e.pointerId)
      resizer.classList.add('on')
      document.body.classList.add('resizing')
      // A click with no move (half of a double-click) saves nothing.
      let width: number | undefined
      const drag = new AbortController()
      const stop = () => {
        drag.abort()
        resizer.classList.remove('on')
        document.body.classList.remove('resizing')
        if (width !== undefined) setDevicePref('asideWidth', Math.round(width))
      }
      const on = { signal: drag.signal }
      resizer.addEventListener(
        'pointermove',
        (ev) => {
          width = dragWidth(ev.clientX, window.innerWidth)
          setAside(width)
        },
        on,
      )
      resizer.addEventListener('pointerup', stop, on)
      resizer.addEventListener('pointercancel', stop, on)
    }
    const onDouble = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.('#resizer')) return
      setAside(ASIDE_DEFAULT)
      setDevicePref('asideWidth', null)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('dblclick', onDouble)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('dblclick', onDouble)
    }
  }, [])
}
