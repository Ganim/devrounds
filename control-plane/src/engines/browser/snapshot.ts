// The page outline browser_snapshot answers with, ported from cx-env's hub (browser-snapshot.ts): what a model needs to
// act (interactive elements with a ref, headings, dialogs, visible text), capped, dropping the least useful lines first
// so the refs are the last to go. Two halves: collectNodes runs inside the page (the provider ships its source text,
// so it must stay self-contained), formatSnapshot runs in the hub and is pure.
//
// Password fields never show their value, only whether they are filled; nor do fields a site marks as a password or a
// one-time code (autocomplete), which a "show password" toggle turns into plain text inputs, nor fields the hub typed a
// login into. engine.ts redacts applied login values and cookies as a second fence: formatSnapshot takes its redactor
// and runs it on each full string before any clip, since a clipped secret would no longer match.

export type SnapshotNode = {
  /** `e<n>` for elements a tool can act on (also written to the element as REF_ATTRIBUTE), else null. */
  ref: string | null
  role: string
  name: string
  depth: number
  /** `disabled`, `checked`, `expanded`..., rendered as `[state]`. */
  states: string[]
  value?: string
  href?: string
  level?: number
}

export const DEFAULT_MAX_CHARS = 6000
export const MAX_ALLOWED_CHARS = 20_000
/** Marks the elements collectNodes numbered; a driver finds them again through it. */
export const REF_ATTRIBUTE = 'data-drref'
/** What a filled secret field shows instead of its value. */
export const MASK = '•••'
/** Marks a field the hub typed a login into (driver fillLogin); collectNodes masks it whatever its type. */
export const FILLED_ATTRIBUTE = 'data-drfilled'

/** Runs in the page. No references to anything outside this function: the provider ships its source text. */
export function collectNodes(): SnapshotNode[] {
  const refAttribute = 'data-drref'
  const mask = '•••'
  const maxNodes = 1500
  const interactiveRoles = new Set([
    'link',
    'button',
    'textbox',
    'checkbox',
    'radio',
    'combobox',
    'menuitem',
    'tab',
    'switch',
    'option',
    'searchbox',
    'slider',
    'spinbutton',
    'menuitemcheckbox',
    'menuitemradio',
    'treeitem',
    'clickable',
  ])
  const containerRoles = new Set(['dialog', 'alertdialog', 'navigation', 'main', 'form'])
  for (const old of document.querySelectorAll(`[${refAttribute}]`)) old.removeAttribute(refAttribute)

  // Whitespace flattened, nothing shortened to its display length here: the hub redacts the full text first and clips
  // after (formatSnapshot), so a secret is never cut into a prefix the redactor no longer matches. The cap only bounds
  // what one node can send; a cut at it lies far past every display limit, so the hub's clip drops it.
  const raw = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 4000)
  // A field whose value is a credential: a password input, one the site marks as a password or a one-time code, or
  // one the hub typed a login into (FILLED_ATTRIBUTE), whatever its type is now: a page can switch a password input
  // to text.
  const secretField = (el: Element): boolean => {
    if (!(el instanceof HTMLInputElement)) return false
    if (el.hasAttribute('data-drfilled')) return true
    if (el.type.toLowerCase() === 'password') return true
    const auto = (el.getAttribute('autocomplete') ?? '').toLowerCase()
    return auto.includes('password') || auto.includes('one-time-code')
  }
  const roleOf = (el: Element): string | null => {
    const explicit = el.getAttribute('role')?.split(/\s+/)[0]
    if (explicit) return explicit
    const tag = el.tagName.toLowerCase()
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : null
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'input') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase()
      if (type === 'hidden') return null
      if (type === 'checkbox' || type === 'radio') return type
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'img') return el.getAttribute('alt') ? 'img' : null
    if (tag === 'dialog') return 'dialog'
    if (tag === 'nav') return 'navigation'
    if (tag === 'main') return 'main'
    if (tag === 'form') return 'form'
    if ((el as HTMLElement).isContentEditable && el.getAttribute('contenteditable') !== null) return 'textbox'
    return null
  }
  const nameOf = (el: Element, role: string): string => {
    const label = el.getAttribute('aria-label')
    if (label) return raw(label)
    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
      if (text.trim()) return raw(text)
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      const labels = el.labels ? [...el.labels].map((l) => l.textContent ?? '').join(' ') : ''
      if (labels.trim()) return raw(labels)
      if (el instanceof HTMLInputElement && role === 'button' && el.value) return raw(el.value)
      const placeholder = el.getAttribute('placeholder')
      if (placeholder) return raw(placeholder)
      // Never the value of a text field as its name: the value is the field's content, shown masked where secret.
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return raw(el.title ?? '')
    }
    if (el instanceof HTMLImageElement) return raw(el.alt)
    const text = raw(el.textContent ?? '')
    return text || raw(el.getAttribute('title') ?? '')
  }
  const visible = (el: Element): boolean => {
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const style = getComputedStyle(el)
    return style.visibility !== 'hidden' && style.opacity !== '0'
  }

  const out: SnapshotNode[] = []
  let counter = 0
  const walk = (el: Element, depth: number): void => {
    if (out.length >= maxNodes) return
    const tag = el.tagName.toLowerCase()
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'svg') return
    if (el.getAttribute('aria-hidden') === 'true' || (el as HTMLElement).hidden) return
    const style = getComputedStyle(el)
    if (style.display === 'none') return

    let role = roleOf(el)
    // A pointer cursor on the outermost element of a clickable region is the best signal a div is a button.
    if (
      role === null &&
      style.cursor === 'pointer' &&
      el.parentElement !== null &&
      getComputedStyle(el.parentElement).cursor !== 'pointer' &&
      visible(el)
    )
      role = 'clickable'

    if (role !== null && interactiveRoles.has(role)) {
      if (visible(el) || role === 'checkbox' || role === 'radio') {
        counter += 1
        const ref = `e${counter}`
        el.setAttribute(refAttribute, ref)
        const states: string[] = []
        const input = el as HTMLInputElement
        if (input.disabled || el.getAttribute('aria-disabled') === 'true') states.push('disabled')
        if (input.checked || el.getAttribute('aria-checked') === 'true') states.push('checked')
        const expanded = el.getAttribute('aria-expanded')
        if (expanded) states.push(expanded === 'true' ? 'expanded' : 'collapsed')
        if (el.getAttribute('aria-selected') === 'true') states.push('selected')
        const node: SnapshotNode = { ref, role, name: nameOf(el, role), depth, states }
        if (role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton') {
          const current = input.value ?? ''
          const value = secretField(el) ? (current ? mask : '') : current
          if (value) node.value = raw(value)
        }
        if (role === 'link') node.href = raw((el as HTMLAnchorElement).getAttribute('href') ?? '')
        out.push(node)
      }
      return // the accessible name already carries the subtree's text
    }
    if (role === 'heading') {
      if (visible(el))
        out.push({ ref: null, role, name: nameOf(el, role), depth, states: [], level: Number(tag.slice(1)) || 2 })
      return
    }
    if (role === 'img') {
      if (visible(el)) out.push({ ref: null, role, name: nameOf(el, role), depth, states: [] })
      return
    }
    let childDepth = depth
    if (role !== null && containerRoles.has(role)) {
      out.push({ ref: null, role, name: nameOf(el, role), depth, states: [] })
      childDepth = Math.min(depth + 1, 6)
    } else {
      let own = ''
      for (const child of el.childNodes) if (child.nodeType === Node.TEXT_NODE) own += child.textContent ?? ''
      const text = raw(own)
      if (text.length > 1 && visible(el)) out.push({ ref: null, role: 'text', name: text, depth, states: [] })
    }
    for (const child of el.children) walk(child, childDepth)
  }
  if (document.body !== null) walk(document.body, 0)
  return out
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

