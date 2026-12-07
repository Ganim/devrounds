import { createHash } from 'node:crypto'
import { type Static, type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { canonical } from '../conventions/file.ts'
import type { FindingKind } from '../runs/improvement.ts'
import { type Issue, parseYamlFile } from '../yaml-file.ts'

// A patrol document (P4-T22): what one patrol watches, how often, and how far it may act on what it finds. It is
// versioned like a flow document (patrols/service.ts): a change is a new version and every older one stays readable,
// with the natural-language request it was compiled from. Arming a version is a human's act; the schedule it puts
// starts the patrol's flow (key `flow`, default `patrol`), whose patrol node (patrols/sweep.ts) reads the source,
// opens the findings and dispatches their fixes within `level`.

const Key = Type.String({ pattern: '^[a-z][a-z0-9-]{0,99}$' })
// A path glob of the repository: `**` any depth, `*` within one segment, `?` one character.
const Glob = Type.String({ minLength: 1, maxLength: 300 })
const ClassName = Type.String({ pattern: '^[a-z][a-z0-9_-]{0,63}$' })

/** Permission levels, least first. */
export const LEVELS = ['observe', 'propose', 'fix', 'fix-and-merge'] as const
export type Level = (typeof LEVELS)[number]

// The classes of change that wait for a human at every level unless the patrol lifts them (`lift`). The document maps
// each to the repository's paths (`holds`), because only the project knows where its migrations, authorization and
// payments live; one it does not map is held for every change (heldClasses fails closed).
export const ALWAYS_HELD = ['migrations', 'authz', 'payments'] as const

const FINDING_KINDS = [
  'step_growth',
  'class_doubled',
  'retries_doubled',
  'unclassified_share',
] as const satisfies readonly FindingKind[]

// Yesterday's indicators of the project (runs/improvement.ts): one finding per regression, keyed as the improvement
// report keys it, so the report and the patrol open one task for one regression.
const MetricsSource = Type.Object(
  {
    kind: Type.Literal('metrics'),
    kinds: Type.Optional(
      Type.Array(Type.Union(FINDING_KINDS.map((k) => Type.Literal(k))), {
        minItems: 1,
        uniqueItems: true,
        description: 'Only these finding kinds; every kind when empty.',
      }),
    ),
  },
  { additionalProperties: false },
)

// Yesterday's inline review comments by `authors` on the pull requests of `repo` (a repository linked to the project),
// as the code host delivered them: one finding per day holding every comment.
const ReviewCommentsSource = Type.Object(
  {
    kind: Type.Literal('review_comments'),
    repo: Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$', description: 'owner/name' }),
    authors: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
)

// Yesterday's pushes to `branch` of `repo` that touch `paths`: one finding per commit. Read from the push deliveries
// the webhook intake stores for every repository the code host's app is installed on, linked to a project or not,
// so an upstream the project only copies from (cx-env's V2 panel for the web shell, P5-T59) needs no link. A push the
// relay missed is not reconciled: the patrol misses its commits too.
const CommitsSource = Type.Object(
  {
    kind: Type.Literal('commits'),
    repo: Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$', description: 'owner/name' }),
    branch: Type.String({ pattern: '^[A-Za-z0-9._/-]{1,200}$' }),
    paths: Type.Array(Glob, { minItems: 1, maxItems: 50 }),
  },
  { additionalProperties: false },
)

// The unresolved errors of a Sentry-like monitor (the hub's `monitoring` provider; flows/sentry-patrol.yaml reads them
// before the patrol node): one finding per error that is new (first seen since the start of yesterday) or growing
// (`grow_by` more events than at the last sweep that saw it). An error that already has an open finding of this patrol
// updates that finding's evidence instead, whatever it did that day. `projects` keeps the monitor's projects named
// there; `text` keeps the errors whose title or culprit contains one of the words, without case.
const SentrySource = Type.Object(
  {
    kind: Type.Literal('sentry'),
    projects: Type.Optional(
      Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,99}$' }), {
        minItems: 1,
        maxItems: 20,
        uniqueItems: true,
      }),
    ),
    text: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 20 })),
    grow_by: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000000 })),
  },
  { additionalProperties: false },
)

// What an agent found reading the code under `paths` (the flow's job node reports it, flows/code-sweep.yaml): the
// patrol node keeps a finding only with a file reference inside `paths`, and at most `budget.max_findings` per sweep.
// The files a finding names are what held classes match, so a finding about a migration waits for a person.
const CodeSweepSource = Type.Object(
  {
    kind: Type.Literal('code_sweep'),
    paths: Type.Array(Glob, { minItems: 1, maxItems: 50 }),
    // What to look for, as the agent reads it.
    focus: Type.String({ minLength: 1, maxLength: 2000 }),
  },
  { additionalProperties: false },
)

export const SOURCE_KINDS = ['metrics', 'review_comments', 'commits', 'sentry', 'code_sweep'] as const
export const DEFAULT_GROW_BY = 10

