import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { GrantSubjectKind, SecretKind } from '../db/schema.ts'
import { type BrowserLogin, browserLoginProblem } from '../engines/browser/contract.ts'
import { fail } from '../errors/error.ts'
import type { JobTypeSecret } from '../job-types/file.ts'
import { findJobType } from '../job-types/service.ts'
import { type Ctx, findMember, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { type GrantSubject, isGranted, subjectColumns } from '../policy/grants.ts'
import { requireRunId } from '../runs/view.ts'
import { dataKeyAad, KEY_BYTES, open, seal, valueAad } from './crypto.ts'
import { type Redactor, type Resolved, redactor } from './redact.ts'
import type { Vault } from './vault.ts'

// The vault's operations (P4 design §2.A). Values are write-only: nothing here returns one to a caller, and the only
// reader of a plaintext is resolveRunSecrets, whose values go into an Offer and the run's redactor. Setting, rotating,
// removing and granting are a human member's (DR453); reads of names, grants and uses are any member's.

// Values under 12 characters are refused: redacting short strings from logs would mangle them (DR105).
export const MIN_VALUE_LENGTH = 12
// 64 KiB is far past any token or key file a program reads from an environment variable.
export const MAX_VALUE_BYTES = 64 * 1024
// A data key is retired after this many encryptions or this age; random 96-bit nonces stay far from a collision.
export const DATA_KEY_MAX_ENCRYPTIONS = 2 ** 24
const DATA_KEY_MAX_AGE_DAYS = 90
// A secret unused this long is flagged in the list, a hint that its grant or the secret itself can go.
const UNUSED_DAYS = 30

/** Which secret a call means: a project's (`project` key) or the tenant-wide one (null), in one environment. */
export type SecretScope = { project: string | null; environment: string }

export type SecretView = {
  name: string
  project: string | null
  environment: string
  kind: SecretKind
  version: number
  createdBy: string
  createdAt: string
  rotatedBy: string | null
  rotatedAt: string | null
  // A provider-kept value (`devrounds vcs login`): when it stops working, and who refreshes it. Null otherwise.
  expiresAt: string | null
  managedBy: string | null
  lastUsedAt: string | null
  // No use in the last 30 days (counted from its last change when it was never used).
  unused: boolean
  grants: GrantView[]
}

export type GrantView = { kind: GrantSubjectKind; subject: string; createdBy: string; createdAt: string }

export type UseView = {
  version: number
  at: string
  run: string | null
  task: string | null
  member: string | null
  provider: string | null
  tool: string | null
}

/** A grant's subject as a caller names it; a job type is a key in `project` (the CLI's project by default). */
// A flow node is named by its flow key and node id only: a tenant-wide secret granted to it serves that node of the
// flow of that key in every project, as a grant to a provider does.
export type SubjectInput =
  | { jobType: { project: string; key: string } }
  | { member: string }
  | { provider: string }
  | { flowNode: { flow: string; node: string } }

function requireHuman(ctx: Ctx, action: string): void {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

function checkValue(value: string, kind: SecretKind = 'value'): Buffer {
  if (value.length < MIN_VALUE_LENGTH) fail('DR105', { length: value.length })
  // A browser login is applied by the hub (engines/browser): a value it cannot read would fail at the run, far from
  // the human who set it. The reason never quotes the value.
  if (kind === 'browser_login') {
    const problem = browserLoginProblem(value)
    if (problem !== null) fail('DR101', { path: '/value', reason: problem })
  }
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > MAX_VALUE_BYTES) {
    fail('DR101', { path: '/value', reason: `must be at most ${MAX_VALUE_BYTES} bytes` })
  }
  return bytes
}

async function projectIdOf(trx: Trx, project: string | null): Promise<string | null> {
  return project === null ? null : (await findProject(trx, project)).id
}

const SECRET_COLUMNS = [
  'id',
  'project_id',
  'name',
  'environment',
  'kind',
  'version',
  'ciphertext',
  'nonce',
  'data_key_id',
  'expires_at',
  'managed_by',
] as const

type SecretRow = {
  id: string
  project_id: string | null
  name: string
  environment: string
  kind: SecretKind
  version: number
  ciphertext: Buffer
  nonce: Buffer
  data_key_id: string
  expires_at: Date | string | null
  managed_by: string | null
}

function liveSecrets(trx: Trx) {
  return trx.selectFrom('secrets').where('deleted_at', 'is', null)
}

async function findSecret(
  trx: Trx,
  name: string,
  projectId: string | null,
  environment: string,
  opts: { lock?: boolean } = {},
): Promise<SecretRow | undefined> {
  let query = liveSecrets(trx)
    .select(SECRET_COLUMNS)
    .where('name', '=', name)
    .where('environment', '=', environment)
    .where((eb) => (projectId === null ? eb('project_id', 'is', null) : eb('project_id', '=', projectId)))
  if (opts.lock) query = query.forNoKeyUpdate()
  return query.executeTakeFirst()
}

async function requireSecret(trx: Trx, name: string, scope: SecretScope, opts: { lock?: boolean } = {}) {
  const projectId = await projectIdOf(trx, scope.project)
  const row = await findSecret(trx, name, projectId, scope.environment, opts)
  return row ?? fail('DR201', { kind: 'secret', key: name })
}

/**
 * The tenant's live data key, unwrapped, counted for one more encryption. A key past its encryptions or age is
 * retired and a new one made under the vault's KEK. The tenant row is locked first, so two writers never make two
 * live keys (kek_data_keys_live would refuse the second).
 */
async function liveDataKey(trx: Trx, vault: Vault, tenantId: string): Promise<{ id: string; key: Buffer }> {
  const kek = vault.kek()
  await trx.selectFrom('tenants').select('id').where('id', '=', tenantId).forNoKeyUpdate().executeTakeFirstOrThrow()
  const live = await trx
    .selectFrom('kek_data_keys')
    .select(['id', 'wrapped_key', 'kek_ref', 'encryptions'])
    .select(sql<boolean>`created_at < now() - make_interval(days => ${DATA_KEY_MAX_AGE_DAYS})`.as('old'))
    .where('retired_at', 'is', null)
    .executeTakeFirst()
  if (live && !live.old && BigInt(live.encryptions) < BigInt(DATA_KEY_MAX_ENCRYPTIONS)) {
    // Wrapped by another KEK: a new data key would leave the old values readable by nobody, so this stops here.
    if (live.kek_ref !== kek.ref) fail('DR505')
    await trx
      .updateTable('kek_data_keys')
      .set({ encryptions: sql`encryptions + 1` })
      .where('id', '=', live.id)
      .execute()
    return { id: live.id, key: kek.unwrap(live.wrapped_key, dataKeyAad(tenantId, live.id)) }
  }
  if (live) {
    await trx.updateTable('kek_data_keys').set({ retired_at: sql`now()` }).where('id', '=', live.id).execute()
  }
  const id = randomUUID()
  const key = randomBytes(KEY_BYTES)
  await trx
    .insertInto('kek_data_keys')
    .values({
      id,
      tenant_id: tenantId,
      wrapped_key: kek.wrap(key, dataKeyAad(tenantId, id)),
      kek_provider: kek.provider,
      kek_ref: kek.ref,
      encryptions: 1,
    })
    .execute()
  return { id, key }
}

/** The plaintext of `row`; DR505 when its data key was wrapped by a KEK this vault does not hold. */
async function decrypt(trx: Trx, vault: Vault, tenantId: string, row: SecretRow): Promise<Buffer> {
  const kek = vault.kek()
  const dataKey = await trx
    .selectFrom('kek_data_keys')
    .select(['wrapped_key', 'kek_ref'])
    .where('id', '=', row.data_key_id)
    .executeTakeFirstOrThrow()
  if (dataKey.kek_ref !== kek.ref) fail('DR505')
  const key = kek.unwrap(dataKey.wrapped_key, dataKeyAad(tenantId, row.data_key_id))
  try {
    const aad = valueAad({
      tenantId,
      projectId: row.project_id,
      name: row.name,
      environment: row.environment,
      version: row.version,
    })
    return open(key, aad, { ciphertext: row.ciphertext, nonce: row.nonce })
  } finally {
    key.fill(0)
  }
}

async function encrypt(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  address: { projectId: string | null; name: string; environment: string; version: number },
  bytes: Buffer,
) {
  const dataKey = await liveDataKey(trx, vault, tenantId)
  try {
    const sealed = seal(dataKey.key, valueAad({ tenantId, ...address }), bytes)
    return { ciphertext: sealed.ciphertext, nonce: sealed.nonce, data_key_id: dataKey.id }
  } finally {
    dataKey.key.fill(0)
  }
}

/**
 * Stores `value` as secret `name` of `scope`: a new secret at version 1, or, when one is live, its next version
 * (`mustExist` makes a missing one DR201; that is `rotate`). Human members only (DR453).
 */
export function setSecret(
  ctx: Ctx,
  vault: Vault,
  input: { name: string; scope: SecretScope; value: string; mustExist?: boolean; kind?: SecretKind },
): Promise<SecretView> {
  requireHuman(ctx, 'set a secret')
  const bytes = checkValue(input.value, input.kind)
  const { name, scope } = input
  return run(ctx, async (trx) => {
    const projectId = await projectIdOf(trx, scope.project)
    const existing = await findSecret(trx, name, projectId, scope.environment, { lock: true })
    if (!existing && input.mustExist) fail('DR201', { kind: 'secret', key: name })
    const version = (existing?.version ?? 0) + 1
    const address = { projectId, name, environment: scope.environment, version }
    // A new version keeps the kind unless one is given: `secret rotate` of a browser login stays a browser login.
    const kind = input.kind ?? existing?.kind ?? 'value'
    if (kind !== input.kind) checkValue(input.value, kind).fill(0)
    const sealed = await encrypt(trx, vault, ctx.tenantId, address, bytes)
    bytes.fill(0)
    if (existing) {
      await trx
        .updateTable('secrets')
        // A value set by hand is nobody's to refresh, and its end is not known (0041).
        .set({
          ...sealed,
          kind,
          version,
          rotated_by: ctx.actor.id,
          rotated_at: sql`now()`,
          expires_at: null,
          managed_by: null,
        })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await trx
        .insertInto('secrets')
        .values({
          tenant_id: ctx.tenantId,
          project_id: projectId,
          name,
          environment: scope.environment,
          kind,
          version,
          created_by: ctx.actor.id,
          ...sealed,
        })
        .execute()
    }
    return (await secretViews(trx, { name, projectId, environment: scope.environment }))[0]
  })
}

/** Soft-deletes secret `name` of `scope`, overwriting its ciphertext; grants and uses stay for history. Humans only. */
export function removeSecret(ctx: Ctx, name: string, scope: SecretScope): Promise<{ name: string }> {
  requireHuman(ctx, 'remove a secret')
  return run(ctx, async (trx) => {
    const row = await requireSecret(trx, name, scope, { lock: true })
    await trx
      .updateTable('secrets')
      .set({ ciphertext: Buffer.alloc(0), nonce: Buffer.alloc(0), deleted_at: sql`now()` })
      .where('id', '=', row.id)
      .execute()
    return { name }
  })
}

async function subjectOf(trx: Trx, input: SubjectInput): Promise<{ subject: GrantSubject; label: string }> {
  if ('jobType' in input) {
    const project = await findProject(trx, input.jobType.project)
    const jobType = await findJobType(trx, project.id, input.jobType.key)
    return { subject: { kind: 'job_type', jobTypeId: jobType.id }, label: `job type ${jobType.key}` }
  }
  if ('member' in input) {
    const member = await findMember(trx, input.member)
    return { subject: { kind: 'member', memberId: member.id }, label: `member ${input.member}` }
  }
  if ('flowNode' in input) {
    const { flow, node } = input.flowNode
    return { subject: { kind: 'flow_node', flow, node }, label: `code node ${node} of flow ${flow}` }
  }
  return { subject: { kind: 'provider', provider: input.provider }, label: `provider ${input.provider}` }
}

/** Grants secret `name` of `scope` to `subject`; granting again is a no-op. Humans only (DR453). */
export function grantSecret(
  ctx: Ctx,
  name: string,
  scope: SecretScope,
  input: SubjectInput,
): Promise<{ name: string; subject: string }> {
  requireHuman(ctx, 'grant a secret')
  return run(ctx, async (trx) => {
    const secret = await requireSecret(trx, name, scope)
    const { subject, label } = await subjectOf(trx, input)
    await trx
      .insertInto('secret_grants')
      .values({ tenant_id: ctx.tenantId, secret_id: secret.id, created_by: ctx.actor.id, ...subjectColumns(subject) })
      .onConflict((oc) => oc.doNothing())
      .execute()
    return { name, subject: label }
  })
}

/** Removes the grant of secret `name` to `subject`; DR201 kind grant when there is none. Humans only (DR453). */
export function revokeGrant(
  ctx: Ctx,
  name: string,
  scope: SecretScope,
  input: SubjectInput,
): Promise<{ name: string; subject: string }> {
  requireHuman(ctx, 'revoke a secret grant')
  return run(ctx, async (trx) => {
    const secret = await requireSecret(trx, name, scope)
    const { subject, label } = await subjectOf(trx, input)
    const columns = subjectColumns(subject)
    const removed = await trx
      .deleteFrom('secret_grants')
      .where('secret_id', '=', secret.id)
      .where('subject_kind', '=', columns.subject_kind)
      .where((eb) =>
        eb.and([
          columns.job_type_id === null ? eb('job_type_id', 'is', null) : eb('job_type_id', '=', columns.job_type_id),
          columns.member_id === null ? eb('member_id', 'is', null) : eb('member_id', '=', columns.member_id),
          columns.provider === null ? eb('provider', 'is', null) : eb('provider', '=', columns.provider),
          columns.flow_key === null ? eb('flow_key', 'is', null) : eb('flow_key', '=', columns.flow_key),
          columns.node_id === null ? eb('node_id', 'is', null) : eb('node_id', '=', columns.node_id),
        ]),
      )
      .executeTakeFirst()
    if (removed.numDeletedRows === 0n) fail('DR201', { kind: 'grant', key: `${name} to ${label}` })
    return { name, subject: label }
  })
}

// Every live secret matching `filter`, oldest first, with its grants and last use. Values are never selected.
async function secretViews(
  trx: Trx,
  filter: { name?: string; projectId?: string | null; environment?: string } = {},
): Promise<SecretView[]> {
  const rows = await trx
    .selectFrom('secrets as s')
    .leftJoin('projects as p', 'p.id', 's.project_id')
    .innerJoin('members as c', 'c.id', 's.created_by')
    .leftJoin('members as r', 'r.id', 's.rotated_by')
    .select([
      's.id',
      's.name',
      's.environment',
      's.kind',
      's.version',
      's.created_at',
      's.rotated_at',
      's.expires_at',
      's.managed_by',
      'p.key as project',
      'c.name as created_by',
      'r.name as rotated_by',
    ])
    .select((eb) =>
      eb
        .selectFrom('secret_uses as u')
        .select((u) => u.fn.max('u.at').as('at'))
        .whereRef('u.secret_id', '=', 's.id')
        .as('last_used_at'),
    )
    .select(
      sql<boolean>`coalesce((select max(u.at) from secret_uses u where u.secret_id = s.id), coalesce(s.rotated_at, s.created_at)) < now() - make_interval(days => ${UNUSED_DAYS})`.as(
        'unused',
      ),
    )
    .where('s.deleted_at', 'is', null)
    .$if(filter.name !== undefined, (q) => q.where('s.name', '=', filter.name as string))
    .$if(filter.environment !== undefined, (q) => q.where('s.environment', '=', filter.environment as string))
    .$if(filter.projectId !== undefined, (q) =>
      q.where((eb) =>
        filter.projectId === null
          ? eb('s.project_id', 'is', null)
          : eb('s.project_id', '=', filter.projectId as string),
      ),
    )
    .orderBy('s.created_at')
    .orderBy('s.id')
    .execute()
  if (rows.length === 0) return []
  const grants = await trx
    .selectFrom('secret_grants as g')
    .innerJoin('members as c', 'c.id', 'g.created_by')
    .leftJoin('job_types as jt', 'jt.id', 'g.job_type_id')
    .leftJoin('members as m', 'm.id', 'g.member_id')
    .select(['g.secret_id', 'g.subject_kind', 'g.provider', 'g.flow_key', 'g.node_id', 'g.created_at'])
    .select(['jt.key as job_type', 'm.name as member'])
    .select('c.name as created_by')
    .where(
      'g.secret_id',
      'in',
      rows.map((row) => row.id),
    )
    .orderBy('g.created_at')
    .execute()
  const iso = (at: Date | string | null) => (at === null ? null : new Date(at).toISOString())
  return rows.map((row) => ({
    name: row.name,
    project: row.project,
    environment: row.environment,
    kind: row.kind,
    version: row.version,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
    rotatedBy: row.rotated_by,
    rotatedAt: iso(row.rotated_at),
    expiresAt: iso(row.expires_at),
    managedBy: row.managed_by,
    lastUsedAt: iso(row.last_used_at as Date | string | null),
    unused: row.unused,
    grants: grants
      .filter((g) => g.secret_id === row.id)
      .map((g) => ({
        kind: g.subject_kind,
        subject:
          g.subject_kind === 'job_type'
            ? `${g.job_type}`
            : g.subject_kind === 'member'
              ? `${g.member}`
              : g.subject_kind === 'flow_node'
                ? `${g.flow_key}/${g.node_id}`
                : `${g.provider}`,
        createdBy: g.created_by,
        createdAt: new Date(g.created_at).toISOString(),
      })),
  }))
}

/** Every live secret of the tenant, or of one project with `project` (null: tenant-wide only). No values. */
export function listSecrets(ctx: TenantCtx, opts: { project?: string | null } = {}): Promise<SecretView[]> {
  return run(ctx, async (trx) => {
    const projectId = opts.project === undefined ? undefined : await projectIdOf(trx, opts.project)
    return secretViews(trx, { projectId })
  })
}

/** The uses of secret `name` of `scope`, newest first, at most `limit`. */
export function listUses(ctx: TenantCtx, name: string, scope: SecretScope, limit = 100): Promise<UseView[]> {
  return run(ctx, async (trx) => {
    const secret = await requireSecret(trx, name, scope)
    const rows = await trx
      .selectFrom('secret_uses as u')
      .leftJoin('tasks as t', 't.id', 'u.task_id')
      .leftJoin('members as m', 'm.id', 'u.member_id')
      .select(['u.version', 'u.at', 'u.run_id', 'u.provider', 'u.tool', 't.key as task', 'm.name as member'])
      .where('u.secret_id', '=', secret.id)
      .orderBy('u.at', 'desc')
      .orderBy('u.id', 'desc')
      .limit(limit)
      .execute()
    return rows.map((row) => ({
      version: row.version,
      at: new Date(row.at).toISOString(),
      run: row.run_id,
      task: row.task,
      member: row.member,
      provider: row.provider,
      tool: row.tool,
    }))
  })
}

// The secret a run of project `projectId` resolves for `want`: the project's own wins over the tenant-wide one.
function runSecret(trx: Trx, projectId: string, want: { name: string; environment: string }) {
  return liveSecrets(trx)
    .select(SECRET_COLUMNS)
    .where('name', '=', want.name)
    .where('environment', '=', want.environment)
    .where((eb) => eb.or([eb('project_id', '=', projectId), eb('project_id', 'is', null)]))
    .orderBy(sql`project_id is null`)
    .executeTakeFirst()
}

/**
 * A secret job type `key` declares that its runs could not resolve today: `missing` when the vault has none of that
 * name and environment (DR201 at dispatch), else the one a run would get (`project` its project key, null when
 * tenant-wide) without a grant to the job type (DR403).
 */
export type UngrantedSecret = { name: string; environment: string; missing: boolean; project: string | null }

/**
 * The declared secrets of job type `key` that its runs would fail on, checked as resolveRunSecrets checks them. Read
 * after `jobtype set` so a job type whose grants were forgotten is reported then, not at its first run (F-0032).
 */
export function ungrantedJobTypeSecrets(
  ctx: TenantCtx,
  projectKey: string,
  key: string,
  wanted: readonly JobTypeSecret[],
): Promise<UngrantedSecret[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const jobType = await findJobType(trx, project.id, key)
    const out: UngrantedSecret[] = []
    for (const want of wanted) {
      const row = await runSecret(trx, project.id, want)
      const at = { name: want.name, environment: want.environment }
      if (!row) out.push({ ...at, missing: true, project: null })
      else if (!(await isGranted(trx, row.id, { kind: 'job_type', jobTypeId: jobType.id }))) {
        out.push({ ...at, missing: false, project: row.project_id === null ? null : projectKey })
      }
    }
    return out
  })
}

