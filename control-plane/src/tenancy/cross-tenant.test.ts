import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { RouteOptions } from 'fastify'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addPhase, addTask, createProject } from '../planning/service.ts'
import { putQueue } from '../queues/service.ts'
import { type TestDb, testDb } from '../test-support/db.ts'

// Cross-tenant suite (P6-T15). Tenant A owns a project, a phase, a task, a job type, a queue, a machine and a run, all
// carrying SENTINEL in the text a response would show (names, titles, arguments). Tenant B then calls EVERY registered
// route with A's identifiers. Each call must (1) never answer 2xx when it names something of A's, (2) never answer
// 5xx, and (3) never carry the sentinel in its body, whatever the status.
//
// Coverage is the point: the routes come from the server's onRoute hook, so a route added later has a case or this
// test fails. A path parameter without an entry in PARAMS, and a route that answers without credentials without being
// listed in PUBLIC, are failures that say what to add.

const SENTINEL = `sentinel-${randomUUID()}`

let t: TestDb
let app: ReturnType<typeof buildServer>
const routes: { method: string; url: string; schema: RouteOptions['schema'] }[] = []

before(async () => {
  t = await testDb()
  app = buildServer({
    db: t.db,
    logger: false,
    onRoute: (route) => {
      for (const method of [route.method].flat()) {
        if (method !== 'HEAD') routes.push({ method, url: route.url, schema: route.schema })
      }
    },
  })
  await app.ready()
})

after(() => app.close())

// Routes meant to answer without a member credential, each with why. Anything else must answer 401 without one.
const PUBLIC: Record<string, string> = {
  'GET /api/health': 'liveness probe',
  'POST /api/executor/pair': 'a machine trades a pairing code for its token, before it has any credential',
  'GET /api/executor/connect': 'the executor WebSocket authenticates with its machine token at upgrade',
  'GET /api/mail-calendar/consent/callback': 'the provider redirects the browser here; the state parameter binds it',
  'GET /a/:random/:name': 'an unlisted artifact is read by whoever holds its 128-bit key, as in a pull request body',
}

// What each path parameter is filled with. 'real' names a fixture of tenant A, so B asks for something that exists in
// another tenant; 'uuid' and 'name' are ids and names nobody owns, for kinds this suite does not create (the kind's own
// test covers its rows; here the route still has to refuse B).
type World = {
  key: string
  phaseKey: string
  taskKey: string
  jobType: string
  queue: string
  machine: string
  runId: string
}
const PARAMS: Record<string, keyof World | 'uuid' | 'name'> = {
  ':key': 'key',
  'a/:random': 'name',
  ':random/:name': 'name',
  'phases/:phaseKey': 'phaseKey',
  'tasks/:taskKey': 'taskKey',
  'job-types/:jobType': 'jobType',
  'queues/:queue': 'queue',
  'machines/:name': 'machine',
  'runs/:id': 'runId',
  'question/:question': 'uuid',
  'sessions/:id': 'uuid',
  'instructions/:instruction': 'uuid',
  'attachments/:attachment': 'uuid',
  'attachments/:id': 'uuid',
  'schedules/:schedule': 'name',
  'batches/:id': 'uuid',
  'patrols/:patrol': 'name',
  'patrol-reviews/:patrol': 'name',
  'experiments/:id': 'uuid',
  'experiment-datasets/:dataset': 'name',
  'gates/:id': 'uuid',
  'flows/:flow': 'name',
  'esteira/:flow': 'name',
  'items/:id': 'uuid',
  'agents/:agent': 'name',
  'devices/:id': 'uuid',
  'proposals/:id': 'uuid',
  'flow-runs/:id': 'uuid',
  'plans/:version': 'uuid',
  'board/:verb': 'name',
  'conventions/:version': 'uuid',
  'slots/:name': 'name',
  ':name/:verb': 'name',
  'findings/:task': 'name',
  'prefs/:name': 'name',
  'secrets/:name': 'name',
  'artifacts/:id': 'uuid',
  'baselines/:id': 'uuid',
  'providers/:engine': 'name',
  ':engine/:provider': 'name',
  'conversations/:id': 'uuid',
  'threads/:thread': 'uuid',
  'threads/:id': 'uuid',
  'messages/:message': 'uuid',
  'notifications/:source': 'name',
  'pull-requests/:id': 'uuid',
  'subscriptions/:id': 'uuid',
  'login/:login': 'name',
  'triggers/:trigger': 'name',
  'tokens/:id': 'uuid',
  'pools/:pool': 'name',
}

