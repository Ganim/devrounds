import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { buildServer } from '../../control-plane/src/api/server.ts'
import type { SessionAuth } from '../../control-plane/src/auth/session.ts'
import { WATCHED } from '../../control-plane/src/db/migrations/0035_live_notify.ts'
import { WATCHED as WATCHED_VAULT_AND_HUB } from '../../control-plane/src/db/migrations/0039_hub_member_reads.ts'
import { WATCHED as WATCHED_PULLS } from '../../control-plane/src/db/migrations/0043_pull_request_view.ts'
import { WATCHED as WATCHED_OPERATIONAL } from '../../control-plane/src/db/migrations/0072_live_operational.ts'
import { endpoints, PROJECT_PREFIX } from './data/contract.ts'
import { TOPIC_QUERIES } from './data/topics.ts'

// Why: data/contract.ts declares each route the web calls by hand (no OpenAPI, P5 design §3 call 4), so a route renamed
// or removed on the server would only show as a broken page. This builds the server without listening and without a
// database (routes register without querying) and matches every endpoint against the registered routes.

// A route pattern as a regex over concrete paths: `:name` is one segment, `*` the rest.
const patternOf = (url: string): RegExp =>
  new RegExp(
    `^${url
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/:\w+/g, '[^/]+')
      .replace(/\*/g, '.*')}$`,
  )

test('every endpoint of data/contract.ts has a route on the server', async () => {
  // Only the route registration of /api/auth/* is wanted; no request reaches these.
  const sessionAuth: SessionAuth = {
    handler: async () => {},
    userOf: async () => null,
    origins: [],
    close: async () => {},
  }
  const app = buildServer({
    db: {} as Parameters<typeof buildServer>[0]['db'],
    logger: false,
    webDir: 'no-web-dir',
    sessionAuth,
  })
  const routes: { method: string; pattern: RegExp }[] = []
  // Plugins load at ready(), so a hook added now sees every route they register.
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) routes.push({ method, pattern: patternOf(route.url) })
  })
  await app.ready()
  await app.close()

  const missing = Object.entries(endpoints)
    .map(([name, e]) => ({ name, method: e.method, path: e.project ? `${PROJECT_PREFIX}${e.path}` : e.path }))
    .filter(({ method, path }) => {
      // A concrete path: one sample value per param, so a param fits a param and a wildcard.
      const sample = path.replace(/:\w+/g, 'x')
      return !routes.some((r) => r.method === method && r.pattern.test(sample))
    })
    .map(({ name, method, path }) => `${name}: ${method} ${path}`)
  assert.deepEqual(missing, [], 'rename the endpoint in data/contract.ts to the server route, or restore the route')
  assert.ok(routes.length > 0, 'no route registered: the onRoute hook missed the plugins')
})

// Why: an endpoint declared without its response type (`get('/x')` infers unknown) compiles, and every page reading it
// then casts or guesses; the type is what makes the contract end to end. `never` marks a stream or a file that is
// never parsed as JSON. Better Auth's sign-in and sign-out answer bodies the web does not read.
const UNTYPED_ALLOWED = ['signIn', 'signOut']
const HELPERS = ['get', 'post', 'put', 'del', 'act', 'tenant', 'write']

/** The names in contract.ts source whose endpoint carries no response type, or `unknown`/`any`, or skips the helpers. */
function untypedEndpoints(source: string): { names: string[]; untyped: string[] } {
  const block = source.slice(source.indexOf('export const endpoints = {'), source.indexOf('} satisfies Record<'))
  const names: string[] = []
  const untyped: string[] = []
  for (const [, name, call] of block.matchAll(/^ {2}(\w+): (.*)$/gm)) {
    names.push(name)
    const helper = HELPERS.find((h) => call.startsWith(`${h}<`))
    if (!helper) {
      untyped.push(name)
      continue
    }
    // The type argument up to its matching `>`.
    let depth = 0
    let end = helper.length
    for (; end < call.length; end++) {
      if (call[end] === '<' || call[end] === '{' || call[end] === '(') depth++
      if (call[end] === '>' || call[end] === '}' || call[end] === ')') depth--
      if (depth === 0) break
    }
    const type = call.slice(helper.length + 1, end).trim()
    if (type === '' || type === 'unknown' || type === 'any') untyped.push(name)
  }
  return { names, untyped }
}

test('every endpoint of data/contract.ts declares its response type', async () => {
  const source = await readFile(new URL('./data/contract.ts', import.meta.url), 'utf8')
  const { names, untyped } = untypedEndpoints(source)
  assert.deepEqual(names, Object.keys(endpoints), 'one endpoint per line start: `  name: helper<Type>(`')
  assert.deepEqual(
    untyped.filter((name) => !UNTYPED_ALLOWED.includes(name)),
    [],
    'declare the response type: get<RunJson>(...)',
  )
})

test('an endpoint without a response type is reported', () => {
  const source = [
    'export const endpoints = {',
    "  runs: get<RunListJson>('/runs'),",
    "  raw: get('/raw'),",
    "  loose: act<unknown>('/loose'),",
    '  // a comment line',
    '  reclaim: tenant<{ killed: number[] }>(',
    "    'POST',",
    '  ),',
    "  literal: { method: 'GET', path: '/x', project: true },",
    '} satisfies Record<string, Endpoint<unknown>>',
  ].join('\n')
  assert.deepEqual(untypedEndpoints(source), {
    names: ['runs', 'raw', 'loose', 'reclaim', 'literal'],
    untyped: ['raw', 'loose', 'literal'],
  })
})

// Why: a topic the server sends and data/topics.ts does not map refreshes nothing, and the page it feeds goes stale
// without an error.
test('every live topic the database sends has an entry in data/topics.ts', () => {
  const topics = [...WATCHED, ...WATCHED_VAULT_AND_HUB, ...WATCHED_PULLS, ...WATCHED_OPERATIONAL].map(
    ([, topic]) => topic,
  )
  const missing = [...new Set(topics)].filter((topic) => !(topic in TOPIC_QUERIES))
  assert.deepEqual(missing, [], 'map the topic to the queries that show it in data/topics.ts')
})
