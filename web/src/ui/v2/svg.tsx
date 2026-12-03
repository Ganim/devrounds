import { createElement, type ReactElement } from 'react'
import { V2_ICONS, type V2IconName } from './icons.ts'

// The V2 glyphs are markup strings copied from cx-env. React would only take them through dangerouslySetInnerHTML,
// which the lint bans, so each one is parsed once into elements: same tags, same attributes, so the DOM (and the
// pixels) match the panel's. Only the browser renders these; the strings are trusted constants, never user input.

const cache = new Map<string, ReactElement>()

const propName = (attr: string): string =>
  attr === 'class' ? 'className' : attr.replace(/[-:]([a-z])/g, (_, c: string) => c.toUpperCase())

/** `a:b;c-d:e` as React's style object. */
function styleOf(css: string): Record<string, string> {
  return Object.fromEntries(
    css
      .split(';')
      .map((decl) => decl.split(':').map((part) => part.trim()))
      .filter(([prop, value]) => prop && value)
      .map(([prop, value]) => [propName(prop), value]),
  )
}

function toElement(node: Element, key?: number): ReactElement {
  const props: Record<string, unknown> = key === undefined ? {} : { key }
  for (const attr of node.attributes)
    props[propName(attr.name)] = attr.name === 'style' ? styleOf(attr.value) : attr.value
  return createElement(node.tagName, props, ...[...node.children].map((child, i) => toElement(child, i)))
}

/** An SVG markup string as React elements, parsed once per string. */
export function svgOf(markup: string): ReactElement {
  let element = cache.get(markup)
  if (!element) {
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml')
    element = toElement(doc.documentElement)
    cache.set(markup, element)
  }
  return element
}

// The panel's shared gradient (`url(#grad)` in v2.css), first thing in its <body>.
const DEFS =
  '<svg width="0" height="0" style="position:absolute"><defs><linearGradient id="grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7C5CFF"/><stop offset="1" stop-color="#22D3EE"/></linearGradient></defs></svg>'

export function V2Defs(): ReactElement {
  return svgOf(DEFS)
}

/** A cx-env V2 glyph by its ICONS name. */
export function V2Icon({ name }: { name: V2IconName }): ReactElement {
  return svgOf(V2_ICONS[name])
}