function paramPairs(url: string): string[] {
  const segments = url.split('/')
  return segments.flatMap((segment, index) =>
    segment.startsWith(':') ? [segment === ':key' ? ':key' : `${segments[index - 1]}/${segment}`] : [],
  )
}

function fill(route: { url: string; schema: RouteOptions['schema'] }, world: World): string {
  const segments = route.url.split('/')
  const shapes = ((route.schema?.params as { properties?: Record<string, TSchema> } | undefined)?.properties ??
    {}) as Record<string, TSchema>
  return segments
    .map((segment, index) => {
      if (!segment.startsWith(':')) return segment
      const pair = segment === ':key' ? ':key' : `${segments[index - 1]}/${segment}`
      const kind = PARAMS[pair]
      // A parameter the route restricts (a constant verb, a version number) takes a value it accepts.
      const shape = shapes[segment.slice(1)]
      if (shape !== undefined && kind !== 'key' && (shape.const !== undefined || shape.pattern !== undefined)) {
        return encodeURIComponent(String(sample(shape)))
      }
      if (kind === 'uuid') return randomUUID()
      if (kind === 'name') return 'unknown-name'
      return encodeURIComponent(world[kind])
    })
    .join('/')
}

// Values for the patterns the routes use that no short guess matches.
const PATTERN_SAMPLES: Record<string, string> = {
  '^[0-9a-f]{64}$': 'a'.repeat(64),
  '^[0-9a-f]{40}$': 'a'.repeat(40),
  '^[0-9a-f]{7,64}$': 'a'.repeat(40),
  '^[1-9][0-9]{0,8}$': '1',
  '^(active|[1-9][0-9]{0,8})$': '1',
  '^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$': 'image/png',
  '^[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?-\\d+$': 'FLOWS-1',
  '^drl_[A-Za-z0-9_-]{22}$': `drl_${'a'.repeat(22)}`,
}

// A body that passes the route's schema where it can: required fields only, the first choice of a union or enum, the
// shortest string the schema accepts. A body the schema still refuses ends at DR101, which proves nothing about
// tenants, so the suite counts those instead of hiding them.
function sample(schema: TSchema): unknown {
  const type = schema as TSchema & Record<string, unknown>
  if ('const' in type) return type.const
  if (Array.isArray(type.enum)) return type.enum[0]
  if (Array.isArray(type.anyOf)) return sample((type.anyOf as TSchema[])[0])
  if (Array.isArray(type.allOf)) return Object.assign({}, ...(type.allOf as TSchema[]).map(sample))
  switch (type.type) {
    case 'object': {
      const required = new Set((type.required as string[] | undefined) ?? [])
      const out: Record<string, unknown> = {}
      for (const [name, child] of Object.entries((type.properties as Record<string, TSchema>) ?? {})) {
        if (required.has(name)) out[name] = sample(child)
      }
      return out
    }
    case 'array':
      return Array.from({ length: Number(type.minItems ?? 0) }, () => sample(type.items as TSchema))
    case 'string': {
      if (type.format === 'uuid') return randomUUID()
      const known = typeof type.pattern === 'string' ? PATTERN_SAMPLES[type.pattern] : undefined
      if (known !== undefined) return known
      for (const candidate of ['a', 'a1', 'a-1', 'A', 'P1', 'unknown-name', randomUUID()]) {
        if (Value.Check(Type.Unsafe(type), candidate)) return candidate
      }
      return 'a'.repeat(Number(type.minLength ?? 1))
    }
    case 'integer':
    case 'number':
      return Number(type.minimum ?? 1)
    case 'boolean':
      return false
    default:
      return {}
  }
}

function codeOf(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { code?: string }).code
  } catch {
    return undefined
  }
}

