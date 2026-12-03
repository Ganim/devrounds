import type { ReactNode } from 'react'
import './settings-rows.css'

// The rows of a Configurações section (P5-T68): what is set on the left in plain words, the control on the right, and
// the change saved the moment it happens, so no section has a form or a Salvar button. Built on the V2 card
// (.slcard.glass) and its hairline; a phone stacks the control under its label.

/** A section's cards, one under the other: the modal's column is too narrow for the screen's two-card grid. */
export function SettingsStack({ children }: { children: ReactNode }) {
  return <div className="cfs">{children}</div>
}

export function SettingRows({ children }: { children: ReactNode }) {
  return <div className="cfr">{children}</div>
}

type RowProps = {
  label: ReactNode
  hint?: ReactNode
  /** The control's id, so a click on the label focuses it. */
  htmlFor?: string
  /** The control takes the full width under the label (a list, a multi-line field). */
  wide?: boolean
  /** Keeps the control beside the label on a phone too (a switch, a small button). */
  inline?: boolean
  children?: ReactNode
}

export function SettingRow({ label, hint, htmlFor, wide, inline, children }: RowProps) {
  return (
    <div className={`cfr-row${wide ? ' wide' : ''}${inline ? ' inline' : ''}`}>
      <div className="cfr-text">
        {htmlFor ? (
          <label className="cfr-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <div className="cfr-label">{label}</div>
        )}
        {hint ? <div className="cfr-hint">{hint}</div> : null}
      </div>
      {children ? <div className="cfr-ctl">{children}</div> : null}
    </div>
  )
}

/** cx-env's `.sw` switch: one click turns it, the caller saves and toasts. */
export function Switch({
  on,
  label,
  disabled,
  onChange,
}: {
  on: boolean
  label: string
  disabled?: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <button
      type="button"
      className="sw"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
    />
  )
}