// Display limits, applied only after redaction (shownNode).
const NAME_CHARS = 100
const CONTAINER_NAME_CHARS = 60
const TEXT_CHARS = 160
const VALUE_CHARS = 60
const HREF_CHARS = 80
// collectNodes' containerRoles, which it cannot import.
const CONTAINER_ROLES = new Set(['dialog', 'alertdialog', 'navigation', 'main', 'form'])

/** `node` as shown: each string redacted in full first, then clipped, so a cut never leaves part of a secret. */
function shownNode(node: SnapshotNode, redact: (text: string) => string): SnapshotNode {
  const nameChars =
    node.role === 'text' ? TEXT_CHARS : CONTAINER_ROLES.has(node.role) ? CONTAINER_NAME_CHARS : NAME_CHARS
  return {
    ...node,
    name: clip(redact(node.name), nameChars),
    ...(node.value === undefined ? {} : { value: clip(redact(node.value), VALUE_CHARS) }),
    ...(node.href === undefined ? {} : { href: clip(redact(node.href), HREF_CHARS) }),
  }
}

function lineOf(node: SnapshotNode): string {
  const indent = '  '.repeat(node.depth)
  const name = node.name === '' ? '' : ` "${node.name.replace(/"/g, "'")}"`
  const level = node.level === undefined ? '' : ` [level=${node.level}]`
  const ref = node.ref === null ? '' : ` [ref=${node.ref}]`
  const states = node.states.map((s) => ` [${s}]`).join('')
  const value = node.value === undefined ? '' : ` value="${node.value.replace(/"/g, "'")}"`
  const href = node.href === undefined || node.href === '' ? '' : ` -> ${node.href}`
  return `${indent}- ${node.role}${name}${level}${ref}${states}${value}${href}`
}

/** Lower number = kept longer when the outline does not fit: clickable first, structure next, plain text last. */
function priority(node: SnapshotNode): number {
  if (node.ref !== null) return 0
  return node.role === 'text' ? 2 : 1
}

export type FormattedSnapshot = { text: string; omitted: number }

/**
 * The nodes as an indented outline of at most `maxChars` characters (plus a one-line trailer when something was
 * dropped). Whole lines are dropped by priority, later lines first within one; the survivors keep document order.
 */
export function formatSnapshot(
  nodes: SnapshotNode[],
  maxChars: number = DEFAULT_MAX_CHARS,
  redact: (text: string) => string = (text) => text,
): FormattedSnapshot {
  const cap = Math.min(Math.max(maxChars, 500), MAX_ALLOWED_CHARS)
  const lines = nodes.map((node) => lineOf(shownNode(node, redact)))
  const total = lines.reduce((sum, l) => sum + l.length + 1, 0)
  if (total <= cap) return { text: lines.join('\n'), omitted: 0 }

  const trailerBudget = 90
  let budget = cap - trailerBudget
  const keep = new Set<number>()
  for (const level of [0, 1, 2]) {
    for (let i = 0; i < nodes.length; i += 1) {
      if (priority(nodes[i]) !== level) continue
      const cost = lines[i].length + 1
      if (cost > budget) {
        // A group stops at its first line that does not fit; a lower-priority group never jumps ahead of it.
        budget = -1
        break
      }
      keep.add(i)
      budget -= cost
    }
    if (budget < 0) break
  }
  const kept = lines.filter((_, i) => keep.has(i))
  const omitted = nodes.length - kept.length
  kept.push(`- … ${omitted} more line${omitted === 1 ? '' : 's'} omitted (size cap); scroll or navigate to see them`)
  return { text: kept.join('\n'), omitted }
}