/** One variable a run gets: `name` the variable, `secret` the vault name its redaction marker shows. */
export type SecretEnv = { name: string; secret: string; value: string }

export type RunSecretsInput = {
  runId: string
  projectId: string
  jobTypeId: string
  jobTypeKey: string
  taskId: string | null
  // The member who made the job (jobs.created_by), recorded as the use's member.
  memberId: string
  wanted: readonly RunSecretWant[]
}

/**
 * One secret a run asks for: the job type's own, or with `provider` one its agent runtime's manifest names, which is
 * checked against a grant to that provider instead of the job type (P4 design §2.A 4). `optional` (a provider's only):
 * the secrets so marked make up the agent runtime's login, of which a run gets one kind (see
 * resolveRunSecrets); none present or granted is not an error, the run uses the machine's login.
 */
export type RunSecretWant = JobTypeSecret & {
  provider?: string
  optional?: boolean
  // A code node's secret (flows/code-node.ts): checked against a grant to that node instead of the job type.
  flowNode?: { flow: string; node: string }
}

/** The agent login a run's secrets would be ambiguous or incomplete about: refused, never guessed, since a guess bills the wrong account. */
export class LoginConflictError extends Error {}

const GATEWAY_URL = 'claude-gateway-url'
const GATEWAY_TOKEN = 'claude-gateway-token'
const OAUTH_TOKEN = 'claude-oauth-token'

