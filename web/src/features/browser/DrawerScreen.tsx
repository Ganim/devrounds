import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react'
import {
  type DrawerConnection,
  type DrawerError,
  type DrawerPicture,
  type DrawerState,
  openDrawer,
} from '../../data/drawer.ts'
import { useMemberPref } from '../../data/resources.ts'
import type { Tone } from '../../lib/tones.ts'
import { Badge, Button, ErrorBox, IconButton, Input, Menu, Select, Spinner, Text, useToast } from '../../ui/index.ts'
import { addressOf, buttonOf, modifiersOf, pagePoint, VIEWPORTS, viewportOf } from './stage.ts'

type Status = { kind: 'connecting' } | { kind: 'live' } | { kind: 'closed'; reason: string | null }
type Bookmark = { url: string; title: string }

// The closes the drawer route answers (api/browser-routes.ts); docs/errors.md has the full words.
const CLOSED: Record<string, string> = {
  DR201: 'No such machine in this tenant.',
  DR358: 'The hub that served this drawer stopped.',
  DR359: 'The machine already runs as many drawer browsers as it allows.',
  DR402: "Refused: this page is not on the web view's own address.",
  DR453: 'Only a human member opens the browser drawer.',
  DR506: 'The drawer browser stopped.',
  disconnected: 'The connection dropped.',
}

// A touch that moves less than this is a tap; more scrolls the page.
const TAP_SLOP_PX = 8
const LINE_PX = 16

function shown(status: Status, loading: boolean): { tone: Tone; label: string; note: string | null } {
  if (status.kind === 'connecting') return { tone: 'neutral', label: 'connecting', note: null }
  if (status.kind === 'live')
    return loading ? { tone: 'info', label: 'loading', note: null } : { tone: 'ok', label: 'live', note: null }
  if (status.reason === null) return { tone: 'idle', label: 'taken over', note: 'This browser is open in another tab.' }
  return { tone: 'danger', label: status.reason, note: CLOSED[status.reason] ?? 'The drawer closed.' }
}

const narrow = () => globalThis.matchMedia?.('(max-width: 900px)').matches ?? false

/**
 * The drawer on `machine`, attached while mounted: an address bar, the picture of the page, and the person's pointer,
 * wheel and keys sent back to it. Unmounting detaches; the hub keeps the browser for the next visit.
 */
