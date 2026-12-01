import { type KeyboardEvent, type ReactNode, type RefObject, useLayoutEffect, useRef } from 'react'
import { IconButton } from '../primitives/IconButton.tsx'
import './ComposerShell.css'

const coarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

/**
 * The message box under a thread: a growing textarea, an attach button, a round send button, a slot above it for
 * suggestions (the slash list), and optional `status` and `tools` slots (the voice recorder's line and its mic). Enter rules follow cx-env: on a keyboard, Enter sends and Shift+Enter breaks the line;
 * on touch, Enter breaks the line and Ctrl/Cmd+Enter sends, because a phone keyboard has no Shift+Enter habit.
 * The caller owns the text (drafts per session live in its state).
 *
 * With `suggestions` driven by the text (the slash list, a ComboList), `onKeyDown` sees each key first and takes the
 * ones it uses (arrows, Enter, Tab, Esc) with preventDefault; `listbox` names that list and its active option, so the
 * textarea reads as its combobox.
 */
export function ComposerShell({
  value,
  onChange,
  onSend,
  onAttach,
  onKeyDown,
  placeholder = 'Message',
  disabled = false,
  suggestions,
  listbox,
  label = 'Message',
  status,
  tools,
  inputRef,
}: {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  onAttach?: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  placeholder?: string
  disabled?: boolean
  suggestions?: ReactNode
  listbox?: { id: string; active: string | undefined }
  label?: string
  // A line above the field that belongs to the message being written (the voice recorder's state).
  status?: ReactNode
  // Buttons between the field and send (the mic).
  tools?: ReactNode
  // The caller's handle on the field, to focus it after putting text in.
  inputRef?: RefObject<HTMLTextAreaElement | null>
}) {
  const own = useRef<HTMLTextAreaElement>(null)
  const box = inputRef ?? own
  // Grow with the text up to the CSS max-height, then scroll. Runs after every render: the height follows the DOM.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  })
  const canSend = !disabled && value.trim() !== ''
  return (
    <div className="dr-composer">
      {suggestions ? <div className="dr-composer__suggestions">{suggestions}</div> : null}
      {status}
      <div className="dr-composer__row">
        {onAttach ? (
          <IconButton icon="paperclip" label="Attach" variant="ghost" disabled={disabled} onClick={onAttach} />
        ) : null}
        <textarea
          ref={box}
          className="dr-composer__input"
          rows={1}
          aria-label={label}
          {...(listbox
            ? {
                role: 'combobox',
                'aria-expanded': true,
                'aria-controls': listbox.id,
                'aria-activedescendant': listbox.active,
                'aria-autocomplete': 'list' as const,
              }
            : {})}
          placeholder={placeholder}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            onKeyDown?.(event)
            if (event.defaultPrevented) return
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            const send = coarsePointer() ? event.ctrlKey || event.metaKey : !event.shiftKey
            if (!send) return
            event.preventDefault()
            if (canSend) onSend()
          }}
        />
        {tools}
        <IconButton icon="arrow-up" label="Send" variant="primary" disabled={!canSend} onClick={onSend} />
      </div>
    </div>
  )
}