/**
 * Keeps one agent login among the optional wants found. The login is the most specific scope holding any of the three
 * secrets (the project's, else the tenant's), whole: a tenant's gateway pair is never completed with a project's token.
 * At that scope it is either the OAuth token or the gateway's url and token together; any other mix throws.
 */
function keepOneLogin(found: { want: RunSecretWant; row: SecretRow }[]): void {
  const logins = found.filter((entry) => entry.want.optional)
  const ofProject = logins.filter((entry) => entry.row.project_id !== null)
  const kept = ofProject.length > 0 ? ofProject : logins
  const has = (name: string) => kept.some((entry) => entry.want.name === name)
  const scope = ofProject.length > 0 ? "the project's" : "the tenant's"
  if (has(OAUTH_TOKEN) && (has(GATEWAY_URL) || has(GATEWAY_TOKEN))) {
    throw new LoginConflictError(
      `${scope} agent login is both ${OAUTH_TOKEN} and the gateway; keep one kind at that scope`,
    )
  }
  if (has(GATEWAY_URL) !== has(GATEWAY_TOKEN)) {
    throw new LoginConflictError(
      `${scope} gateway login has only ${has(GATEWAY_URL) ? GATEWAY_URL : GATEWAY_TOKEN}; ${GATEWAY_URL} and ${GATEWAY_TOKEN} must both be set and granted to claude-code at the same scope`,
    )
  }
  for (const entry of logins) {
    if (!kept.includes(entry)) found.splice(found.indexOf(entry), 1)
  }
}

