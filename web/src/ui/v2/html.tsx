import { createElement, Fragment, type ReactElement, type ReactNode } from 'react'

// V2 message markup (ui/v2/md.ts) as React elements, the way svg.tsx does for the glyphs: React would only take the
// string through dangerouslySetInnerHTML, which the lint bans. The input is md()'s output, whose text is escaped and
// whose links are http(s) only; parsing it with DOMParser runs no script, and only tags and attributes are copied.

const ATTR: Record<string, string> = {
  class: 'className',
  for: 'htmlFor',
  tabindex: 'tabIndex',
  colspan: 'colSpan',
  rowspan: 'rowSpan',
  readonly: 'readOnly',
  inputmode: 'inputMode',
  formnovalidate: 'formNoValidate',
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'fill-rule': 'fillRule',
  'clip-rule': 'clipRule',
  viewbox: 'viewBox',
}

const propOf = (name: string) => ATTR[name] ?? name
// Present-or-absent attributes: React drops `required=""`, so a present one becomes true.
const BOOLEAN = new Set(['required', 'disabled', 'readonly', 'formnovalidate', 'checked', 'hidden'])

function styleOf(css: string): Record<string, string> {
  return Object.fromEntries(
    css
      .split(';')
      .map((decl) => decl.split(':').map((part) => part.trim()))
      .filter(([prop, value]) => prop && value)
      // A custom property (`--dk-cols`) keeps its name: React sets it with setProperty.
      .map(([prop, value]) => [
        prop.startsWith('--') ? prop : prop.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()),
        value,
      ]),
  )
}

function toNode(node: Node, key: number, form: boolean): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const el = node as Element
  const props: Record<string, unknown> = { key }
  for (const attr of el.attributes) {
    if (attr.name.startsWith('on')) continue
    // An attribute with no value (`data-cp`, `data-expand`) stays present, as in the panel's DOM.
    props[propOf(attr.name)] = attr.name === 'style' ? styleOf(attr.value) : BOOLEAN.has(attr.name) ? true : attr.value
  }
  // A field's markup value is where it starts: React would make `value` controlled and the field read-only.
  const tag = el.tagName.toLowerCase()
  if ((tag === 'input' || tag === 'textarea') && 'value' in props) {
    props.defaultValue = props.value
    delete props.value
  }
  // A form drawn once (a dialog): its checkboxes and selects start where the markup says and are the person's after.
  // Markup redrawn from state (a selection) keeps `checked` controlled, so a new render moves it.
  if (form && tag === 'input' && 'checked' in props) {
    props.defaultChecked = props.checked
    delete props.checked
  }
  if (form && tag === 'option') delete props.selected
  if (form && tag === 'select') {
    const picked = el.querySelector('option[selected]') ?? el.querySelector('option')
    if (picked) props.defaultValue = picked.getAttribute('value') ?? picked.textContent
  }
  const children = [...el.childNodes].map((child, i) => toNode(child, i, form))
  return createElement(el.tagName.toLowerCase(), props, ...(children.length > 0 ? children : []))
}

/**
 * HTML markup as React elements (one fragment), parsed each call: callers memoize by the text they render. `form`
 * leaves every field uncontrolled (see toNode).
 */
export function htmlOf(markup: string, { form = false } = {}): ReactElement {
  const doc = new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html')
  return createElement(Fragment, null, ...[...doc.body.childNodes].map((node, i) => toNode(node, i, form)))
}
