import {
  type FormEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { DevToolsMessage, DrawerViewport, ElementRow, NetRow, StreamMode } from '../../../data/contract.ts'
import { type DrawerConnection, type DrawerPicture, type DrawerStats, openDrawer } from '../../../data/drawer.ts'
import { useBrowserView, useMemberPref } from '../../../data/resources.ts'
import { useToast } from '../../../ui/index.ts'
import { V2Icon } from '../../../ui/v2/svg.tsx'
import {
  B_DEV_MAX_ROWS,
  B_KEYS,
  B_LIMITS,
  B_MODES,
  B_VIEWPORTS,
  bookmarkKey,
  clampSize,
  closedText,
  consoleLine,
  elementText,
  faviconOf,
  hostOf,
  isWeb,
  netCells,
  netDetail,
  parseView,
  type ViewPreset,
  viewKey,
  viewportRequest,
} from './drawerModel.ts'
import { addressOf, buttonOf, modifiersOf, pagePoint } from './stage.ts'
import './V2BrowserDrawer.css'

// The browser drawer in V2 (P5-T39), cx-env 44fc265 page-v2.html `openBrowserDrawer` as it is: the person's own
// browser on a machine's hub, streamed into <dialog class="dlg bdlg"> with the address bar, favorites, the window and
// quality menus, full screen, and DevTools (Console, Rede and, DevRounds-only, Elementos). The socket is data/drawer.ts;
// the hub adapts the picture to this viewer's acks (engines/browser/drawer-stream.ts).

type Bookmark = { url: string; title: string }
type Shown = 'connecting' | 'blank' | 'error' | 'live'
type DevTab = 'console' | 'net' | 'elements'
type Dev = {
  on: boolean
  tab: DevTab
  console: { id: number; cls: string; text: string }[]
  net: Map<string, NetRow>
  open: Set<string>
  elements: { nodes: ElementRow[]; truncated: boolean } | null
}

const STORE = { mode: 'devrounds.stream.mode', hud: 'devrounds.stream.hud', view: 'devrounds.stream.viewport' }
const store = {
  get: (key: string, fallback: string) => {
    try {
      return localStorage.getItem(key) ?? fallback
    } catch {
      return fallback
    }
  },
  set: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value)
    } catch {
      // Private mode: the choice just is not remembered.
    }
  },
}
const savedMode = (): StreamMode => {
  const mode = store.get(STORE.mode, 'auto')
  return (B_MODES.find(([id]) => id === mode)?.[0] ?? 'auto') as StreamMode
}
const MAX_BOOKMARKS = 50
const LINE_PX = 16
// Console lines are append-only; this numbers them for React's keys.
let lineId = 0
const newDev = (): Dev => ({ on: false, tab: 'console', console: [], net: new Map(), open: new Set(), elements: null })

/** The drawer dialog: open while `open`; `machine` and `url` pick where it starts (the first machine with a hub). */
export function V2BrowserDrawer(props: { open: boolean; onClose: () => void; machine?: string | null; url?: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  // "Tentar de novo" mounts a fresh body: a new socket, the window and DevTools asked for again.
  const [attempt, setAttempt] = useState(0)
  const onClose = useRef(props.onClose)
  onClose.current = props.onClose
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (props.open && !dlg.open) dlg.showModal()
    else if (!props.open && dlg.open) dlg.close()
  }, [props.open])
  // A click on the backdrop (the dialog itself, outside its content) closes it. Native: the dialog is not a button.
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    const onClick = (e: Event) => {
      if (e.target === dlg) onClose.current()
    }
    dlg.addEventListener('click', onClick)
    return () => dlg.removeEventListener('click', onClick)
  }, [])
  return (
    <dialog ref={ref} className="dlg bdlg" data-keep="" onClose={props.onClose}>
      {props.open ? (
        <DrawerBody
          key={attempt}
          dialog={ref}
          machine={props.machine ?? null}
          url={props.url ?? ''}
          onClose={props.onClose}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : null}
    </dialog>
  )
}

