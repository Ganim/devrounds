import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react'
import { rankMatches } from '../../lib/rank.ts'
import { cx } from '../cx.ts'
import { Icon } from '../icons.tsx'
import './Combobox.css'

export type ComboItem = { value: string; label: string; hint?: string; group?: string }

/** The id of option `index` of the ComboList `listId`, for the input's aria-activedescendant. */
export const comboOptionId = (listId: string, index: number) => `${listId}-option-${index}`

/**
 * A search box over a list (the model picker and the slash list). Typing ranks prefix matches first, then the rest
 * that contain the text (lib/rank.ts); ArrowUp/Down move, Enter picks, and the list keeps the active row in view.
 * Rendered inline: put it in a Dialog (model picker) or a Popover. A list driven by another input (the slash list,
 * filtered by the composer's text) uses ComboList alone.
 */
export function Combobox({
  items,
  onSelect,
  label,
  placeholder = 'Search...',
  selected,
  empty = 'No match',
  autoFocus = false,
}: {
  items: ComboItem[]
  onSelect: (value: string) => void
  label: string
  placeholder?: string
  selected?: string
  empty?: ReactNode
  autoFocus?: boolean
}) {
  const id = useId()
  const listId = `${id}-list`
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  // A picker opened on purpose is where the person types next. A frame later: inside a Dialog, the parent's effect runs
  // showModal after this one, and it moves focus to the first focusable (the close button).
  useEffect(() => {
    if (!autoFocus) return
    const frame = requestAnimationFrame(() => input.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [autoFocus])
  const shown = useMemo(() => rankMatches(items, query, (item) => `${item.label} ${item.value}`), [items, query])

  return (
    <div className="dr-combo">
      <div className="dr-combo__search">
        <Icon name="search" />
        <input
          ref={input}
          className="dr-combo__input"
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown.length > 0 ? comboOptionId(listId, active) : undefined}
          aria-autocomplete="list"
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const step = event.key === 'ArrowDown' ? 1 : -1
              setActive((at) => (shown.length === 0 ? 0 : (at + step + shown.length) % shown.length))
            } else if (event.key === 'Enter' && shown[active]) {
              event.preventDefault()
              onSelect(shown[active].value)
            }
          }}
        />
      </div>
      <ComboList
        id={listId}
        label={label}
        items={shown}
        active={active}
        onActive={setActive}
        onSelect={onSelect}
        selected={selected}
        empty={empty}
      />
    </div>
  )
}

/**
 * The option list of a combobox, already filtered and ranked by its owner, which also owns the keyboard: the input
 * that drives it points at `comboOptionId(id, active)`. Options are picked by pointer down, so that input keeps focus.
 */
export function ComboList({
  id,
  label,
  items,
  active,
  onActive,
  onSelect,
  selected,
  empty = 'No match',
}: {
  id: string
  label: string
  items: ComboItem[]
  active: number
  onActive: (index: number) => void
  onSelect: (value: string) => void
  selected?: string
  empty?: ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  // Keep the active row in view by scrolling the list only: scrollIntoView would also scroll the page.
  useEffect(() => {
    const box = list.current
    const row = document.getElementById(comboOptionId(id, active))
    if (!box || !row) return
    // The list is position: relative, so offsetTop is measured from it.
    const top = row.offsetTop
    if (top < box.scrollTop) box.scrollTop = top
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = top + row.offsetHeight - box.clientHeight
  }, [id, active])
  return (
    <div ref={list} id={id} className="dr-combo__list" role="listbox" aria-label={label}>
      {items.length === 0 ? <div className="dr-combo__empty">{empty}</div> : null}
      {items.map((item, i) => (
        <div
          key={item.value}
          id={comboOptionId(id, i)}
          role="option"
          tabIndex={-1}
          aria-selected={i === active}
          className={cx('dr-combo__option', i === active && 'is-active')}
          onPointerMove={() => onActive(i)}
          onPointerDown={(event) => {
            event.preventDefault()
            onSelect(item.value)
          }}
        >
          <span className="dr-combo__label">{item.label}</span>
          {item.hint ? <span className="dr-combo__hint">{item.hint}</span> : null}
          {item.value === selected ? <Icon name="check" className="dr-combo__tick" label="current" /> : null}
        </div>
      ))}
    </div>
  )
}