/**
 * The values run `runId` gets for the secrets it asks for (its job type's, and its agent runtime's), as
 * `{name: env var, secret, value}`, plus the resolved pairs for its redactor; every resolution is a secret_uses row,
 * naming the provider for a provider's. A secret resolves to the project's of that name and environment, else the
 * tenant-wide one (DR201 kind secret when neither exists); without a grant to the job type (or to the provider, for a
 * provider's) it is DR403, a browser login is DR458, and past its `expires_at` DR320, before any value is decrypted. DR505 when the KEK is
 * missing or another.
 */
export async function resolveRunSecrets(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  input: RunSecretsInput,
): Promise<{ env: SecretEnv[]; resolved: Resolved[] }> {
  const found: { want: RunSecretWant; row: SecretRow }[] = []
  for (const want of input.wanted) {
    const row = await runSecret(trx, input.projectId, want)
    if (!row && want.optional) continue
    if (!row) fail('DR201', { kind: 'secret', key: want.name })
    // A tenant may hold the same name for another provider (anthropic-api-key for anthropic-api): without a grant to
    // this runtime it is not its login, and must not turn its runs into a DR403.
    if (want.optional && !(await isGranted(trx, row.id, { kind: 'provider', provider: want.provider ?? '' }))) continue
    // A login is granted to the same job type subject, for the hub to type into one site (engines/browser/logins.ts).
    // In the run's environment the agent would read it whole, which is what the hub keeps it from.
    if (row.kind === 'browser_login') {
      fail('DR458', { name: want.name, reason: "it goes to the machine's hub only, never into a run's environment" })
    }
    const subject: GrantSubject = want.flowNode
      ? { kind: 'flow_node', ...want.flowNode }
      : want.provider === undefined
        ? { kind: 'job_type', jobTypeId: input.jobTypeId }
        : { kind: 'provider', provider: want.provider }
    if (!(await isGranted(trx, row.id, subject))) {
      const named = want.flowNode
        ? `code node ${want.flowNode.node} of flow ${want.flowNode.flow}`
        : want.provider === undefined
          ? `job type ${input.jobTypeKey}`
          : `provider ${want.provider}`
      fail('DR403', { name: want.name, subject: named })
    }
    // A run handed a dead token would fail on its first call to the service, far from the cause.
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now()) {
      fail('DR320', { name: want.name, at: new Date(row.expires_at).toISOString() })
    }
    found.push({ want, row })
  }
  keepOneLogin(found)
  const env: SecretEnv[] = []
  const resolved: Resolved[] = []
  // Every value first: a DR505 halfway leaves no use row for a run that got nothing.
  for (const { want, row } of found) {
    const value = (await decrypt(trx, vault, tenantId, row)).toString('utf8')
    env.push({ name: want.as, secret: want.name, value })
    resolved.push({ name: want.name, value })
  }
  for (const { want, row } of found) {
    await trx
      .insertInto('secret_uses')
      .values({
        tenant_id: tenantId,
        secret_id: row.id,
        version: row.version,
        run_id: input.runId,
        task_id: input.taskId,
        member_id: input.memberId,
        provider: want.provider ?? null,
      })
      .execute()
  }
  vault.remember(input.runId, resolved)
  return { env, resolved }
}

