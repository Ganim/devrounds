import { useEffect, useState } from 'react'
import { Viewer } from '../ui/index.ts'
import { htmlOf } from '../ui/v2/html.tsx'

// A pipe table in a message (ui/v2/md.ts) says "Abrir em tela cheia" on its frame (`data-expand`, cx-env page-v2.html
// document click handler). Messages are drawn in many screens, so one document listener serves them all and the
// full-screen viewer is mounted once, in the shell.

type Opened = { size: string; markup: string }

/** The table a click landed in, or null for a click on a link, a selection, or a table already in the viewer. */
export function expandableTable(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || target.closest('a') || target.closest('.dr-viewer')) return null
  const frame = target.closest<HTMLElement>('[data-expand]')
  if (!frame?.querySelector('table')) return null
  // Dragging over a cell to copy it is not a request to open the table.
  return window.getSelection()?.isCollapsed === false ? null : frame
}

function describe(table: HTMLElement): Opened {
  const rows = table.querySelectorAll('tbody tr').length
  const columns = table.querySelectorAll('thead th').length
  return {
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
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
  return opened ? (
    <Viewer open onClose={() => setOpened(null)} kind="Tabela" title={opened.size}>
      <div className="dr-viewer__table">{htmlOf(opened.markup)}</div>
    </Viewer>
  ) : null
}
