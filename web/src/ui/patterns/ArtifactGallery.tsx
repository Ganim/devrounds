import { type ReactNode, useState } from 'react'
import { Icon, type IconName } from '../icons.tsx'
import { Badge } from '../primitives/Badge.tsx'
import { Dialog } from '../primitives/Dialog.tsx'
import { IconButton } from '../primitives/IconButton.tsx'
import '../primitives/Button.css'
import './ArtifactGallery.css'

/** One artifact as the gallery shows it; `src` is where its bytes load (the browser sends the session cookie). */
export type GalleryItem = {
  id: string
  name: string
  kind: string
  contentType: string
  src: string
  // Muted words under the name: the run, the size, the expiry.
  caption?: ReactNode
  // A badge after the kind, e.g. `unlisted`.
  flag?: string
}

const isImage = (item: GalleryItem) => item.contentType.startsWith('image/')
const isVideo = (item: GalleryItem) => item.contentType.startsWith('video/')
const iconOf = (item: GalleryItem): IconName => (isVideo(item) ? 'video' : 'file')

/**
 * A horizontal strip of artifact tiles; a click opens the viewer, which steps through the strip. Images show as
 * thumbnails scaled by CSS (no thumbnails are stored), videos play in the viewer, and anything else (a trace, a HAR,
 * a diff) is a tile with a download, since only the tool that made it can read it.
 */
export function ArtifactGallery({ items, label }: { items: GalleryItem[]; label: string }) {
  const [open, setOpen] = useState<number | null>(null)
  const shown = open === null ? undefined : items[open]
  const step = (by: number) => setOpen((at) => (at === null ? at : (at + by + items.length) % items.length))
  return (
    <>
      <ul className="dr-gallery" aria-label={label}>
        {items.map((item, index) => (
          <li key={item.id} className="dr-gallery__item">
            <button type="button" className="dr-gallery__tile" onClick={() => setOpen(index)} title={item.name}>
              <span className="dr-gallery__thumb">
                {isImage(item) ? (
                  <img src={item.src} alt="" loading="lazy" decoding="async" />
                ) : (
                  <Icon name={iconOf(item)} className="dr-gallery__icon" />
                )}
              </span>
              <span className="dr-gallery__name">{item.name}</span>
              <span className="dr-gallery__tags">
                <Badge>{item.kind}</Badge>
                {item.flag ? <Badge tone="warn">{item.flag}</Badge> : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <Dialog
        open={shown !== undefined}
        onClose={() => setOpen(null)}
        title={shown?.name ?? ''}
        subtitle={shown?.caption}
        wide
        actions={
          shown ? (
            <>
              {items.length > 1 ? (
                <>
                  <IconButton icon="chevron-left" label="Previous artifact" size="sm" onClick={() => step(-1)} />
                  <IconButton icon="chevron-right" label="Next artifact" size="sm" onClick={() => step(1)} />
                </>
              ) : null}
              <a className="dr-btn dr-btn--sm" href={shown.src} download={shown.name}>
                <Icon name="download" />
                Download
              </a>
            </>
          ) : null
        }
      >
        {shown ? (
          <div className="dr-gallery__view">
            {isImage(shown) ? (
              <img src={shown.src} alt={shown.name} />
            ) : isVideo(shown) ? (
              // A screen recording has no captions; the empty track is there for players that expect one.
              <video src={shown.src} controls preload="metadata">
                <track kind="captions" />
              </video>
            ) : (
              <div className="dr-gallery__file">
                <Icon name={iconOf(shown)} className="dr-gallery__icon" />
                <span>
                  {shown.kind} · {shown.contentType}
                </span>
              </div>
            )}
          </div>
        ) : null}
      </Dialog>
    </>
  )
}