/**
 * What a run's output is searched for once it used `value` of secret `name`: the value, and for a browser login its
 * username, password and session values, which a page or the agent prints apart from the JSON they are stored in.
 * Parts under the redactor's shortest form are not searched here; the hub keeps them out of its own answers at any
 * length (engines/browser/engine.ts).
 */
export function redactedValues(name: string, kind: SecretKind, value: string): Resolved[] {
  if (kind !== 'browser_login' || browserLoginProblem(value) !== null) return [{ name, value }]
  const login = JSON.parse(value) as BrowserLogin
  const parts =
    'state' in login
      ? [
          ...login.state.cookies.map((cookie) => cookie.value),
          ...login.state.origins.flatMap((origin) => origin.localStorage.map((item) => item.value)),
        ]
      : [login.username, login.password]
  return [{ name, value }, ...parts.filter((part) => part !== '').map((part) => ({ name, value: part }))]
}

/**
 * The redactor of run `runId`'s output: the values resolved for it in this process, else the current versions of the
 * secrets its uses name (a restarted control plane). A secret rotated or removed since its use is no longer readable
 * and is left to the executor's redaction. DR505 when the run used secrets and the KEK is missing: its output must
 * not be stored unredacted, so the caller fails the event and the executor sends it again later.
 */
export function runRedactor(ctx: TenantCtx, vault: Vault, runId: string): Promise<Redactor> {
  requireRunId(runId)
  const known = vault.remembered(runId)
  if (known) return Promise.resolve(known)
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('secret_uses as u')
      .innerJoin('secrets as s', (join) => join.onRef('s.id', '=', 'u.secret_id').onRef('s.version', '=', 'u.version'))
      .select(SECRET_COLUMNS.map((column) => `s.${column}` as const))
      .where('u.run_id', '=', runId)
      .where('s.deleted_at', 'is', null)
      .distinct()
      .execute()
    const resolved: Resolved[] = []
    for (const row of rows) {
      resolved.push(
        ...redactedValues(row.name, row.kind, (await decrypt(trx, vault, ctx.tenantId, row)).toString('utf8')),
      )
    }
    vault.remember(runId, resolved)
    // The remembered one also holds the values handed over after the Offer (vault.ts rememberHandedOver).
    return vault.remembered(runId) ?? redactor(resolved)
  })
}