async function buildWorld() {
  const a = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: a.tenantId, actor: { id: a.human.id, kind: 'human' } }
  const key = `alpha-${randomUUID().slice(0, 8)}`
  await createProject(ctx, { key, name: `Project ${SENTINEL}` })
  await addPhase(ctx, { projectKey: key, key: 'P1', title: `Phase ${SENTINEL}`, goal: SENTINEL })
  await addTask(ctx, { projectKey: key, phaseKey: 'P1', key: 'P1-T01', title: `Task ${SENTINEL}` })
  await putJobType(ctx, key, { key: 'check', command: { program: 'pnpm', args: [SENTINEL] } })
  await putQueue(ctx, key, { key: 'nightly' })
  const { code } = await createPairingCode(ctx, 'build-01')
  await redeemPairingCode(t.db, new PairingLimiter(), code, { os: 'windows', version: '0.1.0' }, '127.0.0.1')
  const run = await enqueueRun(ctx, { projectKey: key, jobTypeKey: 'check', cwd: `C:\\${SENTINEL}` })
  const world: World = {
    key,
    phaseKey: 'P1',
    taskKey: 'P1-T01',
    jobType: 'check',
    queue: 'nightly',
    machine: 'build-01',
    runId: run.id,
  }
  const b = await t.newTenant()
  const token = await createToken(t.admin, b.tenantId, 'human', 'human')
  const ownerToken = await createToken(t.admin, a.tenantId, 'human', 'human')
  return { world, token, ownerToken }
}

test('every registered route refuses tenant B on what tenant A owns and never shows A data', async () => {
  assert.ok(routes.length > 200, `only ${routes.length} routes were registered`)
  const { world, token, ownerToken } = await buildWorld()
  // Control: A sees its own sentinel through the same routes, so a clean answer to B means something.
  const own = await app.inject({
    method: 'GET',
    url: `/api/projects/${world.key}/plan`,
    headers: { authorization: `Bearer ${ownerToken}` },
  })
  assert.equal(own.statusCode, 200, own.body)
  assert.ok(own.body.includes(SENTINEL), 'the world carries no sentinel')
  const failures: string[] = []
  const tally = { refused: 0, invalidBody: 0, noIdentifier: 0 }

  for (const route of routes) {
    const label = `${route.method} ${route.url}`
    // `GET /*` is the static web bundle, registered only when web/dist exists (a built checkout, not CI). It serves
    // public files and carries no tenant data, so it is neither a PUBLIC entry nor a member-only route.
    if (label === 'GET /*') continue
    const pairs = paramPairs(route.url)
    const unknown = pairs.filter((pair) => !(pair in PARAMS))
    if (unknown.length > 0) {
      failures.push(`${label}: no fixture for ${unknown.join(', ')}; add it to PARAMS`)
      continue
    }
    const url = fill(route, world)
    const body = route.schema?.body ? sample(route.schema.body as TSchema) : undefined
    const send = (headers: Record<string, string>) =>
      app.inject({
        method: route.method as 'GET',
        url,
        headers: { ...headers, 'idempotency-key': randomUUID() },
        payload: body === undefined ? undefined : (body as object),
      })

    const anonymous = await send({})
    if (label in PUBLIC) {
      if (anonymous.body.includes(SENTINEL)) failures.push(`${label}: public answer carries tenant data`)
      continue
    }
    if (anonymous.statusCode !== 401) {
      failures.push(
        `${label}: answered ${anonymous.statusCode} without credentials; make it member-only or list it in PUBLIC`,
      )
      continue
    }

    const res = await send({ authorization: `Bearer ${token}` })
    if (res.body.includes(SENTINEL)) failures.push(`${label}: the answer to B carries A's data`)
    if (res.statusCode >= 500) failures.push(`${label}: answered ${res.statusCode} to B: ${res.body.slice(0, 200)}`)
    if (pairs.length > 0) {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        failures.push(`${label}: answered ${res.statusCode} to B for A's identifiers`)
      } else if (codeOf(res.body) === 'DR101') {
        tally.invalidBody += 1
      } else {
        tally.refused += 1
      }
    } else {
      tally.noIdentifier += 1
    }
  }

  for (const label of Object.keys(PUBLIC)) {
    assert.ok(
      routes.some((route) => `${route.method} ${route.url}` === label),
      `PUBLIC lists ${label}, which is not a route`,
    )
  }
  for (const pair of Object.keys(PARAMS)) {
    assert.ok(
      routes.some((route) => paramPairs(route.url).includes(pair)),
      `PARAMS lists ${pair}, which no route uses`,
    )
  }
  // A route whose input the sampler cannot satisfy (a provider's own id format, a body with a rule between fields)
  // answers DR101 before it looks anything up, so its isolation is not shown here. Keep those few: a route that joins
  // them needs a better sample, not a bigger allowance.
  assert.ok(tally.invalidBody <= routes.length * 0.15, `${tally.invalidBody} routes were stopped by validation`)
  assert.deepEqual(failures, [])
})
