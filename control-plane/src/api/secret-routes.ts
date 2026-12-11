import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { type Static, Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { SecretName } from '../job-types/file.ts'
import {
  grantSecret,
  listSecrets,
  listUses,
  removeSecret,
  revokeGrant,
  type SecretScope,
  type SubjectInput,
  setSecret,
} from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Params = Type.Object({ name: SecretName })
// A project's secret by its key, the tenant-wide one without; environment `default` when not given.
const ScopeFields = { project: Type.Optional(Key), environment: Type.Optional(SecretName) }
const Scope = Type.Object(ScopeFields, { additionalProperties: false })
// The length floor is the service's (DR105), so a short value gets that code rather than a schema DR101.
const ValueBody = Type.Object({ ...ScopeFields, value: Type.String() }, { additionalProperties: false })
// A human sets a plain value or a site login (engines/browser/contract.ts BrowserLogin); `oauth` is only ever written by
// a provider's connect flow. Without a kind a new secret is a value and a new version keeps the existing kind.
const SetBody = Type.Object(
  {
    ...ScopeFields,
    value: Type.String(),
    kind: Type.Optional(Type.Union([Type.Literal('value'), Type.Literal('browser_login')])),
  },
  { additionalProperties: false },
)
const GrantBody = Type.Object(
  {
    ...ScopeFields,
    // Exactly one subject; a job type is named by its project and key.
    jobType: Type.Optional(Type.Object({ project: Key, key: Key }, { additionalProperties: false })),
    member: Type.Optional(Key),
    provider: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9/._-]{0,127}$' })),
    // A code node (flows/code-node.ts): the flow's key and the node's id.
    flowNode: Type.Optional(
      Type.Object(
        { flow: Key, node: Type.String({ pattern: '^[a-z][a-z0-9_-]{0,63}$' }) },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

const scopeOf = (input: Static<typeof Scope>): SecretScope => ({
  project: input.project ?? null,
  environment: input.environment ?? 'default',
})

function subjectOf(body: Static<typeof GrantBody>): SubjectInput {
  const given = [body.jobType, body.member, body.provider, body.flowNode].filter((value) => value !== undefined)
  if (given.length !== 1) {
    fail('DR101', { path: '/', reason: 'give exactly one of jobType, member, provider or flowNode' })
  }
  if (body.jobType) return { jobType: body.jobType }
  if (body.flowNode) return { flowNode: body.flowNode }
  if (body.member !== undefined) return { member: body.member }
  return { provider: body.provider as string }
}

// The tenant's vault (secrets/service.ts). No route returns a value. Setting and rotating are exempt from
// Idempotency-Key: the stored fingerprint would be a hash over the value, kept 24 h, and a repeated set only adds a
// version. Removing and granting take the key as every other mutation.
export const secretRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get(
    '/',
    { schema: { querystring: Type.Object({ project: Type.Optional(Key) }, { additionalProperties: false }) } },
    (request) => listSecrets(memberCtx(db, request), { project: request.query.project }),
  )

  app.put('/:name', { schema: { params: Params, body: SetBody } }, (request) => {
    const { value, kind, ...scope } = request.body
    return setSecret(memberCtx(db, request), vault, { name: request.params.name, scope: scopeOf(scope), value, kind })
  })

  app.post('/:name/rotate', { schema: { params: Params, body: ValueBody } }, (request) => {
    const { value, ...scope } = request.body
    const input = { name: request.params.name, scope: scopeOf(scope), value, mustExist: true }
    return setSecret(memberCtx(db, request), vault, input)
  })

  app.delete('/:name', { schema: { params: Params, headers: Headers, querystring: Scope } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => removeSecret(ctx, request.params.name, scopeOf(request.query))),
  )

  app.post('/:name/grants', { schema: { params: Params, headers: Headers, body: GrantBody } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      grantSecret(ctx, request.params.name, scopeOf(request.body), subjectOf(request.body)),
    ),
  )

  app.delete('/:name/grants', { schema: { params: Params, headers: Headers, body: GrantBody } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      revokeGrant(ctx, request.params.name, scopeOf(request.body), subjectOf(request.body)),
    ),
  )

  app.get(
    '/:name/uses',
    {
      schema: {
        params: Params,
        querystring: Type.Object(
          { ...ScopeFields, limit: Type.Integer({ minimum: 1, maximum: 500, default: 100 }) },
          { additionalProperties: false },
        ),
      },
    },
    (request) => {
      const { limit, ...scope } = request.query
      return listUses(memberCtx(db, request), request.params.name, scopeOf(scope), limit)
    },
  )
}
