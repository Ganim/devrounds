import './Checkbox.css'

/**
 * A native checkbox drawn in the theme, for picking items (the work board's bulk selection). `label` is said to a
 * screen reader and shown only when `shown` is set, since a card already says what it is.
 */
export function Checkbox({
  checked,
  onChange,
  label,
  shown = false,
  disabled = false,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  shown?: boolean
  disabled?: boolean
}) {
  return (
    <label className="dr-check">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={shown ? undefined : label}
        onChange={(event) => onChange(event.target.checked)}
      />
      {shown ? <span>{label}</span> : null}
    </label>
  )
}
