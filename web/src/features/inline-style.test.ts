import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Why: pages that style themselves inline are the mess P5 removed (P5 design §1, §3 call 3, P5-T12 criterion "no inline
// style with colors or spacing in features/"). A feature composes ui primitives and patterns; colors, spacing and type
// come from their CSS on ui/tokens.css, so a redesign never has to touch a page. The one thing a page may compute
// inline is geometry from data (a width from a percentage, a position), so only those properties pass. A style that
// is not an object literal, a spread or a custom property hides its values from this check, so it fails too.

const FEATURES = fileURLToPath(new URL('.', import.meta.url))
const GEOMETRY = new Set([
  'width',
  'height',
  'minWidth',
  'maxWidth',
  'minHeight',
  'maxHeight',
  'top',
  'left',
  'right',
  'bottom',
  'transform',
  'flexBasis',
  'gridColumn',
  'gridRow',
])
// `style={` in JSX, or a `style:` key in an object (React Flow nodes, props objects).
const STYLE = /\bstyle\s*(=\s*\{|:)\s*/g

type Source = { path: string; text: string }

/** The text between the brace at `open` and its match; strings with unbalanced braces are not expected in a style. */
function braced(text: string, open: number): string | null {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i)
  }
  return null
}

/** The top-level entries of an object literal's body, split on commas outside nested brackets. */
function entries(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if ('{[('.includes(c)) depth++
    else if ('}])'.includes(c)) depth--
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  parts.push(body.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** Every inline style property in `sources` (paths relative to web/src/features) that is not computed geometry. */
function inlineStyles(sources: Source[]): string[] {
  const found: string[] = []
  for (const { path, text } of sources) {
    if (path.endsWith('.test.ts')) continue
    for (const match of text.matchAll(STYLE)) {
      const at = match.index + match[0].length
      const line = text.slice(0, match.index).split('\n').length
      const where = `features/${path}:${line}`
      const body = text[at] === '{' ? braced(text, at) : null
      if (body === null) {
        found.push(`${where}: style is not an object literal`)
        continue
      }
      for (const entry of entries(body)) {
        const key = entry.startsWith('...')
          ? entry
          : entry
              .split(':')[0]
              .trim()
              .replace(/^['"[]|['"\]]$/g, '')
        if (!GEOMETRY.has(key)) found.push(`${where}: style ${key}`)
      }
    }
  }
  return found
}

async function sources(dir: string): Promise<Source[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return sources(path)
      if (!/\.(ts|tsx)$/.test(entry.name)) return []
      return [{ path: relative(FEATURES, path).split(sep).join('/'), text: await readFile(path, 'utf8') }]
    }),
  )
  return nested.flat()
}

test('features style only geometry inline', async () => {
  assert.deepEqual(inlineStyles(await sources(FEATURES)), [])
})

test('an inline color, spacing or hidden style in a feature is reported', () => {
  const found = inlineStyles([
    { path: 'runs/Ok.tsx', text: 'const bar = <span style={{ width: percent(n, max), maxWidth: 420 }} />' },
    { path: 'runs/Color.tsx', text: "<td style={{ color: 'var(--state-ok)', marginTop: 12 }} />" },
    {
      path: 'planning/Graph.tsx',
      text: 'const node = {\n  id,\n  style: { width: w, padding: 4, background: COLOR[s] },\n}',
    },
    { path: 'jobs/Hidden.tsx', text: "<div style={styles.row} />\n<div style={{ ...base, '--tone': x }} />" },
    { path: 'jobs/Page.test.ts', text: '<div style={{ color: x }} />' },
  ])
  assert.deepEqual(found, [
    'features/runs/Color.tsx:1: style color',
    'features/runs/Color.tsx:1: style marginTop',
    'features/planning/Graph.tsx:3: style padding',
    'features/planning/Graph.tsx:3: style background',
    'features/jobs/Hidden.tsx:1: style is not an object literal',
    'features/jobs/Hidden.tsx:2: style ...base',
    'features/jobs/Hidden.tsx:2: style --tone',
  ])
})
