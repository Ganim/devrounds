import { FitAddon } from '@xterm/addon-fit'
import { type ITheme, Terminal } from '@xterm/xterm'
import { useEffect, useRef } from 'react'
import { attachTerminal } from '../../data/terminal.ts'
import type { TerminalStatus } from './TerminalPanel.tsx'

// Loaded lazily by TerminalPanel.tsx (xterm.js is most of this chunk); xterm's stylesheet is imported there, so it
// lands in the entry's CSS.

// A resize drag fires the observer every frame; the pty gets the size once the drag settles.
const RESIZE_SETTLE_MS = 120

// xterm.js paints on a canvas and takes plain colors, so the theme tokens are read off the element (ui/tokens.css).
function themeOf(element: HTMLElement): ITheme {
  const style = getComputedStyle(element)
  const token = (name: string) => style.getPropertyValue(name).trim()
  return {
    background: token('--term-bg'),
    foreground: token('--term-text'),
    cursor: token('--term-cursor'),
    cursorAccent: token('--term-bg'),
    selectionBackground: token('--term-selection'),
  }
}

/** The xterm.js screen of session `sessionId`'s terminal, attached while mounted; unmounting detaches. */
export default function TerminalScreen({
  sessionId,
  onStatus,
}: {
  sessionId: string
  onStatus: (status: TerminalStatus) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const report = useRef(onStatus)
  report.current = onStatus

  useEffect(() => {
    const element = host.current
    if (!element) return
    const term = new Terminal({
      fontFamily: getComputedStyle(element).fontFamily,
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      // Read-only until the server says this member may type (`attached.canWrite`).
      disableStdin: true,
      theme: themeOf(element),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(element)
    fit.fit()
    report.current({ kind: 'connecting' })

    const connection = attachTerminal(
      sessionId,
      { cols: term.cols, rows: term.rows },
      {
        attached({ run, canWrite }) {
          term.options.disableStdin = !canWrite
          report.current({ kind: 'attached', run, canWrite })
          if (canWrite) term.focus()
        },
        // A snapshot follows: the host's buffered screen, on the first attach and after a relay reopens.
        reset: () => term.reset(),
        output: (data) => term.write(data),
        // Only a viewer that may not type is refused, and the page already shows it read-only.
        refused: () => {
          term.options.disableStdin = true
        },
        closed(reason) {
          term.options.disableStdin = true
          term.options.cursorBlink = false
          report.current({ kind: 'closed', reason })
        },
      },
    )

    const encoder = new TextEncoder()
    const typed = term.onData((text) => connection.type(encoder.encode(text)))
    // Mouse reports in the legacy encoding: one byte per character, not UTF-8.
    const binary = term.onBinary((text) => connection.type(Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff)))
    const resized = term.onResize((size) => connection.resize(size))
    let settle: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      clearTimeout(settle)
      settle = setTimeout(() => fit.fit(), RESIZE_SETTLE_MS)
    })
    observer.observe(element)
    // The theme toggle flips data-theme on <html>; the tokens change with it, the canvas does not.
    const themes = new MutationObserver(() => {
      term.options.theme = themeOf(element)
    })
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    return () => {
      clearTimeout(settle)
      observer.disconnect()
      themes.disconnect()
      typed.dispose()
      binary.dispose()
      resized.dispose()
      connection.detach()
      term.dispose()
    }
  }, [sessionId])

  return <div ref={host} className="term-screen__xterm" />
}
