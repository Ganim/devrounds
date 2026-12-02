import { createHash } from 'node:crypto'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { type Issue, parseYamlFile } from '../yaml-file.ts'

// A repo's visual targets (P4 design §2.D 26), the file the `visual-check` job type reads, e.g.
// `devrounds visual check visual.yaml --cwd <worktree>`: each target is one page (an app route under base_url, a
// story under storybook_url, or an HTML file of the repo) at one viewport and theme, and the share of pixels that may
// differ from its approved baseline before the check fails. The file lives in the repo, so a change to a threshold is
// reviewed like any other change; the result prints the threshold it used.

// 0.1 % of the pixels: a caret, a sub-pixel shift of a line of text, never a changed colour or layout.
export const DEFAULT_THRESHOLD = 0.1
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const
// 16 megapixels: a full page of 1280 x 12800. Decoding two of them plus the diff takes ~200 MB in the diff worker.
export const MAX_PIXELS = 16 * 1024 * 1024

const Key = Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,99}$' })
const Url = Type.String({ pattern: '^https?://[^\\s]{1,2000}$' })
const Side = Type.Integer({ minimum: 16, maximum: 16384 })

const TargetFile = Type.Object(
  {
    key: Key,
    route: Type.Optional(Type.String({ pattern: '^/[^\\s]{0,2000}$' })),
    story: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._-]{1,200}$' })),
    // Repo-relative, with `/`; checked against the worktree when captured (it must stay inside it).
    file: Type.Optional(Type.String({ pattern: '^[^\\s:]{1,500}\\.html?$' })),
    viewport: Type.Optional(Type.Object({ width: Side, height: Side }, { additionalProperties: false })),
    theme: Type.Optional(Type.Union([Type.Literal('light'), Type.Literal('dark')])),
    full_page: Type.Optional(Type.Boolean()),
    threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
  },
  { additionalProperties: false },
)

export const VisualFile = Type.Object(
  {
    base_url: Type.Optional(Url),
    storybook_url: Type.Optional(Url),
    targets: Type.Array(TargetFile, { minItems: 1, maxItems: 200 }),
  },
  { additionalProperties: false },
)
export type VisualFile = Static<typeof VisualFile>

// What a baseline was taken of. base_url and storybook_url are not part of it: each lane serves the same app on its
// own port, and the baseline of a page is the same on all of them.
export const TargetSpec = Type.Object(
  {
    kind: Type.Union([Type.Literal('route'), Type.Literal('story'), Type.Literal('file')]),
    ref: Type.String({ minLength: 1, maxLength: 2000 }),
    width: Side,
    height: Side,
    theme: Type.Union([Type.Literal('light'), Type.Literal('dark')]),
    fullPage: Type.Boolean(),
  },
  { additionalProperties: false },
)
export type TargetSpec = Static<typeof TargetSpec>

export type VisualTarget = { key: string; spec: TargetSpec; threshold: number }

function findVisualIssue(value: unknown): Issue | null {
  const first = Value.Errors(VisualFile, value).First()
  if (first) return { path: first.path || '/', reason: first.message }
  const file = value as VisualFile
  const seen = new Set<string>()
  for (const [i, target] of file.targets.entries()) {
    const at = `/targets/${i}`
    const pages = [target.route, target.story, target.file].filter((p) => p !== undefined)
    if (pages.length !== 1) return { path: at, reason: 'needs exactly one of route, story or file' }
    if (target.route !== undefined && file.base_url === undefined) {
      return { path: at, reason: 'is a route, which needs base_url at the top of the file' }
    }
    if (target.story !== undefined && file.storybook_url === undefined) {
      return { path: at, reason: 'is a story, which needs storybook_url at the top of the file' }
    }
    if (target.file?.split('/').some((part) => part === '..' || part === '')) {
      return { path: `${at}/file`, reason: 'must be a path inside the repo, with no `..`' }
    }
    if (seen.has(target.key)) return { path: `${at}/key`, reason: `repeats ${target.key}` }
    seen.add(target.key)
    const { width, height } = target.viewport ?? DEFAULT_VIEWPORT
    if (width * height > MAX_PIXELS) return { path: `${at}/viewport`, reason: `is over ${MAX_PIXELS} pixels` }
  }
  return null
}

/** Parses a visual targets file; the first problem is DR101 with its path (e.g. `/targets/0/viewport`). */
export function parseVisualFile(text: string): VisualFile {
  return parseYamlFile<VisualFile>(text, findVisualIssue)
}

/** The targets of `file`, defaults applied. */
export function visualTargets(file: VisualFile): VisualTarget[] {
  return file.targets.map((t) => {
    const [kind, ref] =
      t.route !== undefined
        ? (['route', t.route] as const)
        : t.story !== undefined
          ? (['story', t.story] as const)
          : (['file', t.file as string] as const)
    const { width, height } = t.viewport ?? DEFAULT_VIEWPORT
    return {
      key: t.key,
      spec: { kind, ref, width, height, theme: t.theme ?? 'light', fullPage: t.full_page ?? false },
      threshold: t.threshold ?? DEFAULT_THRESHOLD,
    }
  })
}

/** The SHA-256 of a spec's fields in a fixed order: part of a baseline's key, so a changed page or viewport is new. */
export function specDigest(spec: TargetSpec): string {
  const fields = [spec.kind, spec.ref, spec.width, spec.height, spec.theme, spec.fullPage]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** The address `target` is captured at; a file target is a file: URL of the path under `cwd` (the caller checks it). */
export function targetUrl(file: VisualFile, spec: TargetSpec): string {
  // Appended, not resolved: a base_url with a path (`http://host/app`) keeps it.
  if (spec.kind === 'route') return `${(file.base_url as string).replace(/\/+$/, '')}${spec.ref}`
  if (spec.kind === 'story') {
    const base = (file.storybook_url as string).replace(/\/+$/, '')
    return `${base}/iframe.html?id=${encodeURIComponent(spec.ref)}&viewMode=story`
  }
  return spec.ref
}

/** One line describing a spec, for outputs: `route / · 1280x800 light`. */
export const specLine = (spec: TargetSpec) =>
  `${spec.kind} ${spec.ref} · ${spec.width}x${spec.height} ${spec.theme}${spec.fullPage ? ' full page' : ''}`