export function DrawerScreen({
  machine,
  logins,
  onReconnect,
}: {
  machine: string
  logins: string[]
  onReconnect: () => void
}) {
  const toast = useToast()
  const canvas = useRef<HTMLCanvasElement>(null)
  const connection = useRef<DrawerConnection | null>(null)
  // The page size of the last picture: the pointer maps to it.
  const page = useRef({ width: 0, height: 0 })
  const [status, setStatus] = useState<Status>({ kind: 'connecting' })
  const [state, setState] = useState<DrawerState>({ url: '', title: '', loading: false })
  const [typed, setTyped] = useState('')
  const [painted, setPainted] = useState(false)
  const [error, setError] = useState<DrawerError | null>(null)
  const [size, setSize] = useState(() => (narrow() ? 'phone' : 'desktop'))
  const [text, setText] = useState('')
  const bookmarks = useMemberPref<Bookmark[]>('browser.bookmarks', [])
  const editing = useRef(false)
  // Read by the socket's handlers, which live as long as the connection: the size it opens at, the toast to say with.
  const opening = useRef({ size, toast })
  opening.current = { size, toast }

  useEffect(() => {
    setStatus({ kind: 'connecting' })
    setPainted(false)
    let chain = Promise.resolve()
    const paint = async (picture: DrawerPicture) => {
      const target = canvas.current
      const context = target?.getContext('2d')
      if (!target || !context) return
      const bitmap = await createImageBitmap(picture.image)
      if (target.width !== picture.width) target.width = picture.width
      if (target.height !== picture.height) target.height = picture.height
      context.drawImage(bitmap, 0, 0, picture.width, picture.height)
      bitmap.close()
      page.current = { width: picture.width, height: picture.height }
      setPainted(true)
      connection.current?.send({ t: 'ack', seq: picture.seq })
    }
    const opened = openDrawer(machine, viewportOf(opening.current.size), null, {
      opened: () => setStatus({ kind: 'live' }),
      // In arrival order: a later picture never paints under an earlier one that decoded slower.
      picture: (picture) => {
        chain = chain.then(() => paint(picture)).catch(() => undefined)
      },
      state: (next) => {
        setState(next)
        if (!editing.current) setTyped(next.url === 'about:blank' ? '' : next.url)
        if (!next.loading) setError(null)
      },
      login: ({ name, filled }) =>
        opening.current.toast({
          text: `${name}: filled ${filled.join(', ') || 'nothing'}.`,
          tone: filled.length > 0 ? 'ok' : 'warn',
        }),
      error: setError,
      closed: (reason) => setStatus({ kind: 'closed', reason }),
    })
    connection.current = opened
    const onVisibility = () => opened.send({ t: 'visibility', visible: document.visibilityState === 'visible' })
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      opened.detach()
      connection.current = null
    }
    // The viewport changes by message on the open drawer, never by reopening it.
  }, [machine])

  const send = (message: Parameters<DrawerConnection['send']>[0]) => connection.current?.send(message)
  const pointAt = (clientX: number, clientY: number) => {
    const target = canvas.current
    return target ? pagePoint(clientX, clientY, target.getBoundingClientRect(), page.current) : null
  }

  // Wheel needs a non-passive listener to keep the outer page from scrolling too, which React's onWheel is not.
  useEffect(() => {
    const target = canvas.current
    if (!target) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const at = pointAt(e.clientX, e.clientY)
      if (!at) return
      const scale = e.deltaMode === 1 ? LINE_PX : 1
      send({ t: 'mouse', kind: 'wheel', ...at, dx: e.deltaX * scale, dy: e.deltaY * scale, modifiers: modifiersOf(e) })
    }
    target.addEventListener('wheel', onWheel, { passive: false })
    return () => target.removeEventListener('wheel', onWheel)
  })

  // A touch drags the page instead of pressing on it; a touch that barely moved is a tap.
  const touch = useRef<{ x: number; y: number; lastX: number; lastY: number } | null>(null)
  const moveFrame = useRef<number | null>(null)
  const lastMove = useRef<{ x: number; y: number; modifiers: number } | null>(null)

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus()
    e.currentTarget.setPointerCapture(e.pointerId)
    if (e.pointerType === 'touch') {
      touch.current = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY }
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (at) {
      const clicks = Math.min(3, Math.max(1, e.detail))
      send({ t: 'mouse', kind: 'down', ...at, button: buttonOf(e.button), clicks, modifiers: modifiersOf(e) })
    }
  }
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const held = touch.current
    if (e.pointerType === 'touch' && held) {
      const at = pointAt(held.x, held.y)
      if (at) send({ t: 'mouse', kind: 'wheel', ...at, dx: held.lastX - e.clientX, dy: held.lastY - e.clientY })
      held.lastX = e.clientX
      held.lastY = e.clientY
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (!at) return
    // One move per frame at most: a mouse reports far more often than the page repaints.
    lastMove.current = { ...at, modifiers: modifiersOf(e) }
    moveFrame.current ??= requestAnimationFrame(() => {
      moveFrame.current = null
      if (lastMove.current) send({ t: 'mouse', kind: 'move', ...lastMove.current })
    })
  }
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const held = touch.current
    touch.current = null
    if (e.pointerType === 'touch' && held) {
      if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > TAP_SLOP_PX) return
      const at = pointAt(held.x, held.y)
      if (!at) return
      send({ t: 'mouse', kind: 'down', ...at, button: 'left', clicks: 1 })
      send({ t: 'mouse', kind: 'up', ...at, button: 'left', clicks: 1 })
      return
    }
    const at = pointAt(e.clientX, e.clientY)
    if (at) send({ t: 'mouse', kind: 'up', ...at, button: buttonOf(e.button), clicks: 1, modifiers: modifiersOf(e) })
  }
  const onKey = (kind: 'down' | 'up') => (e: KeyboardEvent<HTMLCanvasElement>) => {
    // Paste goes as text (onPaste); the shortcut itself stays in this browser.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return
    e.preventDefault()
    if (e.key.length > 32 || e.code.length > 32) return
    send({ t: 'key', kind, key: e.key, code: e.code, modifiers: modifiersOf(e) })
  }

  const go = (address: string) => {
    const url = addressOf(address)
    setTyped(url === 'about:blank' ? '' : url)
    setError(null)
    send({ t: 'navigate', url })
  }
  const changeSize = (value: string) => {
    setSize(value)
    send({ t: 'viewport', viewport: viewportOf(value) })
  }
  const marked = bookmarks.value.some((b) => b.url === state.url)
  const toggleMark = () => {
    if (!/^https?:/.test(state.url)) return
    bookmarks.set(
      marked
        ? bookmarks.value.filter((b) => b.url !== state.url)
        : [...bookmarks.value, { url: state.url, title: state.title || state.url }],
    )
  }
  const typeText = () => {
    // An empty field presses Enter: a phone keyboard has no way to send one to the canvas.
    if (text === '') {
      send({ t: 'key', kind: 'down', key: 'Enter', code: 'Enter' })
      send({ t: 'key', kind: 'up', key: 'Enter', code: 'Enter' })
      return
    }
    send({ t: 'text', text })
    setText('')
  }

  const live = status.kind === 'live'
  const badge = shown(status, state.loading)
  return (
    <div className="br-drawer">
      <div className="br-drawer__address">
        <IconButton icon="arrow-left" label="Back" size="sm" disabled={!live} onClick={() => send({ t: 'back' })} />
        <IconButton
          icon="arrow-right"
          label="Forward"
          size="sm"
          disabled={!live}
          onClick={() => send({ t: 'forward' })}
        />
        <IconButton icon="rotate-cw" label="Reload" size="sm" disabled={!live} onClick={() => send({ t: 'reload' })} />
        <form
          className="br-drawer__url"
          onSubmit={(e) => {
            e.preventDefault()
            go(typed)
          }}
        >
          <Input
            aria-label="Address"
            value={typed}
            placeholder="Type an address"
            spellCheck={false}
            autoCapitalize="off"
            inputMode="url"
            disabled={!live}
            onFocus={() => {
              editing.current = true
            }}
            onBlur={() => {
              editing.current = false
            }}
            onChange={(e) => setTyped(e.target.value)}
          />
        </form>
        <IconButton
          icon="star"
          label={marked ? 'Remove the bookmark' : 'Bookmark this page'}
          size="sm"
          variant={marked ? 'primary' : 'default'}
          disabled={!live || !/^https?:/.test(state.url)}
          onClick={toggleMark}
        />
        <Menu
          label="Bookmarks"
          icon="bookmark"
          items={
            bookmarks.value.length === 0
              ? [{ key: '', label: 'No bookmarks yet', disabled: true }]
              : bookmarks.value.map((b) => ({ key: b.url, label: b.title }))
          }
          onSelect={(url) => url && go(url)}
        />
      </div>
      <div className="br-drawer__controls">
        <Badge tone={badge.tone} dot>
          {badge.label}
        </Badge>
        <span className="br-drawer__title">
          <Text as="span" muted small>
            {badge.note ?? state.title}
          </Text>
        </span>
        <div className="br-drawer__actions">
          <Select
            size="sm"
            aria-label="Window size"
            value={size}
            options={VIEWPORTS.map(({ value, label }) => ({ value, label }))}
            onChange={(e) => changeSize(e.target.value)}
          />
          {logins.length > 0 ? (
            <Select
              size="sm"
              aria-label="Apply a login"
              value=""
              disabled={!live}
              options={[
                { value: '', label: 'Apply a login…' },
                ...logins.map((name) => ({ value: name, label: name })),
              ]}
              onChange={(e) => e.target.value && send({ t: 'login', name: e.target.value })}
            />
          ) : null}
          {status.kind === 'closed' ? (
            <Button size="sm" icon="rotate-cw" onClick={onReconnect}>
              Reconnect
            </Button>
          ) : null}
        </div>
      </div>
      {error ? <ErrorBox error={{ code: error.code, message: error.text, hint: error.hint }} /> : null}
      <div className="br-drawer__stage">
        <canvas
          ref={canvas}
          className="br-drawer__canvas"
          width={viewportOf(size).width}
          height={viewportOf(size).height}
          tabIndex={0}
          aria-label={`Browser on ${machine}: ${state.title || 'no page'}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={onKey('down')}
          onKeyUp={onKey('up')}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData('text').slice(0, 4000)
            if (pasted) send({ t: 'text', text: pasted })
          }}
        />
        {!painted && status.kind !== 'closed' ? (
          <div className="br-drawer__wait">
            <Spinner label="Opening the browser..." showLabel />
          </div>
        ) : null}
      </div>
      <form
        className="br-drawer__type"
        onSubmit={(e) => {
          e.preventDefault()
          typeText()
        }}
      >
        <Input
          aria-label="Type into the page"
          value={text}
          placeholder="Type into the page (empty: Enter)"
          disabled={!live}
          onChange={(e) => setText(e.target.value.slice(0, 4000))}
        />
        <Button size="sm" type="submit" disabled={!live}>
          Send
        </Button>
      </form>
    </div>
  )
}