export type ProviderSecretInput = {
  name: string
  provider: string
  // A hub tool, or what read it outside a run (the webhook intake: `webhook-pull`, `reconcile`).
  tool: string
  // Null outside a run: a member's read from the web (engines/hub/calls.ts memberReadCaller) or the webhook intake
  // (engines/webhooks/io.ts). Null projectId: the tenant-wide secret only.
  runId: string | null
  projectId: string | null
  taskId: string | null
  memberId: string | null
  // Set when the value acts as a person (a web merge): the row read must be this member's login (its rotator, else
  // its creator), else DR459, missing row included. Owner and ciphertext come from one row read, so a login stored in
  // between cannot swap the token after the check.
  ownedBy?: string
}

/**
 * The value of secret `name` for a hub provider's call (engines/hub/calls.ts) or the webhook intake
 * (engines/webhooks/io.ts): the project's secret of that name in
 * environment `default`, else the tenant-wide one (DR201 kind secret), granted to the provider (DR403 otherwise),
 * recorded as a secret_uses row naming the run, the provider and the tool. The value stays in the control plane: it
 * goes into the provider's request and nowhere else.
 */
export async function resolveProviderSecret(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  input: ProviderSecretInput,
): Promise<Resolved> {
  const row = await liveSecrets(trx)
    .select([...SECRET_COLUMNS, 'created_by', 'rotated_by'])
    .where('name', '=', input.name)
    .where('environment', '=', 'default')
    .where((eb) =>
      input.projectId === null
        ? eb('project_id', 'is', null)
        : eb.or([eb('project_id', '=', input.projectId), eb('project_id', 'is', null)]),
    )
    .orderBy(sql`project_id is null`)
    .executeTakeFirst()
  if (input.ownedBy !== undefined && (row?.rotated_by ?? row?.created_by) !== input.ownedBy) {
    fail('DR459', { provider: input.provider })
  }
  if (!row) fail('DR201', { kind: 'secret', key: input.name })
  if (!(await isGranted(trx, row.id, { kind: 'provider', provider: input.provider }))) {
    fail('DR403', { name: input.name, subject: `provider ${input.provider}` })
  }
  const value = (await decrypt(trx, vault, tenantId, row)).toString('utf8')
  await trx
    .insertInto('secret_uses')
    .values({
      tenant_id: tenantId,
      secret_id: row.id,
      version: row.version,
      run_id: input.runId,
      task_id: input.taskId,
      member_id: input.memberId,
      provider: input.provider,
      tool: input.tool,
    })
    .execute()
  return { name: input.name, value }
}

