import { type ReactNode, useEffect, useRef } from 'react'
import { V2Icon } from '../../ui/v2/svg.tsx'

/**
 * The detail of an Execução item (a gate, a lote) as a V2 modal: cx-env's `dlg` with its head, a body that scrolls on
 * its own and the actions. It is open while the hash names the item (`#execucao/gates/<id>`), so Back closes it and the
 * detail is a link; closing goes to `closeHref`, the tab's list with its filters.
 */
export function ExecDialog(props: {
  title: ReactNode
  sub?: ReactNode
  closeHref: string
  actions?: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dlg = ref.current
    if (dlg && !dlg.open) dlg.showModal()
  }, [])
  const close = () => {
    location.hash = props.closeHref
  }
  return (
    <dialog
      ref={ref}
      className="dlg sl-wide ex-dlg"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      onKeyDown={(e) => {
        // The dialog's own cancel closes it; the shell's Esc layer under it stays as it is.
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <div className="dlg-form">
        <div className="dlg-head">
          <div className="ex-grow">
            <h3>{props.title}</h3>
            {props.sub ? <div className="sub2">{props.sub}</div> : null}
          </div>
          <button type="button" className="iconbtn" title="Fechar" aria-label="Fechar" onClick={close}>
            <V2Icon name="close" />
          </button>
        </div>
        <div className="ex-body">{props.children}</div>
        <div className="dlg-actions">
          {props.actions}
          <button type="button" className="btn" onClick={close}>
            Fechar
          </button>
        </div>
      </div>
    </dialog>
  )
}
