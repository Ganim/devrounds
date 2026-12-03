import { type KeyboardEvent, useEffect, useState } from 'react'

// A number edited in place inside a Configurações card (P5 IA spec §4: "inline fields that save on blur"): no form,
// no Save button. It saves when it loses focus or on Enter, only if the value changed and reads as a valid number;
// Escape puts the saved value back. Empty means "no limit" when `optional`, so a cap is removed by clearing it.

type Props = {
  value: number | null
  /** Saves the parsed value; a rejected promise puts the saved value back. */
  onSave: (next: number | null) => Promise<unknown>
  label: string
  optional?: boolean
  /** Whole numbers only (a priority, a cap of runs or tokens); otherwise up to two decimals (dollars). */
  integer?: boolean
  min?: number
  placeholder?: string
  disabled?: boolean
}

const text = (n: number | null) => (n === null ? '' : String(n).replace('.', ','))

/** The typed text as a number, null for empty (when allowed), or 'bad'. A comma reads as the decimal point. */
export function parseInlineNumber(
  raw: string,
  { optional, integer, min }: Pick<Props, 'optional' | 'integer' | 'min'>,
): number | null | 'bad' {
  const t = raw.trim().replace(',', '.')
  if (t === '') return optional ? null : 'bad'
  const n = Number(t)
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || (min !== undefined && n < min)) return 'bad'
  return n
}

export function InlineNumber({ value, onSave, label, optional, integer, min, placeholder, disabled }: Props) {
  const [draft, setDraft] = useState(text(value))
  const [saving, setSaving] = useState(false)
  // A live update from elsewhere replaces the field unless the person is typing in it.
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    if (!focused && !saving) setDraft(text(value))
  }, [value, focused, saving])
  const parsed = parseInlineNumber(draft, { optional, integer, min })
  const commit = () => {
    setFocused(false)
    if (parsed === 'bad') {
      setDraft(text(value))
      return
    }
    if (parsed === value) return
    setSaving(true)
    onSave(parsed).then(
      () => setSaving(false),
      () => {
        setSaving(false)
        setDraft(text(value))
      },
    )
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') e.currentTarget.blur()
    if (e.key === 'Escape') {
      setDraft(text(value))
      e.stopPropagation()
      requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.blur())
    }
  }
  return (
    <input
      className="cfgc-num"
      inputMode={integer ? 'numeric' : 'decimal'}
      aria-label={label}
      aria-invalid={parsed === 'bad'}
      placeholder={placeholder}
      value={draft}
      disabled={disabled || saving}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={onKey}
    />
  )
}