/** A secret read for a machine tool (engines/browser/logins.ts): its value and what its use row needs. */
export type GrantedSecret = { id: string; kind: SecretKind; version: number; value: string }

/**
 * The value of secret `name` (the project's in environment `default`, else the tenant-wide one; DR201 kind secret)
 * when one of `subjects` holds a grant on it, else DR403 naming `label`. Writes no use row: the caller checks what
 * the value is for first and records the use with recordSecretUse only when it hands the value on.
 */
export async function grantedSecret(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  input: { name: string; projectId: string; subjects: GrantSubject[]; label: string },
): Promise<GrantedSecret> {
  const row = await runSecret(trx, input.projectId, { name: input.name, environment: 'default' })
  if (!row) return fail('DR201', { kind: 'secret', key: input.name })
  let granted = false
  for (const subject of input.subjects) granted ||= await isGranted(trx, row.id, subject)
  if (!granted) fail('DR403', { name: input.name, subject: input.label })
  const value = (await decrypt(trx, vault, tenantId, row)).toString('utf8')
  return { id: row.id, kind: row.kind, version: row.version, value }
}

/** One secret_uses row: `secret` was handed to a provider's tool for a run, or (no run) to a member's browser drawer. */
export async function recordSecretUse(
  trx: Trx,
  tenantId: string,
  secret: Pick<GrantedSecret, 'id' | 'version'>,
  use: { runId: string | null; taskId: string | null; memberId: string; provider: string; tool: string },
): Promise<void> {
  await trx
    .insertInto('secret_uses')
    .values({
      tenant_id: tenantId,
      secret_id: secret.id,
      version: secret.version,
      run_id: use.runId,
      task_id: use.taskId,
      member_id: use.memberId,
      provider: use.provider,
      tool: use.tool,
    })
    .execute()
}

/**
 * Stores a new secret `name` of project `projectId` (environment `default`) made by a run, not a human: a browser
 * login a run saved (engines/browser/logins.ts). It gets no grant, so nothing can use it until a human grants it.
 * DR327 when a live secret of that name exists in the project or tenant-wide: a run never writes over a value
 * someone set or granted, nor shadows a tenant-wide one. Values are checked as `secret set` checks them.
 */
export async function createRunSecret(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  input: { name: string; projectId: string; kind: SecretKind; value: string; createdBy: string },
): Promise<void> {
  const bytes = checkValue(input.value, input.kind)
  // Locks the tenant row (liveDataKey does too) before the check, so two saves of one name do not both pass it.
  await trx.selectFrom('tenants').select('id').where('id', '=', tenantId).forNoKeyUpdate().executeTakeFirstOrThrow()
  if (await runSecret(trx, input.projectId, { name: input.name, environment: 'default' })) {
    fail('DR327', { name: input.name })
  }
  const address = { projectId: input.projectId, name: input.name, environment: 'default', version: 1 }
  const sealed = await encrypt(trx, vault, tenantId, address, bytes)
  bytes.fill(0)
  await trx
    .insertInto('secrets')
    .values({
      tenant_id: tenantId,
      project_id: input.projectId,
      name: input.name,
      environment: 'default',
      kind: input.kind,
      version: 1,
      created_by: input.createdBy,
      ...sealed,
    })
    .execute()
}

/**
 * Which of `names` the run's project cannot use from `provider` right now: no live secret of that name (project or
 * tenant-wide, environment default), or one not granted to the provider. For the integrations list; reads no value.
 */
export async function missingProviderSecrets(
  trx: Trx,
  provider: string,
  names: readonly string[],
  projectId: string | null,
): Promise<string[]> {
  const missing: string[] = []
  for (const name of names) {
    const row = await liveSecrets(trx)
      .select('id')
      .where('name', '=', name)
      .where('environment', '=', 'default')
      .where((eb) =>
        projectId === null
          ? eb('project_id', 'is', null)
          : eb.or([eb('project_id', '=', projectId), eb('project_id', 'is', null)]),
      )
      .orderBy(sql`project_id is null`)
      .executeTakeFirst()
    if (!row || !(await isGranted(trx, row.id, { kind: 'provider', provider }))) missing.push(name)
  }
  return missing
}

