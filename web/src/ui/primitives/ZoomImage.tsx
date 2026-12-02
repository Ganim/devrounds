import { useCallback, useState } from 'react'
import { Viewer } from './Viewer.tsx'

/**
 * A picture that opens in the full-screen viewer on a plain click (cx-env: a pasted print opens in the viewer). It
 * stays a link to the file, so Ctrl, Shift or middle click still open it in a tab.
 */
export function ZoomImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return (
    <>
      <a
        href={src}
        target="_blank"
        rel="noreferrer"
        title="Open full screen"
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return
          event.preventDefault()
          setOpen(true)
        }}
      >
        <img className={className} src={src} alt={alt} loading="lazy" />
      </a>
      {open ? (
        <Viewer open onClose={close} kind="Image" title={alt}>
          <div className="dr-viewer__image">
            <img src={src} alt={alt} />
          </div>
        </Viewer>
      ) : null}
    </>
  )
}