function DrawerBody(props: {
  dialog: RefObject<HTMLDialogElement | null>
  machine: string | null
  url: string
  onClose: () => void
  onRetry: () => void
}) {
  const toast = useToast()
  const browser = useBrowserView()
  const machines = browser.data?.machines ?? []
  const machine = props.machine ?? machines.find((m) => m.drawer)?.name ?? null
  const logins = browser.data?.logins ?? []
  const bookmarks = useMemberPref<Bookmark[]>('browser.bookmarks', [])

  const [page, setPage] = useState<{ gotFrame: boolean; url: string | null; title: string; fatal: string }>({
    gotFrame: false,
    url: null,
    title: '',
    fatal: '',
  })
  // Connecting for over 4 s: "a primeira vez leva alguns segundos".
  const [slowStart, setSlowStart] = useState(false)
  const [status, setStatusState] = useState({ text: 'Conectando…', bad: false })
  const statusRef = useRef(status)
  const setStatus = (text: string, bad = false) => {
    statusRef.current = { text, bad }
    setStatusState({ text, bad })
  }
  const [quality, setQuality] = useState<StreamMode>(savedMode)
  const [hud, setHud] = useState(() => store.get(STORE.hud, '0') === '1')
  const [hudText, setHudText] = useState('')
  const [resInfo, setResInfo] = useState('')
  const [view, setView] = useState<ViewPreset>(() => parseView(store.get(STORE.view, 'auto')))
  const [menu, setMenu] = useState<'q' | 'v' | null>(null)
  // On a phone the open menu docks under its button across the screen (V2BrowserDrawer.css `.is-docked`).
  const [docked, setDocked] = useState<{ top: number; maxHeight: number } | null>(null)
  const [custom, setCustom] = useState<{ w: string; h: string } | null>(null)
  const [markMenu, setMarkMenu] = useState<{ url: string; left: number; top: number } | null>(null)
  const [loginMenu, setLoginMenu] = useState(false)
  const [full, setFull] = useState(false)
  const [bar, setBar] = useState(false)
  const [dev, setDev] = useState<Dev>(newDev)
  const devRef = useRef(dev)
  devRef.current = dev

  const connection = useRef<DrawerConnection | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const viewBox = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const kbd = useRef<HTMLTextAreaElement>(null)
  const devList = useRef<HTMLDivElement>(null)
  const frame = useRef({ w: 1280, h: 800 })
  const stats = useRef<DrawerStats | null>(null)
  const sent = useRef<DrawerViewport | null>(null)
  const draw = useRef({
    epoch: 0,
    decoding: false,
    next: null as (DrawerPicture & { size: number }) | null,
    ready: null as { picture: DrawerPicture; bitmap: ImageBitmap } | null,
    raf: 0,
    frames: 0,
    bytes: 0,
    at: performance.now(),
    fit: '',
    target: null as [number, number] | null,
  })
  // Read by the socket's handlers, which live as long as the connection.
  const live = useRef({ quality, view, page, toast })
  live.current = { quality, view, page, toast }

  const send = (message: Parameters<DrawerConnection['send']>[0]) => connection.current?.send(message)

  /** The canvas at the remote window's own aspect, as large as the view allows (never above 1:1). */
  const fit = () => {
    const target = canvas.current
    const box = viewBox.current
    const { w, h } = frame.current
    if (!target || !box || !w || !h) return
    const scale = Math.min(1, box.clientWidth / w, box.clientHeight / h)
    const cssW = Math.round(w * scale)
    const cssH = Math.round(h * scale)
    const dpr = window.devicePixelRatio || 1
    draw.current.target = [Math.max(1, Math.round(cssW * dpr)), Math.max(1, Math.round(cssH * dpr))]
    const key = `${cssW}x${cssH}`
    if (key === draw.current.fit) return
    draw.current.fit = key
    target.style.width = `${cssW}px`
    target.style.height = `${cssH}px`
  }

  const request = () =>
    viewportRequest(
      live.current.view,
      live.current.quality,
      {
        width: viewBox.current?.clientWidth || window.innerWidth,
        height: viewBox.current?.clientHeight || window.innerHeight,
      },
      window.devicePixelRatio,
    )
  const sendViewport = (force = false) => {
    const next = request()
    const prev = sent.current
    if (
      !force &&
      prev &&
      Math.abs(prev.width - next.width) < 2 &&
      Math.abs(prev.height - next.height) < 2 &&
      prev.dpr === next.dpr &&
      prev.mobile === next.mobile &&
      prev.userAgent === next.userAgent
    )
      return
    sent.current = next
    send({ t: 'viewport', viewport: next })
  }

  // Only the newest picture matters: one decodes while the next waits (an older waiting one is dropped), and painting
  // on the next animation frame acks it, which is what lets the hub keep a few in flight and measure the round trip.
  const paint = () => {
    const d = draw.current
    d.raf = 0
    const ready = d.ready
    d.ready = null
    const target = canvas.current
    if (!ready || !target) {
      ready?.bitmap.close()
      return
    }
    frame.current = { w: ready.picture.width, h: ready.picture.height }
    fit()
    const [pw, ph] = d.target ?? [ready.bitmap.width, ready.bitmap.height]
    if (target.width !== pw || target.height !== ph) {
      target.width = pw
      target.height = ph
    }
    const g = target.getContext('2d', { alpha: false })
    if (g) {
      g.imageSmoothingEnabled = true
      g.imageSmoothingQuality = 'high'
      g.drawImage(ready.bitmap, 0, 0, pw, ph)
    }
    ready.bitmap.close()
    d.frames += 1
    if (!live.current.page.gotFrame) setPage((p) => ({ ...p, gotFrame: true }))
    send({ t: 'ack', seq: ready.picture.seq })
    if (statusRef.current.text === 'Abrindo o browser…') setStatus('Ao vivo')
  }
  const decodeNext = () => {
    const d = draw.current
    if (d.decoding || !d.next) return
    const picture = d.next
    d.next = null
    d.decoding = true
    const epoch = d.epoch
    createImageBitmap(picture.image)
      .then((bitmap) => {
        if (epoch !== d.epoch) return bitmap.close()
        d.decoding = false
        d.ready?.bitmap.close()
        d.ready = { picture, bitmap }
        if (!d.raf) d.raf = requestAnimationFrame(paint)
        decodeNext()
      })
      .catch(() => {
        if (epoch !== d.epoch) return
        d.decoding = false
        decodeNext()
      })
  }
  const resetDraw = () => {
    const d = draw.current
    d.epoch += 1
    d.decoding = false
    d.next = null
    d.ready?.bitmap.close()
    d.ready = null
    if (d.raf) cancelAnimationFrame(d.raf)
    Object.assign(d, { raf: 0, frames: 0, bytes: 0, at: performance.now(), fit: '', target: null })
  }

  const onDevMessage = (m: DevToolsMessage) => {
    setDev((current) => {
      if (m.k === 'state') return m.on ? current : { ...current, on: false }
      if (m.k === 'elements') return { ...current, elements: { nodes: m.nodes, truncated: m.truncated } }
      if (m.k === 'net') {
        const net = new Map(current.net)
        net.set(m.id, m)
        if (net.size > B_DEV_MAX_ROWS) net.delete(net.keys().next().value as string)
        return { ...current, net }
      }
      lineId += 1
      const lines = [...current.console, { id: lineId, ...consoleLine(m) }]
      if (lines.length > B_DEV_MAX_ROWS) lines.shift()
      return { ...current, console: lines }
    })
  }

  // The socket's handlers read the latest render through this, so the connection outlives renders.
  const act = useRef({ request, resetDraw, decodeNext, onDevMessage, setStatus, url: props.url })
  act.current = { request, resetDraw, decodeNext, onDevMessage, setStatus, url: props.url }
  const loaded = browser.data !== undefined

  // The connection: one per machine (a retry mounts a new body); closing the dialog detaches it and the hub stops the
  // pictures. The window, the quality and DevTools change by message on the open drawer, never by reopening it.
  useEffect(() => {
    const { request, resetDraw, decodeNext, onDevMessage, setStatus, url } = act.current
    setPage({ gotFrame: false, url: null, title: '', fatal: '' })
    setSlowStart(false)
    stats.current = null
    resetDraw()
    if (machine === null) {
      if (loaded) {
        setStatus('Desconectado', true)
        setPage((p) => ({ ...p, fatal: 'Nenhuma máquina com o hub no ar: o navegador abre numa máquina sua.' }))
      }
      return
    }
    setStatus('Conectando…')
    const first = request()
    sent.current = first
    let lastError = ''
    const slowTimer = setTimeout(() => setSlowStart(true), 4000)
    const opened = openDrawer(machine, first, isWeb(url) ? url : null, {
      opened: () => {
        setStatus('Abrindo o browser…')
        sent.current = request()
        opened.send({ t: 'viewport', viewport: sent.current })
        opened.send({ t: 'tune', mode: live.current.quality })
        if (devRef.current.on) opened.send({ t: 'devtools', on: true })
      },
      picture: (picture) => {
        const d = draw.current
        d.bytes += picture.image.size
        d.next = { ...picture, size: picture.image.size }
        decodeNext()
      },
      state: (next) => {
        const field = input.current
        const blank = !isWeb(next.url)
        if (field && document.activeElement !== field) field.value = blank ? '' : next.url
        setPage((p) => ({ ...p, url: next.url || 'about:blank', title: next.title || '' }))
        setStatus(next.title && !blank ? `Ao vivo · ${next.title}` : 'Ao vivo')
        // A page that finished loading has a new element tree.
        if (!next.loading && devRef.current.on && devRef.current.tab === 'elements') opened.send({ t: 'dt_elements' })
      },
      login: ({ filled }) =>
        filled.length > 0
          ? live.current.toast({ text: 'Login preenchido. Confira e envie o formulário.', tone: 'ok' })
          : live.current.toast({ text: 'Não achei o formulário de login nesta página.', tone: 'warn' }),
      error: (error) => {
        lastError = error.text || error.code
        setStatus(lastError, true)
      },
      stats: (next) => {
        stats.current = next
      },
      devtools: onDevMessage,
      closed: (reason) => {
        setStatus('Desconectado', true)
        const words = closedText(reason)
        setPage((p) => ({ ...p, fatal: lastError && reason !== null ? `Transmissão encerrada: ${lastError}` : words }))
      },
    })
    connection.current = opened
    const onVisibility = () => opened.send({ t: 'visibility', visible: !document.hidden })
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(slowTimer)
      document.removeEventListener('visibilitychange', onVisibility)
      opened.detach()
      connection.current = null
      resetDraw()
    }
  }, [machine, loaded])

  // Resizes (rotation, window, fullscreen) re-fit the canvas at once and, after a pause, resize the remote window.
  useEffect(() => {
    const box = viewBox.current
    if (!box || typeof ResizeObserver !== 'function') return
    let timer = 0
    const observer = new ResizeObserver(() => {
      fit()
      clearTimeout(timer)
      timer = window.setTimeout(() => sendViewport(), 250)
    })
    observer.observe(box)
    return () => {
      observer.disconnect()
      clearTimeout(timer)
    }
  })

  // Once a second: what reaches the screen (pictures painted, bytes received) and what the hub measured.
  useEffect(() => {
    const timer = setInterval(() => {
      const d = draw.current
      const now = performance.now()
      const seconds = Math.max(0.001, (now - d.at) / 1000)
      const fps = d.frames / seconds
      const kbps = d.bytes / 1024 / seconds
      d.frames = 0
      d.bytes = 0
      d.at = now
      const s = stats.current
      setResInfo(
        s?.vw
          ? `Janela ${s.vw}×${s.vh}${s.dpr > 1 ? ` @${s.dpr}x` : ''} · imagem ${s.maxWidth}px · q${s.quality}${s.refined ? ' · nítida' : ''}`
          : '',
      )
      const parts = [`${Math.round(fps)} fps`, `${Math.round(kbps)} KB/s`]
      if (s?.rttMs != null) parts.push(`${s.rttMs} ms`)
      if (s) parts.push(`q${s.quality} · ${s.maxWidth}px`)
      setHudText(parts.join(' · '))
    }, 1000)
    return () => clearInterval(timer)
  }, [])

  // The picture's input, native: the wheel needs a non-passive listener to keep the dialog from scrolling too (React's
  // onWheel is passive), and the view is a plain box, not a control, so its pointer handlers live here as well.
  useEffect(() => {
    const box = viewBox.current
    if (!box) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const at = pointAt(e.clientX, e.clientY)
      if (!at) return
      const unit = e.deltaMode === 1 ? LINE_PX : 1
      send({ t: 'mouse', kind: 'wheel', ...at, dx: e.deltaX * unit, dy: e.deltaY * unit, modifiers: modifiersOf(e) })
    }
    const onCancel = () => {
      touch.current = null
    }
    const onContextMenu = (e: Event) => e.preventDefault()
    box.addEventListener('wheel', onWheel, { passive: false })
    box.addEventListener('pointerdown', onPointerDown)
    box.addEventListener('pointermove', onPointerMove)
    box.addEventListener('pointerup', onPointerUp)
    box.addEventListener('pointercancel', onCancel)
    box.addEventListener('contextmenu', onContextMenu)
    return () => {
      box.removeEventListener('wheel', onWheel)
      box.removeEventListener('pointerdown', onPointerDown)
      box.removeEventListener('pointermove', onPointerMove)
      box.removeEventListener('pointerup', onPointerUp)
      box.removeEventListener('pointercancel', onCancel)
      box.removeEventListener('contextmenu', onContextMenu)
    }
  })

  // Esc or the system gesture leaves the native fullscreen: the layout follows.
  useEffect(() => {
    const onChange = () => {
      if (!document.fullscreenElement) setFull(false)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])
  useEffect(() => {
    const dlg = props.dialog.current
    dlg?.classList.toggle('is-full', full)
    if (dlg) {
      if (full && bar) dlg.dataset.bar = 'show'
      else delete dlg.dataset.bar
    }
    fit()
  })
  useEffect(() => {
    if (!full) return
    setBar(true)
    const timer = setTimeout(() => setBar(false), 2500)
    return () => clearTimeout(timer)
  }, [full])
  const showBar = (ms = 3000) => {
    if (!full) return
    setBar(true)
    window.setTimeout(() => {
      const busy = input.current === document.activeElement || menu !== null || markMenu !== null
      if (!busy) setBar(false)
    }, ms)
  }
  const enterFull = async () => {
    setFull(true)
    const dlg = props.dialog.current
    if (!dlg || typeof dlg.requestFullscreen !== 'function' || document.fullscreenEnabled === false) return
    if (document.fullscreenElement) return
    try {
      await dlg.requestFullscreen({ navigationUI: 'hide' })
    } catch {
      // Refused (no user gesture, policy): the layout full screen stays.
    }
  }
  const exitFull = () => {
    setFull(false)
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined)
  }

  // DevTools' list keeps following the end, as cx-env's does: only when a row arrives or the tab changes, so the
  // once-a-second HUD render never pulls back a list someone scrolled up.
  const devEnd = useRef('')
  useEffect(() => {
    const list = devList.current
    const mark = dev.on ? `${dev.tab}:${dev.console.length}:${dev.net.size}` : ''
    if (mark === devEnd.current) return
    devEnd.current = mark
    if (list && mark) list.scrollTop = list.scrollHeight
  })

  const pointAt = (x: number, y: number) => {
    const target = canvas.current
    if (!target) return null
    return pagePoint(x, y, target.getBoundingClientRect(), { width: frame.current.w, height: frame.current.h })
  }

  const setDevOn = (on: boolean) => {
    if (dev.on === on) return
    setDev((d) => ({ ...d, on }))
    send({ t: 'devtools', on })
    if (on && dev.tab === 'elements') send({ t: 'dt_elements' })
  }
  const pickTab = (tab: DevTab) => {
    setDev((d) => ({ ...d, tab }))
    if (tab === 'elements') send({ t: 'dt_elements' })
  }

  const shown: Shown = page.fatal
    ? 'error'
    : !page.gotFrame || page.url === null
      ? 'connecting'
      : isWeb(page.url)
        ? 'live'
        : 'blank'
  const slow = shown === 'connecting' && slowStart
  const favorite = isWeb(page.url)
    ? bookmarks.value.find((b) => bookmarkKey(b.url) === bookmarkKey(page.url ?? ''))
    : undefined

  const navigate = () => {
    const raw = (input.current?.value || '').trim()
    if (!raw) return
    const url = addressOf(raw)
    if (input.current) {
      input.current.value = url
      input.current.blur()
    }
    send({ t: 'navigate', url })
  }
  const toggleFavorite = () => {
    if (!favorite && !isWeb(page.url)) {
      toast({ text: 'Favoritos: abra uma página (http ou https) antes de favoritar.' })
      return
    }
    if (favorite) {
      bookmarks.set(bookmarks.value.filter((b) => b !== favorite))
      toast({ text: 'Removido dos favoritos.', tone: 'ok' })
      return
    }
    if (bookmarks.value.length >= MAX_BOOKMARKS) {
      toast({ text: 'Limite de 50 favoritos atingido. Remova algum antes.' })
      return
    }
    const url = page.url ?? ''
    bookmarks.set([...bookmarks.value, { url, title: page.title || hostOf(url) }])
    toast({ text: 'Favoritado.', tone: 'ok' })
  }
  const openMark = (url: string) => {
    const item = bookmarks.value.find((b) => b.url === url)
    setStatus(item ? `Abrindo ${item.title}…` : 'Abrindo…')
    send({ t: 'navigate', url })
  }
  // Long press (touch) or right click (mouse) on a favorite: rename or remove.
  const longAt = useRef(0)
  const press = useRef(0)
  const openMarkMenu = (url: string, chip: HTMLElement) => {
    const host = chip.closest('.bdlg-form')?.getBoundingClientRect()
    const box = chip.getBoundingClientRect()
    if (!host) return
    longAt.current = Date.now()
    setMarkMenu({ url, left: Math.max(8, box.left - host.left), top: Math.max(8, box.bottom - host.top + 4) })
  }
  const markProps = (url: string) => ({
    onClick: () => {
      if (Date.now() - longAt.current < 700) return
      openMark(url)
    },
    onContextMenu: (e: MouseEvent<HTMLElement>) => {
      e.preventDefault()
      openMarkMenu(url, e.currentTarget)
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'touch') return
      const chip = e.currentTarget
      clearTimeout(press.current)
      press.current = window.setTimeout(() => openMarkMenu(url, chip), 500)
    },
    onPointerUp: () => clearTimeout(press.current),
    onPointerCancel: () => clearTimeout(press.current),
  })

  const placeMenu = (button: HTMLElement) => {
    if (window.innerWidth >= 560) return setDocked(null)
    const rect = button.getBoundingClientRect()
    setDocked({
      top: Math.round(rect.bottom + 6),
      maxHeight: Math.max(160, window.innerHeight - rect.bottom - 20),
    })
  }
  const toggleMenu = (which: 'q' | 'v', button: HTMLElement) => {
    const next = menu === which ? null : which
    setMenu(next)
    if (next) placeMenu(button)
  }
  const afterViewChange = (next: ViewPreset) => {
    setView(next)
    live.current.view = next
    store.set(STORE.view, viewKey(next))
    setMenu(null)
    setCustom(null)
    sendViewport(true)
  }
  const pickViewport = (id: string) => {
    if (id === 'custom') {
      if (custom) return setCustom(null)
      const [w, h] =
        view.id === 'custom'
          ? [view.w ?? 1280, view.h ?? 800]
          : [sent.current?.width || 1280, sent.current?.height || 800]
      setCustom({ w: String(Math.round(w)), h: String(Math.round(h)) })
      return
    }
    afterViewChange(parseView(id))
  }
  const applyCustom = () => {
    const w = Number(custom?.w)
    const h = Number(custom?.h)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) {
      toast({ text: 'Resolução: informe largura e altura em pixels.' })
      return
    }
    afterViewChange(clampSize(Math.round(w), Math.round(h)))
  }
  const pickMode = (mode: StreamMode) => {
    setQuality(mode)
    live.current.quality = mode
    store.set(STORE.mode, mode)
    send({ t: 'tune', mode })
    // Economy renders at 1x.
    sendViewport()
    setMenu(null)
  }
  const fill = () => {
    if (logins.length === 1) send({ t: 'login', name: logins[0] })
    else setLoginMenu((open) => !open)
  }
  const reconnect = props.onRetry

  // Pointer on the picture: a mouse presses, moves and releases as itself; a touch drags to scroll and taps to click.
  const touch = useRef<{ x: number; y: number; lastX: number; lastY: number; at: number; moved: boolean } | null>(null)
  const moveFrame = useRef(0)
  const onPointerDown = (e: PointerEvent) => {
    if (e.target !== canvas.current) return
    if (e.pointerType === 'touch') {
      touch.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, at: Date.now(), moved: false }
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (!at) return
    viewBox.current?.setPointerCapture(e.pointerId)
    const clicks = Math.min(3, Math.max(1, e.detail))
    send({ t: 'mouse', kind: 'down', ...at, button: buttonOf(e.button), clicks, modifiers: modifiersOf(e) })
  }
  const onPointerMove = (e: PointerEvent) => {
    const held = touch.current
    if (e.pointerType === 'touch') {
      if (!held) return
      if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > 8) held.moved = true
      if (!held.moved) return
      const at = pointAt(e.clientX, e.clientY)
      if (at) send({ t: 'mouse', kind: 'wheel', ...at, dx: held.lastX - e.clientX, dy: held.lastY - e.clientY })
      held.lastX = e.clientX
      held.lastY = e.clientY
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (!at || moveFrame.current) return
    const modifiers = modifiersOf(e)
    // One move per frame at most: a mouse reports far more often than the page repaints.
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = 0
      send({ t: 'mouse', kind: 'move', ...at, modifiers })
    })
  }
  const onPointerUp = (e: PointerEvent) => {
    const held = touch.current
    if (e.pointerType === 'touch') {
      touch.current = null
      if (!held || held.moved || Date.now() - held.at >= 500) return
      const at = pointAt(e.clientX, e.clientY)
      if (at) {
        send({ t: 'mouse', kind: 'down', ...at, button: 'left', clicks: 1 })
        send({ t: 'mouse', kind: 'up', ...at, button: 'left', clicks: 1 })
      }
      kbd.current?.focus({ preventScroll: true })
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (at) send({ t: 'mouse', kind: 'up', ...at, button: buttonOf(e.button), clicks: 1, modifiers: modifiersOf(e) })
    kbd.current?.focus({ preventScroll: true })
  }
  const key = (name: string, code: string, modifiers = 0) => {
    send({ t: 'key', kind: 'down', key: name, code, modifiers })
    send({ t: 'key', kind: 'up', key: name, code, modifiers })
  }

  const evalSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const field = e.currentTarget.querySelector<HTMLInputElement>('[data-b-devinput]')
    const expression = field?.value.trim() ?? ''
    if (!expression || !field) return
    lineId += 1
    const line = { id: lineId, cls: 'in', text: `> ${expression}` }
    setDev((d) => ({ ...d, console: [...d.console, line] }))
    send({ t: 'dt_eval', expression })
    field.value = ''
  }

  // One click listener on the form, as cx-env's on the dialog: a click elsewhere closes the open menu, a network row
  // opens its headers, the hot zone at the top of full screen brings the bar back. Native, so plain rows stay divs.
  const form = useRef<HTMLDivElement>(null)
  const barNear = useRef<() => void>(() => undefined)
  barNear.current = () => showBar()
  const delegated = useRef<(event: Event) => void>(() => undefined)
  delegated.current = (event: Event) => {
    const target = event.target as HTMLElement
    if (markMenu && !target.closest('[data-b-menu]') && Date.now() - longAt.current > 700) setMarkMenu(null)
    if (menu === 'q' && !target.closest('[data-b-qmenu], [data-b-gear]')) setMenu(null)
    if (menu === 'v' && !target.closest('[data-b-vmenu], [data-b-res]')) setMenu(null)
    if (loginMenu && !target.closest('[data-b-fill], [data-b-loginmenu]')) setLoginMenu(false)
    if (target.closest('[data-b-hotzone]')) showBar(4000)
    const net = target.closest<HTMLElement>('[data-b-devnet]')?.dataset.bDevnet
    if (net !== undefined) {
      setDev((d) => {
        const open = new Set(d.open)
        if (open.has(net)) open.delete(net)
        else open.add(net)
        return { ...d, open }
      })
    }
  }
  useEffect(() => {
    const el = form.current
    if (!el) return
    const onClick = (e: Event) => delegated.current(e)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && el.querySelector('[data-b-menu]')) {
        e.preventDefault()
        setMarkMenu(null)
      }
    }
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.clientY < 56) barNear.current()
    }
    el.addEventListener('click', onClick)
    el.addEventListener('keydown', onKey)
    el.addEventListener('pointermove', onMove)
    return () => {
      el.removeEventListener('click', onClick)
      el.removeEventListener('keydown', onKey)
      el.removeEventListener('pointermove', onMove)
    }
  }, [])

  const fav = (url: string) => {
    const { letter, src } = faviconOf(url)
    return (
      <span className="bfav" data-letter={letter}>
        {src ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            draggable={false}
            onError={(e) => e.currentTarget.replaceWith(document.createTextNode(letter))}
          />
        ) : (
          letter
        )}
      </span>
    )
  }

  const devRows = () => {
    if (dev.tab === 'console') {
      if (dev.console.length === 0) {
        return <div className="bdev-row in">Sem mensagens ainda. O que a página escrever no console aparece aqui.</div>
      }
      return dev.console.map((line) => (
        <div key={line.id} className={`bdev-row ${line.cls}`}>
          {line.text}
        </div>
      ))
    }
    if (dev.tab === 'net') {
      if (dev.net.size === 0) {
        return <div className="bdev-row in">Sem requisições ainda. Recarregue a página para ver o carregamento.</div>
      }
      return [...dev.net.values()].map((n) => (
        <div
          key={n.id}
          className={`bdev-row bdev-net${n.failed || (n.status && n.status >= 400) ? ' bad' : ''}`}
          data-b-devnet={n.id}
        >
          {netCells(n).map((text, i) =>
            i === 1 ? (
              <span key="u" className="u" title={text}>
                {text}
              </span>
            ) : (
              <span key={String(i)}>{text}</span>
            ),
          )}
          {dev.open.has(n.id) ? <div className="bdev-detail">{netDetail(n)}</div> : null}
        </div>
      ))
    }
    if (dev.elements === null) return <div className="bdev-row in">Lendo os elementos da página…</div>
    if (dev.elements.nodes.length === 0) return <div className="bdev-row in">A página não tem elementos ainda.</div>
    return [
      ...dev.elements.nodes.map((node) => (
        <div
          key={node.id}
          className={`bdev-row bdev-el ${node.kind}`}
          onPointerEnter={() => send({ t: 'dt_highlight', node: node.id })}
          onPointerLeave={() => send({ t: 'dt_highlight', node: null })}
        >
          <span className="bdev-indent" style={{ width: node.depth * 12 }} />
          {elementText(node)}
        </div>
      )),
      dev.elements.truncated ? (
        <div key="cut" className="bdev-row in">
          A árvore foi cortada: a página tem mais elementos do que o painel mostra.
        </div>
      ) : null,
    ]
  }

  const empty = () => {
    if (shown === 'connecting') {
      return (
        <>
          <div className="bspin" aria-hidden="true" />
          <h3>Conectando ao browser do hub…</h3>
          <p>{slow ? 'Abrindo o Chrome (a primeira vez leva alguns segundos).' : 'Só um instante.'}</p>
        </>
      )
    }
    if (shown === 'error') {
      return (
        <>
          <div className="bico bad">
            <V2Icon name="alert" />
          </div>
          <h3>Sem conexão com o browser</h3>
          <p>{page.fatal}</p>
          <button type="button" className="btn" data-b-reconnect="" onClick={reconnect}>
            Reconectar
          </button>
        </>
      )
    }
    const none = bookmarks.value.length === 0
    const cards = bookmarks.value.map((b) => (
      <button key={b.url} type="button" className="bcard" data-b-mark={b.url} {...markProps(b.url)}>
        {fav(b.url)}
        <span className="tx">
          <span className="tt">{b.title}</span>
          <span className="dm">{hostOf(b.url)}</span>
        </span>
      </button>
    ))
    if (isWeb(props.url)) {
      cards.unshift(
        <button
          key="opened"
          type="button"
          className="bcard"
          data-b-goto={props.url}
          onClick={() => send({ t: 'navigate', url: props.url })}
        >
          <span className="bfav">
            <V2Icon name="ext" />
          </span>
          <span className="tx">
            <span className="tt">Abrir o app do slot</span>
            <span className="dm">{hostOf(props.url)}</span>
          </span>
        </button>,
      )
    }
    return (
      <>
        <div className="bico">
          <V2Icon name="globe" />
        </div>
        <h3>Nenhuma página aberta</h3>
        <p>{none ? 'Digite um endereço na barra acima.' : 'Digite um endereço acima ou toque num favorito.'}</p>
        {none ? (
          <p>
            Toque na estrela <V2Icon name="star" /> para favoritar uma página: ela fica aqui e na barra de favoritos.
          </p>
        ) : null}
        {cards.length ? <div className="bcards">{cards}</div> : null}
      </>
    )
  }

  return (
    <div ref={form} className="bdlg-form">
      <div className="bdlg-bar">
        <button
          type="button"
          className="iconbtn"
          data-b-back=""
          aria-label="Voltar"
          title="Voltar"
          onClick={() => send({ t: 'back' })}
        >
          ←
        </button>
        <button
          type="button"
          className="iconbtn"
          data-b-reload=""
          aria-label="Recarregar"
          title="Recarregar"
          onClick={() => send({ t: 'reload' })}
        >
          ↻
        </button>
        <form
          data-b-nav=""
          onSubmit={(e) => {
            e.preventDefault()
            navigate()
          }}
        >
          <input
            ref={input}
            className="dlg-input"
            data-b-url=""
            type="text"
            enterKeyHint="go"
            placeholder="Digite um endereço ou busque"
            aria-label="Endereço"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        </form>
        <button
          type="button"
          className="iconbtn"
          data-b-go=""
          aria-label="Ir"
          title="Ir para o endereço"
          onClick={navigate}
        >
          <V2Icon name="go" />
        </button>
        <button
          type="button"
          className={`iconbtn${favorite ? ' on' : ''}`}
          data-b-star=""
          aria-label={favorite ? 'Remover dos favoritos' : 'Favoritar'}
          aria-pressed={favorite ? 'true' : 'false'}
          title={favorite ? 'Remover dos favoritos' : 'Favoritar esta página'}
          disabled={!isWeb(page.url) && !favorite}
          onClick={toggleFavorite}
        >
          <V2Icon name="star" />
        </button>
        {/* Hidden with its button: an empty wrapper would still take the bar's gap. */}
        <span className="bdlg-gear" hidden={logins.length === 0}>
          <button
            type="button"
            className="iconbtn"
            data-b-fill=""
            aria-label="Preencher login"
            title={
              logins.length ? `Preencher o login salvo (${logins.join(', ')})` : 'Nenhum login salvo para este site'
            }
            hidden={logins.length === 0}
            disabled={logins.length === 0 || shown !== 'live'}
            onClick={fill}
          >
            &#128273;
          </button>
          {loginMenu ? (
            <div className="dlg-list bdlg-menu" data-b-loginmenu="" role="menu">
              <div className="bm-sect" role="presentation">
                Preencher login
              </div>
              {logins.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="opt"
                  role="menuitem"
                  onClick={() => {
                    setLoginMenu(false)
                    send({ t: 'login', name })
                  }}
                >
                  <span className="bm-txt">
                    <span>{name}</span>
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </span>
        <button
          type="button"
          className="iconbtn"
          data-b-dev=""
          aria-label="DevTools"
          title="DevTools: console, rede e elementos da página"
          aria-pressed={String(dev.on) as 'true' | 'false'}
          onClick={() => setDevOn(!dev.on)}
        >
          <V2Icon name="terminal" />
        </button>
        <span className="bdlg-gear">
          <button
            type="button"
            className="iconbtn"
            data-b-res=""
            aria-label="Resolução da janela"
            title={`Resolução da janela: ${view.id === 'auto' ? 'automática' : view.name}`}
            aria-haspopup="menu"
            onClick={(e) => toggleMenu('v', e.currentTarget)}
          >
            <V2Icon name="monitor" />
          </button>
          <div
            className={`dlg-list bdlg-menu${docked ? ' is-docked' : ''}`}
            data-b-vmenu=""
            role="menu"
            hidden={menu !== 'v'}
            style={{ top: docked?.top, maxHeight: docked?.maxHeight }}
          >
            <div className="bm-sect" role="presentation">
              Resolução da janela
            </div>
            {B_VIEWPORTS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="opt"
                role="menuitemradio"
                data-b-vp={p.id}
                aria-checked={p.id === view.id}
                onClick={() => pickViewport(p.id)}
              >
                <span className="bm-txt">
                  <span>{p.id === view.id && p.id === 'custom' ? view.name : p.name}</span>
                  {p.hint ? <span className="sub2">{p.hint}</span> : null}
                </span>
              </button>
            ))}
            <div className="bdlg-custom" data-b-custom="" hidden={custom === null}>
              <input
                className="dlg-input"
                data-b-vw=""
                type="number"
                inputMode="numeric"
                min={B_LIMITS.minW}
                max={B_LIMITS.maxW}
                placeholder="Largura"
                aria-label="Largura em pixels"
                value={custom?.w ?? ''}
                onChange={(e) => setCustom((c) => ({ w: e.target.value, h: c?.h ?? '' }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    applyCustom()
                  }
                }}
              />
              <span>×</span>
              <input
                className="dlg-input"
                data-b-vh=""
                type="number"
                inputMode="numeric"
                min={B_LIMITS.minH}
                max={B_LIMITS.maxH}
                placeholder="Altura"
                aria-label="Altura em pixels"
                value={custom?.h ?? ''}
                onChange={(e) => setCustom((c) => ({ w: c?.w ?? '', h: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    applyCustom()
                  }
                }}
              />
              <button type="button" className="btn" data-b-vp-apply="" onClick={applyCustom}>
                Aplicar
              </button>
            </div>
          </div>
        </span>
        <span className="bdlg-gear">
          <button
            type="button"
            className="iconbtn"
            data-b-gear=""
            aria-label="Qualidade da transmissão"
            title="Qualidade da transmissão"
            aria-haspopup="menu"
            onClick={(e) => toggleMenu('q', e.currentTarget)}
          >
            <V2Icon name="gear" />
          </button>
          <div
            className={`dlg-list bdlg-menu${docked ? ' is-docked' : ''}`}
            data-b-qmenu=""
            role="menu"
            hidden={menu !== 'q'}
            style={{ top: docked?.top, maxHeight: docked?.maxHeight }}
          >
            <div className="bm-sect" role="presentation">
              Qualidade da transmissão
            </div>
            {B_MODES.map(([id, name, hint]) => (
              <button
                key={id}
                type="button"
                className="opt"
                role="menuitemradio"
                data-b-mode={id}
                aria-checked={id === quality}
                onClick={() => pickMode(id)}
              >
                <span className="bm-txt">
                  <span>{name}</span>
                  <span className="sub2">{hint}</span>
                </span>
              </button>
            ))}
            <hr className="bm-sep" />
            <div className="bm-sect" role="presentation">
              Exibição
            </div>
            <button
              type="button"
              className="opt"
              role="menuitemcheckbox"
              data-b-hud-toggle=""
              aria-checked={hud}
              onClick={() => {
                const next = !hud
                setHud(next)
                store.set(STORE.hud, next ? '1' : '0')
                setMenu(null)
              }}
            >
              <span className="bm-txt">
                <span>Mostrar fps e latência</span>
              </span>
            </button>
            <div className="bm-info" role="presentation">
              <div className="sub2" data-b-resinfo="">
                {resInfo}
              </div>
              <div className="sub2" data-b-sessioninfo="">
                {machine ? `Máquina: ${machine}.` : ''}
              </div>
            </div>
          </div>
        </span>
        <button
          type="button"
          className="iconbtn"
          data-b-full=""
          aria-label={full ? 'Sair da tela cheia' : 'Tela cheia'}
          title={full ? 'Sair da tela cheia' : 'Tela cheia'}
          aria-pressed={String(full) as 'true' | 'false'}
          onClick={() => (full ? exitFull() : void enterFull())}
        >
          <V2Icon name={full ? 'shrink' : 'expand'} />
        </button>
        <button
          type="button"
          className="iconbtn"
          data-b-close=""
          aria-label="Fechar"
          title="Fechar"
          onClick={props.onClose}
        >
          <V2Icon name="close" />
        </button>
      </div>
      <div className="bmarks" data-b-marks="" hidden={bookmarks.value.length === 0}>
        {bookmarks.value.map((b) => (
          <button
            key={b.url}
            type="button"
            className="bchip"
            data-b-mark={b.url}
            title={`${b.title} · ${b.url}`}
            {...markProps(b.url)}
          >
            {fav(b.url)}
            <span className="t">{b.title}</span>
          </button>
        ))}
      </div>
      <div className="sub2 bdlg-status">
        <span data-b-status="" className={status.bad ? 'is-bad' : undefined}>
          {status.text}
        </span>
        <span className="bdlg-hud" data-b-hud="" hidden={!hud}>
          {hud ? hudText : ''}
        </span>
      </div>
      <button
        className="bdlg-pill"
        type="button"
        data-b-full-exit=""
        aria-label="Sair da tela cheia"
        title="Sair da tela cheia"
        onClick={exitFull}
      >
        <V2Icon name="shrink" />
        <span>Sair da tela cheia</span>
      </button>
      <div className="bdlg-hotzone" data-b-hotzone="" aria-hidden="true" />
      <div className={`bdlg-stage${dev.on ? ' has-dev' : ''}`} data-b-stage="" data-mode={shown}>
        <div ref={viewBox} className="bdlg-view" data-b-view="">
          <canvas ref={canvas} data-b-img="" role="img" aria-label="Browser do hub" />
          <textarea
            ref={kbd}
            className="bdlg-kbd"
            data-b-kbd=""
            autoComplete="off"
            autoCapitalize="off"
            aria-label="Teclado"
            onInput={(e) => {
              const field = e.currentTarget
              if (field.value) send({ t: 'text', text: field.value.slice(0, 4000) })
              field.value = ''
            }}
            onPaste={(e) => {
              e.preventDefault()
              const pasted = e.clipboardData.getData('text').slice(0, 4000)
              if (pasted) send({ t: 'text', text: pasted })
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
                e.preventDefault()
                key('a', 'KeyA', modifiersOf(e))
                return
              }
              if (B_KEYS.has(e.key)) {
                e.preventDefault()
                key(e.key, e.code, modifiersOf(e))
              }
            }}
          />
        </div>
        <aside className="bdev" data-b-devpanel="" hidden={!dev.on} aria-label="DevTools">
          <div className="bdev-head">
            <button
              type="button"
              className="bdev-tab"
              data-b-devtab="console"
              aria-pressed={dev.tab === 'console'}
              onClick={() => pickTab('console')}
            >
              Console
            </button>
            <button
              type="button"
              className="bdev-tab"
              data-b-devtab="net"
              aria-pressed={dev.tab === 'net'}
              onClick={() => pickTab('net')}
            >
              Rede
            </button>
            <button
              type="button"
              className="bdev-tab"
              data-b-devtab="elements"
              aria-pressed={dev.tab === 'elements'}
              onClick={() => pickTab('elements')}
            >
              Elementos
            </button>
            <span className="bdev-grow" />
            <button
              type="button"
              className="bdev-tab"
              data-b-devclear=""
              aria-label={dev.tab === 'elements' ? 'Atualizar' : 'Limpar'}
              onClick={() => {
                if (dev.tab === 'elements') {
                  setDev((d) => ({ ...d, elements: null }))
                  send({ t: 'dt_elements' })
                } else setDev((d) => ({ ...d, console: [], net: new Map(), open: new Set() }))
              }}
            >
              {dev.tab === 'elements' ? 'Atualizar' : 'Limpar'}
            </button>
            <button
              type="button"
              className="iconbtn"
              data-b-devclose=""
              aria-label="Fechar DevTools"
              title="Fechar DevTools"
              onClick={() => setDevOn(false)}
            >
              <V2Icon name="close" />
            </button>
          </div>
          <div ref={devList} className="bdev-body" data-b-devlist="" role="log" aria-live="off">
            {dev.on ? devRows() : null}
          </div>
          <form className="bdev-eval" data-b-deveval="" onSubmit={evalSubmit}>
            <span aria-hidden="true">&gt;</span>
            <input
              className="dlg-input"
              data-b-devinput=""
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="Executar JavaScript na página"
              aria-label="Executar JavaScript na página"
            />
          </form>
        </aside>
        <div className="bempty" data-b-empty="">
          {shown === 'live' ? null : empty()}
        </div>
      </div>
      {markMenu ? (
        <div
          className="bmenu"
          data-b-menu={markMenu.url}
          role="menu"
          style={{ left: markMenu.left, top: markMenu.top }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const item = bookmarks.value.find((b) => b.url === markMenu.url)
              setMarkMenu(null)
              const title = item ? prompt('Novo nome do favorito:', item.title) : null
              if (item && title?.trim()) {
                bookmarks.set(bookmarks.value.map((b) => (b === item ? { ...b, title: title.trim() } : b)))
              }
            }}
          >
            <V2Icon name="pencil" /> Renomear
          </button>
          <button
            type="button"
            role="menuitem"
            className="bad"
            onClick={() => {
              bookmarks.set(bookmarks.value.filter((b) => b.url !== markMenu.url))
              setMarkMenu(null)
              toast({ text: 'Removido dos favoritos.', tone: 'ok' })
            }}
          >
            <V2Icon name="trash" /> Remover
          </button>
        </div>
      ) : null}
    </div>
  )
}