/**
 * The current value of vault secret `name` among those run `runId` used, or null when it used none of that name or
 * the secret is gone. For the control plane's own use of a run's secret after its dispatch: a model batch polls its
 * provider with the credential its runs resolved (engines/agent-runtime/batches.ts). A rotation since the use gives
 * the new value, as the old one may no longer be valid; no new use row is written, the resolution already made one.
 */
export async function runSecretValue(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  runId: string,
  name: string,
): Promise<string | null> {
  const row = await trx
    .selectFrom('secret_uses as u')
    .innerJoin('secrets as s', 's.id', 'u.secret_id')
    .select(SECRET_COLUMNS.map((column) => `s.${column}` as const))
    .where('u.run_id', '=', runId)
    .where('s.name', '=', name)
    .where('s.deleted_at', 'is', null)
    .limit(1)
    .executeTakeFirst()
  return row ? (await decrypt(trx, vault, tenantId, row)).toString('utf8') : null
}

/** A value a provider derived for the tenant (engines/credentials): a login's token or its refresh token. */
export type ManagedSecretInput = {
  name: string
  value: string
  // When the value stops working; null when the service gives it no end.
  expiresAt: Date | null
  // The provider that rewrites it (secrets.managed_by) and, with `grantProvider`, the one granted to read it.
  managedBy: string
  // The human whose login it comes from: the secret's creator, or the member of a rotation.
  memberId: string
  grantProvider?: boolean
  // Refresh only: the version the refresh read. A secret changed since (a new login, a hand-set value) is kept and
  // this write is skipped, so a slow refresh never overwrites a newer login.
  expectVersion?: number
}

/**
 * Writes tenant-wide secret `name` for a provider without a human actor: the login a human member started
 * (engines/credentials/service.ts checks the human) and the refresh loop that keeps its token fresh. Returns the
 * version written, or null when `expectVersion` no longer matches. Values are checked as `secret set` checks them
 * (DR105, DR101).
 */
export async function storeManagedSecret(
  trx: Trx,
  vault: Vault,
  tenantId: string,
  input: ManagedSecretInput,
): Promise<number | null> {
  const bytes = checkValue(input.value)
  const existing = await findSecret(trx, input.name, null, 'default', { lock: true })
  if (input.expectVersion !== undefined && existing?.version !== input.expectVersion) return null
  const version = (existing?.version ?? 0) + 1
  const address = { projectId: null, name: input.name, environment: 'default', version }
  const sealed = await encrypt(trx, vault, tenantId, address, bytes)
  bytes.fill(0)
  const managed = { expires_at: input.expiresAt, managed_by: input.managedBy }
  let secretId: string
  if (existing) {
    secretId = existing.id
    await trx
      .updateTable('secrets')
      .set({ ...sealed, ...managed, version, rotated_by: input.memberId, rotated_at: sql`now()` })
      .where('id', '=', existing.id)
      .execute()
  } else {
    const inserted = await trx
      .insertInto('secrets')
      .values({
        tenant_id: tenantId,
        project_id: null,
        name: input.name,
        environment: 'default',
        version,
        created_by: input.memberId,
        ...sealed,
        ...managed,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    secretId = inserted.id
  }
  if (input.grantProvider) {
    await trx
      .insertInto('secret_grants')
      .values({
        tenant_id: tenantId,
        secret_id: secretId,
        created_by: input.memberId,
        ...subjectColumns({ kind: 'provider', provider: input.managedBy }),
      })
      .onConflict((oc) => oc.doNothing())
      .execute()
  }
  return version
}

/**
 * A provider-kept tenant-wide token that ends before the refresh horizon (engines/credentials/loop.ts), with the
 * version of the refresh token kept beside it.
 */
export type DueSecret = { version: number; expiresAt: Date; memberId: string; refreshVersion: number }

/**
 * Tenant-wide secret `name` kept by `provider` when it expires before `before`, and its refresh token `refreshName`
 * (kept by the same provider), else null. Reads no value. Both rows are locked for share until `trx` ends, so a
 * login cannot replace either between this read and the refresh token's value read in the same transaction: the
 * refresh then sends exactly the refresh token whose version it holds.
 */
export async function dueManagedSecret(
  trx: Trx,
  provider: string,
  name: string,
  refreshName: string,
  before: Date,
): Promise<DueSecret | null> {
  const rows = await liveSecrets(trx)
    .select(['name', 'version', 'expires_at', 'created_by', 'rotated_by'])
    .where('name', 'in', [name, refreshName])
    .where('environment', '=', 'default')
    .where('project_id', 'is', null)
    .where('managed_by', '=', provider)
    .forShare()
    .execute()
  const token = rows.find((row) => row.name === name)
  const refresh = rows.find((row) => row.name === refreshName)
  if (!token || !refresh || token.expires_at === null) return null
  const expiresAt = new Date(token.expires_at)
  if (expiresAt >= before) return null
  return {
    version: token.version,
    expiresAt,
    memberId: token.rotated_by ?? token.created_by,
    refreshVersion: refresh.version,
  }
}
