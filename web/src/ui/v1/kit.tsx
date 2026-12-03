import { createContext, type ReactElement, type ReactNode, useContext, useEffect, useState } from 'react'
import { svgOf } from '../v2/svg.tsx'
import { V1_ICONS, type V1IconName } from './icons.ts'

// The V1 kit's pieces a screen uses (P5-T53). The page frame that holds them is app/V1Page.tsx, since it reads the
// routes and the live connection; a screen in features/ draws with these only.

export const V1Icon = ({ name }: { name: V1IconName }): ReactElement => svgOf(V1_ICONS[name])

// The V1's few inline styles (page.html writes them in the markup), here so a screen in features/ keeps none of its own.

/** A panel head's title block: the small kicker over the title (`<div style="flex:1;min-width:0">`). */
export const V1PanelTitle = ({ kicker, title }: { kicker: string; title: string }) => (
  <div style={{ flex: 1, minWidth: 0 }}>
    <div className="k">{kicker}</div>
    <h2>{title}</h2>
  </div>
)
/** A dialog head's text block: its h3 and sub2 (`<div style="flex:1;min-width:0">`). */
export const V1DlgText = ({ children }: { children: ReactNode }) => (
  <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
)
/** A panel's lead line (`<div class="sub2" style="padding:6px 2px">`). */
export const V1PanelNote = ({ children }: { children: ReactNode }) => (
  <div className="sub2" style={{ padding: '6px 2px' }}>
    {children}
  </div>
)
/** A screen's empty line above its list (`<div class="empty" style="margin-bottom:12px">`). */
export const V1ListEmpty = ({ children }: { children: ReactNode }) => (
  <div className="empty" style={{ marginBottom: 12 }}>
    {children}
  </div>
)
/** A fold's inner padding (`<div style="padding:0 14px 12px">`). */
export const V1FoldBody = ({ children }: { children: ReactNode }) => (
  <div style={{ padding: '0 14px 12px' }}>{children}</div>
)
/** A row's stretching gap (`<span style="flex:1">`). */
export const V1Grow = () => <span style={{ flex: 1 }} />

/** A side panel as the V1 draws it: the head row, the body, and the composer foot when it has one. */
export type V1Panel = { head: ReactNode; body: ReactNode; foot?: ReactNode }

export const V1_WIDE = '(min-width: 900px)'

/** Whether the screen is wide enough for the right panel (cx-env's 900 px breakpoint), followed live. */
export function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(V1_WIDE).matches)
  useEffect(() => {
    const query = matchMedia(V1_WIDE)
    const onChange = () => setWide(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return wide
}

export type V1Toast = (message: string, cls?: '' | 'ok') => void
export const V1ToastContext = createContext<V1Toast>(() => {})
/** cx-env V1's `toast(message, cls)`: one line in `#toast` for 8 s; `ok` is green, none is the warning look. */
export const useV1Toast = () => useContext(V1ToastContext)
