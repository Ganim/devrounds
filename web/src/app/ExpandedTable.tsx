import { useEffect, useState } from 'react'
import { Viewer } from '../ui/index.ts'
import { htmlOf } from '../ui/v2/html.tsx'

// A pipe table in a message (ui/v2/md.ts) says "Abrir em tela cheia" on its frame (`data-expand`), and a pasted print
// (`.shots a`, `.bshots a`) opens full size, both in one viewer (cx-env page-v2.html `openViewer` and its document
// click handlers). Messages are drawn in many screens, so one document listener serves them all and the full-screen
// viewer is mounted once, in the shell.

type Opened = { kind: 'Tabela'; size: string; markup: string } | { kind: 'Imagem'; src: string }

/** The table a click landed in, or null for a click on a link, a selection, or a table already in the viewer. */
export function expandableTable(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || target.closest('a') || target.closest('.dr-viewer')) return null
  const frame = target.closest<HTMLElement>('[data-expand]')
  if (!frame?.querySelector('table')) return null
  // Dragging over a cell to copy it is not a request to open the table.
  return window.getSelection()?.isCollapsed === false ? null : frame
}

/** The link of a pasted print a plain click landed on, or null; ctrl, meta, shift or a middle click still opens a tab. */
export function pastedPrint(event: MouseEvent): HTMLAnchorElement | null {
  if (!(event.target instanceof Element) || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) {
    return null
  }
  const link = event.target.closest<HTMLAnchorElement>('.shots a, .bshots a')
  return link?.querySelector('img') ? link : null
}

function describe(table: HTMLElement): Opened {
  const rows = table.querySelectorAll('tbody tr').length
  const columns = table.querySelectorAll('thead th').length
  return {
    kind: 'Tabela',
    size: `${rows} ${rows === 1 ? 'linha' : 'linhas'} · ${columns} ${columns === 1 ? 'coluna' : 'colunas'}`,
    // The frame's table only: the viewer lays it out its own way, so the frame's scroll wrapper is left behind.
    markup: table.querySelector('table')?.outerHTML ?? '',
  }
}

export function ExpandedTable() {
  const [opened, setOpened] = useState<Opened | null>(null)
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const frame = expandableTable(event.target)
      if (frame) setOpened(describe(frame))
    }
    // Capture, as cx-env: the print opens before a bubble handler of the card under it can take the click.
    const onPrint = (event: MouseEvent) => {
      const link = pastedPrint(event)
      if (!link) return
      event.preventDefault()
      event.stopPropagation()
      setOpened({ kind: 'Imagem', src: link.href })
    }
    document.addEventListener('click', onClick)
    document.addEventListener('click', onPrint, true)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('click', onPrint, true)
    }
  }, [])
  if (!opened) return null
  return opened.kind === 'Tabela' ? (
    <Viewer open onClose={() => setOpened(null)} kind="Tabela" title={opened.size}>
      <div className="dr-viewer__table">{htmlOf(opened.markup)}</div>
    </Viewer>
  ) : (
    <Viewer open onClose={() => setOpened(null)} kind="Imagem" title="Print colado">
      <div className="dr-viewer__image">
        <img src={opened.src} alt="print colado" />
      </div>
    </Viewer>
  )
}
