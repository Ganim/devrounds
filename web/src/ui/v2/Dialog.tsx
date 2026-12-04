import { type ReactNode, useEffect, useRef } from 'react'
import { V2Icon } from './svg.tsx'

/** cx-env's `dlg-head`: the title, its line under it, and the X; without `onClose` no X (a confirmation's head). */
export function V2DialogHead(props: { title: string; sub?: ReactNode; onClose?: () => void }) {
  return (
    <div className="dlg-head">
      <div style={{ flex: 1, minWidth: 0 }}>
        <h3>{props.title}</h3>
        {props.sub ? <div className="sub2">{props.sub}</div> : null}
      </div>
      {props.onClose ? (
        <button type="button" className="iconbtn" title="Fechar" data-dlg-cancel="" onClick={props.onClose}>
          <V2Icon name="close" />
        </button>
      ) : null}
    </div>
  )
}

/**
 * cx-env V2's dialog (page-v2.html @7d69dd2 `openDialog` + the `dlg-form` markup of openRename, openSectionForm and the
 * end-session confirm): a native modal <dialog class="dlg"> with a titled head, the body, and Cancelar + the action.
 * Esc, the X, Cancelar and a click on the backdrop all close it; the action button submits the form.
 * Without `action` it is a pick list (openModelPicker, openVoicePicker): no action row, a click on an option picks.
 */
export function V2Dialog(props: {
  open: boolean
  onClose: () => void
  title: string
  sub?: ReactNode
  /** A paragraph under the head (the end-session confirm's explanation). */
  note?: ReactNode
  children?: ReactNode
  action?: string
  /** The close button beside the action (cx-env's busy-agent dialog says "Esperar"). */
  cancel?: string
  danger?: boolean
  onSubmit?: (form: HTMLFormElement) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (props.open && !dlg.open) {
      dlg.showModal()
      const field = dlg.querySelector<HTMLInputElement>('input[name=name], .dlg-search')
      field?.focus()
      field?.select()
    } else if (!props.open && dlg.open) dlg.close()
  }, [props.open])
  return (
    <dialog
      ref={ref}
      className="dlg"
      onClose={props.onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      {props.open ? (
        <form
          method="dialog"
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault()
            props.onSubmit?.(e.currentTarget)
            props.onClose()
          }}
        >
          <V2DialogHead title={props.title} sub={props.sub} onClose={props.onClose} />
          {props.note ? (
            <div className="sub2" style={{ padding: '0 16px 12px' }}>
              {props.note}
            </div>
          ) : null}
          {props.children}
          {props.action === undefined ? null : (
            <div className="dlg-actions">
              <button type="button" className="btn" data-dlg-cancel="" onClick={props.onClose}>
                {props.cancel ?? 'Cancelar'}
              </button>
              <button type="submit" className={`btn ${props.danger ? 'danger' : 'cta'}`} value="save">
                {props.action}
              </button>
            </div>
          )}
        </form>
      ) : null}
    </dialog>
  )
}
