import { type ReactNode, type SyntheticEvent, useEffect, useRef } from 'react'
import { IconButton } from './IconButton.tsx'
import './Viewer.css'

/**
 * The full-screen viewer (cx-env `openViewer`): a wide table or a picture, larger than the card it sits in. A modal
 * `<dialog>` opened last, so it stacks above any dialog it was opened from, and Esc or the close button shut only it
 * (cx-env: Esc closes the topmost layer). Following a link inside it closes it, since the page behind changed.
 */
export function Viewer({
  open,
  onClose,
  kind,
  title,
  children,
}: {
  open: boolean
  onClose: () => void
  // The small caps word over the title: "Table", "Image".
  kind: string
  title: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
      // Focus the content, not the close button (showModal's default): arrows and PgDn then scroll the table.
      dialog.querySelector<HTMLElement>('.dr-viewer__body')?.focus()
    }
    if (!open && dialog.open) dialog.close()
  }, [open])
  useEffect(() => {
    if (!open) return
    addEventListener('hashchange', onClose)
    return () => removeEventListener('hashchange', onClose)
  }, [open, onClose])
  // React replays a dialog's close and key events up its component tree: a viewer opened from inside another dialog
  // would close that one too, and the shell's Esc layer (app/layers.ts) would close the panel under it.
  const stop = (event: SyntheticEvent) => event.stopPropagation()
  return (
    <dialog
      ref={ref}
      className="dr-viewer"
      aria-label={title}
      onClose={(event) => {
        stop(event)
        onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') stop(event)
      }}
      onPointerDown={(event) => {
        stop(event)
        // The dialog box itself is only hit outside the inner frame, i.e. on the backdrop.
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {open ? (
        <div className="dr-viewer__frame">
          <header className="dr-viewer__head">
            <div className="dr-viewer__titles">
              <div className="dr-viewer__kind">{kind}</div>
              <h2>{title}</h2>
            </div>
            <IconButton icon="x" label="Close (Esc)" variant="ghost" onClick={onClose} />
          </header>
          <div className="dr-viewer__body" tabIndex={-1}>
            {children}
          </div>
        </div>
      ) : null}
    </dialog>
  )
}