export const PatrolDocument = Type.Object(
  {
    key: Key,
    title: Type.String({ minLength: 1, maxLength: 200 }),
    // The flow the schedule starts on the patrol's task; it holds the patrol node.
    flow: Type.Optional(Key),
    // What the patrol is about, as the request named it: context for the agents that work its findings. Held classes
    // match the paths an item names (SweepItem.paths), not these globs; the act flow gets the rest as input holds.
    scope: Type.Optional(
      Type.Object(
        {
          paths: Type.Optional(Type.Array(Glob, { maxItems: 50 })),
          monitoring_projects: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20 }),
          ),
          log_queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 20 })),
          flows: Type.Optional(Type.Array(Key, { maxItems: 50 })),
        },
        { additionalProperties: false },
      ),
    ),
    source: Type.Union([MetricsSource, ReviewCommentsSource, CommitsSource, SentrySource, CodeSweepSource]),
    // Exactly one: a wall clock of the tenant time zone, or seconds between runs.
    cadence: Type.Object(
      {
        daily_at: Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' })),
        every_s: Type.Optional(Type.Integer({ minimum: 300, maximum: 2147483647 })),
      },
      { additionalProperties: false },
    ),
    level: Type.Union(LEVELS.map((l) => Type.Literal(l))),
    // The flow each new finding is dispatched to at level fix and above, with this input (templates read the
    // patrol's run input: `{{input.<name>}}`). The finding is its task.
    act: Type.Optional(
      Type.Object(
        {
          flow: Key,
          input: Type.Optional(
            Type.Record(Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' }), Type.String({ maxLength: 4096 }), {
              additionalProperties: false,
              maxProperties: 40,
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    holds: Type.Optional(
      Type.Record(ClassName, Type.Array(Glob, { minItems: 1, maxItems: 50 }), {
        additionalProperties: false,
        maxProperties: 20,
      }),
    ),
    lift: Type.Optional(Type.Array(ClassName, { maxItems: 20, uniqueItems: true })),
    budget: Type.Optional(
      Type.Object(
        {
          max_findings: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
          max_dispatches_per_day: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

export type PatrolDocument = Static<typeof PatrolDocument>

export const DEFAULT_PATROL_FLOW = 'patrol'
export const DEFAULT_MAX_FINDINGS = 5
export const DEFAULT_MAX_DISPATCHES = 3

function errorOf(schema: TSchema, value: unknown, prefix: string): Issue | null {
  const first = Value.Errors(schema, value).First()
  return first ? { path: `${prefix}${first.path}` || '/', reason: first.message } : null
}

/** The first problem of a patrol document, or null. */
export function findPatrolIssue(value: unknown): Issue | null {
  // The source against its own kind first: a union's first error names no branch.
  const source = (value as { source?: { kind?: unknown } } | null)?.source
  if (source && typeof source === 'object') {
    const schema = {
      metrics: MetricsSource,
      review_comments: ReviewCommentsSource,
      commits: CommitsSource,
      sentry: SentrySource,
      code_sweep: CodeSweepSource,
    }[String(source.kind)]
    if (schema === undefined) return { path: '/source/kind', reason: `must be one of ${SOURCE_KINDS.join(', ')}` }
    const issue = errorOf(schema, source, '/source')
    if (issue) return issue
  }
  const shape = errorOf(PatrolDocument, value, '')
  if (shape) return shape
  const doc = value as PatrolDocument
  if ((doc.cadence.daily_at === undefined) === (doc.cadence.every_s === undefined)) {
    return { path: '/cadence', reason: 'give exactly one of daily_at and every_s' }
  }
  if ((doc.level === 'fix' || doc.level === 'fix-and-merge') && doc.act === undefined) {
    return { path: '/act', reason: `is required at level ${doc.level}: the flow a finding is dispatched to` }
  }
  for (const [i, name] of (doc.lift ?? []).entries()) {
    if (!(ALWAYS_HELD as readonly string[]).includes(name) && !Object.hasOwn(doc.holds ?? {}, name)) {
      return { path: `/lift/${i}`, reason: `${name} is not a held class (${ALWAYS_HELD.join(', ')} or one of holds)` }
    }
  }
  return null
}

export function parsePatrolFile(text: string): PatrolDocument {
  return parseYamlFile<PatrolDocument>(text, findPatrolIssue)
}

/** SHA-256 (hex) of the document's canonical JSON. */
export function patrolSha(doc: PatrolDocument): string {
  return createHash('sha256').update(canonical(doc)).digest('hex')
}

function globRegex(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      // `**/` matches any number of leading segments, none included.
      out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

/**
 * The held classes a change about `paths` falls in, failing closed: every class in force (holdsInForce) when
 * `paths` is empty (nothing tells what the change touches), a class in force that `holds` maps to no glob (nothing
 * tells where it lives), and a mapped class one of whose globs matches a path. Paths compare with forward slashes and
 * without case, as a Windows checkout names them.
 */
export function heldClasses(doc: PatrolDocument, paths: readonly string[]): string[] {
  const inForce = holdsInForce(doc)
  if (paths.length === 0) return inForce
  return inForce.filter((name) => {
    const globs = doc.holds?.[name] ?? []
    return globs.length === 0 || matchingPaths(globs, paths).length > 0
  })
}

/**
 * The held classes in force that a mapped glob puts `paths` in: what a patrol knows the item is about, as opposed to
 * heldClasses, which also holds what it cannot tell. An item with no paths, or only paths outside every mapped glob,
 * gives none (P4-T22 criterion 6: the dispatch is withheld only on this evidence).
 */
export function matchedClasses(doc: PatrolDocument, paths: readonly string[]): string[] {
  return holdsInForce(doc).filter((name) => matchingPaths(doc.holds?.[name] ?? [], paths).length > 0)
}

/** The paths one of `globs` matches, compared with forward slashes and without case. */
export function matchingPaths(globs: readonly string[], paths: readonly string[]): string[] {
  const regexes = globs.map(globRegex)
  return paths.filter((p) => {
    const normal = p.replace(/\\/g, '/').replace(/^\.\//, '')
    return regexes.some((r) => r.test(normal))
  })
}

/** The held classes still in force for the patrol (every one of holds, and the always-held ones, minus lift). */
export function holdsInForce(doc: PatrolDocument): string[] {
  const lifted = new Set(doc.lift ?? [])
  return [...new Set([...ALWAYS_HELD, ...Object.keys(doc.holds ?? {})])].filter((c) => !lifted.has(c)).sort()
}
