import { createHash, randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { type Kysely, sql } from 'kysely'
import type { ArtifactKind, ArtifactVisibility, Database } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { toolRefusal } from '../../policy/hub.ts'
import { isUuid, requireRunId } from '../../runs/view.ts'
import { type Resolved, redactor } from '../../secrets/redact.ts'
import { missingProviderSecrets, resolveProviderSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { assertUnder, storageBytesUsed } from '../../tenancy/limits.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { audit } from '../hub/calls.ts'
import type { ProviderRequest } from '../hub/contract.ts'
import { argsDigest } from '../hub/digest.ts'
import { auditUrl } from '../hub/http.ts'
import { type ProviderSettings, providerSettings } from '../hub/settings.ts'
import type { HubCaller } from '../hub/tokens.ts'
import { findStorageProvider, storageProvidersFor } from '../registry.ts'
import type { BytesAnswer, BytesRequest, StorageIo, StorageProvider } from './contract.ts'
import {
  ARTIFACT_KINDS,
  ARTIFACT_PUBLISH_TOOL,
  ARTIFACT_TOOL,
  ARTIFACT_VISIBILITIES,
  MAX_ARTIFACT_BYTES,
} from './tool.ts'

// Artifacts (P4-T07, P4 design §2.E 27; table in migrations/0048_artifacts.ts). A run uploads through its machine's
// hub (tool.ts); the control plane decides everything here: whether the run may (its job type's hub block names the
// `artifact` family), whether the kind may have the visibility asked (HAR files and traces never unlisted, only
// screenshots and diffs may be), which provider keeps the bytes, the object key and when the artifact expires. Each
// upload is a hub_calls row like any tool call, refused ones included. Members read the gallery by run or task and the
// bytes of a private artifact through the control plane, inside their tenant; an unlisted artifact is read at its URL.

// cx-prints' lifecycle for images meant for pull request bodies (the criterion's 15 days).
export const UNLISTED_DAYS = 15
// Private artifacts outlive the runs' log segments (14 days) by a little, so a run's evidence can still be compared
// when its follow-up runs. Every upload expires, a baseline included: only a human approving it as a visual baseline
// clears its expiry (visual/service.ts), so no run can mint pictures that are kept forever.
export const PRIVATE_DAYS = 30
// The kinds an unlisted URL may expose: pictures of a screen and of a change. HAR files and traces carry cookies and
// tokens; a video can show a typed secret; a baseline is the visual gate's own record.
export const UNLISTED_KINDS: readonly ArtifactKind[] = ['screenshot', 'diff']
// 16 random bytes: the 128-bit key prefix that keeps an unlisted URL from being guessed.
const KEY_BYTES = 16
const SWEEP_BATCH = 200
const REQUEST_TIMEOUT_MS = 120_000
const MAX_ERROR_ANSWER_BYTES = 64 * 1024

// By extension; anything else is served as a download. Never HTML or SVG: a page or a script served from the control
// plane's origin would run with a member's session.
const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  webm: 'video/webm',
  mp4: 'video/mp4',
  zip: 'application/zip',
  har: 'application/json',
  json: 'application/json',
  txt: 'text/plain',
  log: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
}
const OCTET = 'application/octet-stream'
// What a browser may show in place (the gallery viewer); every other type is sent as an attachment.
const INLINE = /^(image\/(png|jpeg|webp|gif)|video\/(webm|mp4)|text\/plain)$/
const IMAGE_TYPES = 'a PNG, JPEG, WebP or GIF image'

export const contentTypeOf = (name: string): string =>
  CONTENT_TYPES[/\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? OCTET

const startsWith = (bytes: Buffer, at: number, magic: string | number[]) =>
  bytes.subarray(at, at + magic.length).equals(Buffer.from(magic as string))

/**
 * The image type `bytes` are by their magic bytes, or null: never the name's word for it. What may be unlisted and how
 * an image is served come from here, so a page or a script named `.png` is not an image.
 */
export function imageTypeOf(bytes: Buffer): string | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (startsWith(bytes, 0, 'GIF87a') || startsWith(bytes, 0, 'GIF89a')) return 'image/gif'
  if (startsWith(bytes, 0, 'RIFF') && startsWith(bytes, 8, 'WEBP')) return 'image/webp'
  return null
}

/**
 * The content type an artifact is stored and served with: the image type its bytes prove, otherwise the name's, except
 * that a name claiming an image whose bytes are not one is served as a download.
 */
export function storedType(name: string, bytes: Buffer): string {
  const fromName = contentTypeOf(name)
  return imageTypeOf(bytes) ?? (fromName.startsWith('image/') ? OCTET : fromName)
}

export const isInline = (contentType: string): boolean => INLINE.test(contentType)

/** A name the gallery and an object key can carry: the base name with every other character as `-`, at most 120. */
export function artifactName(given: string): string {
  const cleaned = basename(given.replaceAll('\\', '/'))
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(-120)
  if (cleaned === '') fail('DR101', { path: '/name', reason: 'has no letter or digit a file name can keep' })
  return cleaned
}

/**
 * Why `kind` may not be stored with `visibility` (DR106), or null. `imageType` is imageTypeOf the bytes: an unlisted
 * artifact is a picture whatever it says it is, so a text diff, which can quote a secret from the change, stays
 * private. The table's checks repeat the kind and type rules.
 */
export function visibilityRefusal(
  kind: ArtifactKind,
  visibility: ArtifactVisibility,
  imageType: string | null,
): string | null {
  if (visibility === 'private') return null
  if (kind === 'har' || kind === 'trace')
    return 'HAR files and traces carry cookies and tokens, so they are always private'
  if (!UNLISTED_KINDS.includes(kind)) return `only ${UNLISTED_KINDS.join(' and ')} artifacts may be unlisted`
  if (imageType === null) return `an unlisted artifact must be ${IMAGE_TYPES} by its bytes, and these are not one`
  return null
}

/**
 * A fresh object key with a 128-bit random part. A private key starts with the tenant id, so one tenant's objects
 * share a directory; an unlisted key starts with the random part, so its public URL names no tenant, and ends with
 * the name, so a pull request reader sees what the image is.
 */
export function objectKey(tenantId: string, visibility: ArtifactVisibility, name: string): string {
  const random = randomBytes(KEY_BYTES).toString('hex')
  return visibility === 'private' ? `${tenantId}/${random}` : `${random}/${name}`
}

/** The address an unlisted artifact is read at: the control plane's own `/a/<key>`, each key segment encoded. */
export function unlistedUrl(publicUrl: string, key: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/a/${key.split('/').map(encodeURIComponent).join('/')}`
}

/** Days until an uploaded artifact of `visibility` expires. */
export function lifetimeDays(visibility: ArtifactVisibility): number {
  if (visibility === 'unlisted') return UNLISTED_DAYS
  return PRIVATE_DAYS
}

type Who = { runId: string | null; projectId: string | null; taskId: string | null; memberId: string }

async function readCapped(response: Response, cap: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > cap) {
      await reader.cancel()
      throw new Error(`answer over ${cap} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/**
 * The io of one storage operation: secrets read for `who` (secret_uses rows), requests bounded like a hub call's
 * (a timeout, no redirects, a capped answer) and kept for the audit row without query, headers or body.
 */
function ioFor(
  db: Kysely<Database>,
  vault: Vault,
  tenantId: string,
  provider: StorageProvider,
  settings: ProviderSettings,
  operation: string,
  who: Who,
  dataDir: string,
  resolved: Resolved[],
  requests: ProviderRequest[],
): StorageIo {
  const id = provider.manifest.id
  const failure = (reason: string): never => fail('DR506', { provider: id, tool: operation, reason })
  return {
    config: settings.config,
    dataDir,
    failure,
    secret: async (name) => {
      if (!provider.manifest.secrets.some((secret) => secret.name === name)) {
        fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
      }
      const secret = await withTenant(db, tenantId, (trx) =>
        resolveProviderSecret(trx, vault, tenantId, { name, provider: id, tool: operation, ...who }),
      )
      resolved.push(secret)
      return secret.value
    },
    request: async (request: BytesRequest): Promise<BytesAnswer> => {
      const entry: ProviderRequest = { method: request.method, url: auditUrl(request.url), status: null, ms: 0 }
      requests.push(entry)
      const started = performance.now()
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          // A copy: fetch's types take only an ArrayBuffer-backed view, and a Buffer may sit on a shared pool.
          body: request.body === undefined ? undefined : new Uint8Array(request.body),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        entry.status = response.status
        return {
          status: response.status,
          body: await readCapped(response, request.maxAnswerBytes ?? MAX_ERROR_ANSWER_BYTES),
        }
      } catch (err) {
        const name = (err as Error).name
        return failure(
          name === 'TimeoutError'
            ? `no answer within ${REQUEST_TIMEOUT_MS / 1000} s`
            : (err as Error).message.startsWith('answer over')
              ? (err as Error).message
              : 'the request failed before an answer (network, TLS or a redirect)',
        )
      } finally {
        entry.ms = Math.round(performance.now() - started)
      }
    },
  }
}

type Picked = { provider: StorageProvider; settings: ProviderSettings }

/** The first provider of `visibility` that is enabled and ready, or DR315 naming the first enabled one and its gap. */
async function pick(trx: Trx, visibility: ArtifactVisibility, projectId: string | null): Promise<Picked> {
  let first: { id: string; reason: string } | null = null
  for (const provider of storageProvidersFor(visibility)) {
    const settings = await providerSettings(trx, provider)
    if (!settings.enabled) continue
    const required = provider.manifest.secrets.filter((s) => s.optional !== true).map((s) => s.name)
    const missing = await missingProviderSecrets(trx, provider.manifest.id, required, projectId)
    const reason =
      provider.notReady?.(settings.config) ??
      (missing.length === 0
        ? null
        : `vault secret ${missing.join(', ')} is not set or not granted to provider ${provider.manifest.id}`)
    if (reason === null) return { provider, settings }
    first ??= { id: provider.manifest.id, reason }
  }
  return fail('DR315', {
    provider: first?.id ?? `storage (${visibility})`,
    reason: first?.reason ?? `no storage provider for ${visibility} artifacts is enabled`,
  })
}

export type ArtifactView = {
  id: string
  run: string
  task: string | null
  jobType: string
  kind: ArtifactKind
  name: string
  contentType: string
  sha256: string
  bytes: number
  visibility: ArtifactVisibility
  // The public address of an unlisted artifact; null for a private one, whose bytes are GET /artifacts/:id.
  url: string | null
  createdAt: string
  expiresAt: string | null
}

/**
 * The working directory of the caller's run (its job's cwd, as the executor started it): the hub uploads only files
 * under it or under the machine's artifact directory (hub/artifact-path.ts). DR454 for a caller with no run.
 */
export async function runWorkspace(db: Kysely<Database>, caller: HubCaller): Promise<{ cwd: string }> {
  const { runId } = caller
  if (runId === null) return fail('DR454')
  return withTenant(db, caller.tenantId, (trx) =>
    trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .select('j.cwd')
      .where('r.id', '=', runId)
      .executeTakeFirstOrThrow(),
  )
}

export type PutInput = { kind: string; name: string; visibility?: string; bytes: Buffer }

/**
 * Stores `input` as an artifact of the caller's run. DR455 when the run's job type does not list the `artifact`
 * family, DR101 for an unknown kind or visibility, an empty or oversized file or a name with nothing to keep, DR106
 * for a kind the visibility refuses, DR315 when no provider of the visibility is ready, DR506 when the provider fails.
 * Audited as a call of ARTIFACT_TOOL whatever the outcome.
 */
export async function putArtifact(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  caller: HubCaller,
  input: PutInput,
  // The server's public origin (config publicUrl): an unlisted artifact is read at `<publicUrl>/a/<key>`.
  publicUrl?: string,
): Promise<ArtifactView> {
  const started = performance.now()
  const requests: ProviderRequest[] = []
  const resolved: Resolved[] = []
  let providerId: string | null = null
  // The audit's risk: publish-external once the call asked for unlisted, refused or not.
  let tool: typeof ARTIFACT_TOOL | typeof ARTIFACT_PUBLISH_TOOL = ARTIFACT_TOOL
  let view: ArtifactView | undefined
  let error: DevRoundsError | undefined
  let raw: unknown
  try {
    if (caller.runId === null || caller.projectId === null) return fail('DR454')
    const visibility = (input.visibility ?? 'private') as ArtifactVisibility
    if (!ARTIFACT_VISIBILITIES.includes(visibility)) {
      fail('DR101', { path: '/visibility', reason: 'must be private or unlisted' })
    }
    // An unlisted object is public: that call is publish-external and needs the job type's hub.allow_publish.
    tool = visibility === 'unlisted' ? ARTIFACT_PUBLISH_TOOL : ARTIFACT_TOOL
    const refusal = toolRefusal(caller.scope, tool)
    if (refusal !== null) fail('DR455', { tool: tool.name, reason: refusal })
    const kind = input.kind as ArtifactKind
    if (!ARTIFACT_KINDS.includes(kind)) {
      fail('DR101', { path: '/kind', reason: `must be one of ${ARTIFACT_KINDS.join(', ')}` })
    }
    if (input.bytes.length === 0) fail('DR101', { path: '/', reason: 'is an empty file' })
    if (input.bytes.length > MAX_ARTIFACT_BYTES) {
      fail('DR101', { path: '/', reason: `is larger than ${MAX_ARTIFACT_BYTES} bytes` })
    }
    const name = artifactName(input.name)
    const imageType = imageTypeOf(input.bytes)
    if (kind === 'screenshot' && imageType === null) {
      fail('DR101', { path: '/', reason: `is not ${IMAGE_TYPES}, which a screenshot must be` })
    }
    const refused = visibilityRefusal(kind, visibility, imageType)
    if (refused !== null) fail('DR106', { kind, visibility, reason: refused })
    const contentType = storedType(name, input.bytes)
    const { runId, projectId } = caller
    // Before the upload: a refused artifact never reaches the provider.
    await withTenant(db, caller.tenantId, async (trx) =>
      assertUnder(trx, 'storage_bytes', await storageBytesUsed(trx), input.bytes.length),
    )
    const picked = await withTenant(db, caller.tenantId, (trx) => pick(trx, visibility, projectId))
    const { provider, settings } = picked
    providerId = provider.manifest.id
    const who: Who = { runId, projectId, taskId: caller.taskId, memberId: caller.memberId }
    const io = ioFor(
      db,
      vault,
      caller.tenantId,
      provider,
      settings,
      ARTIFACT_TOOL.name,
      who,
      dataDir,
      resolved,
      requests,
    )
    if (visibility === 'unlisted' && publicUrl === undefined) {
      fail('DR315', {
        provider: providerId,
        reason: 'the server has no publicUrl, so an unlisted artifact has no address to be read at',
      })
    }
    const key = objectKey(caller.tenantId, visibility, name)
    // No transaction is open while the bytes travel.
    await provider.put(key, input.bytes, contentType, io)
    const url = visibility === 'unlisted' ? unlistedUrl(publicUrl as string, key) : null
    const days = lifetimeDays(visibility)
    try {
      const id = await withTenant(db, caller.tenantId, async (trx) => {
        const row = await trx
          .insertInto('artifacts')
          .values({
            tenant_id: caller.tenantId,
            project_id: projectId,
            run_id: runId,
            task_id: caller.taskId,
            kind,
            name,
            content_type: contentType,
            sha256: createHash('sha256').update(input.bytes).digest('hex'),
            bytes: input.bytes.length,
            provider: provider.manifest.id,
            object_key: key,
            visibility,
            url,
            created_by: caller.memberId,
            expires_at: sql<Date>`now() + make_interval(days => ${days})`,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        return row.id
      })
      view = await withTenant(db, caller.tenantId, async (trx) => (await viewsOf(trx, { id }))[0])
    } catch (err) {
      // An object without a row would never expire: take it back, then report what failed.
      await provider.delete(key, io).catch(() => undefined)
      throw err
    }
  } catch (err) {
    if (err instanceof DevRoundsError) {
      error = new DevRoundsError(err.code, JSON.parse(redactor(resolved)(JSON.stringify(err.data) ?? 'null')))
    } else {
      raw = err
      error = new DevRoundsError('DR501')
    }
  }
  await audit(db, caller, {
    provider: providerId,
    tool: tool.name,
    risk: tool.risk,
    error: error ?? null,
    durationMs: Math.round(performance.now() - started),
    argsDigest: argsDigest({
      kind: input.kind,
      name: input.name,
      visibility: input.visibility ?? 'private',
      bytes: input.bytes.length,
    }),
    requests,
  })
  if (raw !== undefined) throw raw
  if (error) throw error
  return view as ArtifactView
}

type ViewFilter = { id?: string; run?: string; task?: string; projectId?: string; kind?: ArtifactKind; limit?: number }

async function viewsOf(trx: Trx, filter: ViewFilter): Promise<ArtifactView[]> {
  const rows = await trx
    .selectFrom('artifacts as a')
    .innerJoin('runs as r', 'r.id', 'a.run_id')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .leftJoin('tasks as t', 't.id', 'a.task_id')
    .select([
      'a.id',
      'a.run_id',
      't.key as task',
      'jt.key as job_type',
      'a.kind',
      'a.name',
      'a.content_type',
      'a.sha256',
      'a.bytes',
      'a.visibility',
      'a.url',
      'a.created_at',
      'a.expires_at',
    ])
    .$if(filter.id !== undefined, (q) => q.where('a.id', '=', filter.id as string))
    .$if(filter.run !== undefined, (q) => q.where('a.run_id', '=', filter.run as string))
    .$if(filter.task !== undefined, (q) => q.where('t.key', '=', filter.task as string))
    .$if(filter.projectId !== undefined, (q) => q.where('a.project_id', '=', filter.projectId as string))
    .$if(filter.kind !== undefined, (q) => q.where('a.kind', '=', filter.kind as ArtifactKind))
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .$if(filter.limit !== undefined, (q) => q.limit(filter.limit as number))
    .execute()
  return rows.map((row) => ({
    id: row.id,
    run: row.run_id,
    task: row.task,
    jobType: row.job_type,
    kind: row.kind,
    name: row.name,
    contentType: row.content_type,
    sha256: row.sha256,
    bytes: Number(row.bytes),
    visibility: row.visibility,
    url: row.url,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
  }))
}

export type ArtifactFilter = { run?: string; task?: string; kind?: ArtifactKind; limit: number }

/** The project's artifacts, newest first, by run, task key or kind: the gallery strips and the artifacts page. */
export function listArtifacts(ctx: TenantCtx, projectKey: string, filter: ArtifactFilter): Promise<ArtifactView[]> {
  if (filter.run !== undefined) requireRunId(filter.run)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    return viewsOf(trx, { ...filter, projectId: project.id })
  })
}

export type ArtifactBytes = { view: ArtifactView; bytes: Buffer } | { view: ArtifactView; redirect: string }

/**
 * The bytes of artifact `id` of the project, for a member: DR201 kind `artifact` for an id of another project or
 * tenant (RLS makes the second a missing row) or an object already gone. An unlisted artifact answers its URL.
 */
export async function readArtifact(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  ctx: Ctx,
  projectKey: string,
  id: string,
): Promise<ArtifactBytes> {
  if (!isUuid(id)) fail('DR201', { kind: 'artifact', key: id })
  const found = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const view = (await viewsOf(trx, { id, projectId: project.id }))[0]
    if (!view) return fail('DR201', { kind: 'artifact', key: id })
    const row = await trx
      .selectFrom('artifacts')
      .select(['provider', 'object_key', 'project_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return { view, row }
  })
  if (found.view.url !== null) return { view: found.view, redirect: found.view.url }
  const provider = findStorageProvider(found.row.provider)
  if (!provider?.get) return fail('DR201', { kind: 'artifact', key: id })
  const settings = await run(ctx, (trx) => providerSettings(trx, provider))
  const who: Who = { runId: null, projectId: found.row.project_id, taskId: null, memberId: ctx.actor.id }
  const io = ioFor(db, vault, ctx.tenantId, provider, settings, 'artifact_read', who, dataDir, [], [])
  return { view: found.view, bytes: await provider.get(found.row.object_key, io) }
}

export type UnlistedBytes = { bytes: Buffer; contentType: string; name: string; sha256: string }

// What /a/<key> accepts: the random prefix and the name objectKey builds, nothing else reaches the database.
const UNLISTED_KEY = /^[0-9a-f]{32}\/[A-Za-z0-9._-]{1,120}$/

/**
 * The bytes of the unlisted artifact stored under `key`, for whoever holds the URL: DR201 kind `artifact` for a key
 * that is malformed, unknown, private or expired, all alike so the answer reveals nothing. Expiry is checked here, on
 * the row, so a URL stops working at expires_at and not when the hourly sweep removes the object.
 */
export async function readUnlistedArtifact(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  key: string,
): Promise<UnlistedBytes> {
  const gone = () => fail('DR201', { kind: 'artifact', key: 'unlisted' })
  if (!UNLISTED_KEY.test(key)) return gone()
  const { rows } = await sql<{ tenant_id: string; artifact_id: string }>`
    select tenant_id, artifact_id from unlisted_artifact(${key})`.execute(db)
  const found = rows[0]
  if (!found) return gone()
  const { tenant_id: tenantId, artifact_id: id } = found
  const row = await withTenant(db, tenantId, (trx) =>
    trx
      .selectFrom('artifacts')
      .select([
        'provider',
        'object_key',
        'project_id',
        'run_id',
        'task_id',
        'created_by',
        'content_type',
        'name',
        'sha256',
      ])
      .where('id', '=', id)
      .executeTakeFirst(),
  )
  const provider = row && findStorageProvider(row.provider)
  if (!row || !provider?.get) return gone()
  const settings = await withTenant(db, tenantId, (trx) => providerSettings(trx, provider))
  // The secret use is the artifact's own, as for its expiry: its run, task and the member the run was for.
  const who: Who = { runId: row.run_id, projectId: row.project_id, taskId: row.task_id, memberId: row.created_by }
  const io = ioFor(db, vault, tenantId, provider, settings, 'artifact_read', who, dataDir, [], [])
  const bytes = await provider.get(row.object_key, io)
  return { bytes, contentType: row.content_type, name: row.name, sha256: row.sha256 }
}

/**
 * The bytes of private artifact `id` of the caller's project, read for the caller's run: the visual check reads the
 * approved baseline it compares with (visual/service.ts). DR201 kind `artifact` for another project's, an unlisted
 * one or an object already gone.
 */
export async function readRunArtifact(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  caller: HubCaller,
  id: string,
): Promise<Buffer> {
  const { projectId } = caller
  if (projectId === null) return fail('DR454')
  const row = await withTenant(db, caller.tenantId, (trx) =>
    trx
      .selectFrom('artifacts')
      .select(['provider', 'object_key', 'visibility'])
      .where('id', '=', id)
      .where('project_id', '=', projectId)
      .executeTakeFirst(),
  )
  const provider = row && findStorageProvider(row.provider)
  if (row?.visibility !== 'private' || !provider?.get) return fail('DR201', { kind: 'artifact', key: id })
  const settings = await withTenant(db, caller.tenantId, (trx) => providerSettings(trx, provider))
  const who: Who = {
    runId: caller.runId,
    projectId: caller.projectId,
    taskId: caller.taskId,
    memberId: caller.memberId,
  }
  const io = ioFor(db, vault, caller.tenantId, provider, settings, 'artifact_read', who, dataDir, [], [])
  return provider.get(row.object_key, io)
}

export type SweepLog = { warn(data: Record<string, unknown>, message: string): void }

/**
 * Deletes every artifact past its expires_at, object first and row second, so a failed delete leaves the row for the
 * next sweep instead of an object no row points at. Rows come from expired_artifacts (0048) across tenants, a batch
 * at a time, each read again inside its tenant. A provider no longer in this build keeps its rows (logged). Returns
 * how many artifacts went.
 */
export async function pruneExpiredArtifacts(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  now: Date,
  log?: SweepLog,
): Promise<number> {
  let removed = 0
  const skipped = new Set<string>()
  for (;;) {
    const { rows } = await sql<{ tenant_id: string; artifact_id: string }>`
      select tenant_id, artifact_id from expired_artifacts(${now}, ${SWEEP_BATCH + skipped.size})`.execute(db)
    const todo = rows.filter((row) => !skipped.has(row.artifact_id))
    if (todo.length === 0) return removed
    for (const { tenant_id: tenantId, artifact_id: id } of todo) {
      try {
        const row = await withTenant(db, tenantId, (trx) =>
          trx
            .selectFrom('artifacts')
            .select(['provider', 'object_key', 'project_id', 'run_id', 'task_id', 'created_by'])
            .where('id', '=', id)
            .executeTakeFirst(),
        )
        if (!row) {
          // Gone between the two reads; skipped so a row the function still returns cannot loop the sweep.
          skipped.add(id)
          continue
        }
        const provider = findStorageProvider(row.provider)
        if (!provider) {
          skipped.add(id)
          log?.warn({ tenantId, artifactId: id, provider: row.provider }, 'artifact provider is not in this build')
          continue
        }
        const settings = await withTenant(db, tenantId, (trx) => providerSettings(trx, provider))
        // The secret use is the artifact's own: its run, task and the member the run was for.
        const who: Who = { runId: row.run_id, projectId: row.project_id, taskId: row.task_id, memberId: row.created_by }
        await provider.delete(
          row.object_key,
          ioFor(db, vault, tenantId, provider, settings, 'artifact_expire', who, dataDir, [], []),
        )
        await withTenant(db, tenantId, (trx) => trx.deleteFrom('artifacts').where('id', '=', id).execute())
        removed += 1
      } catch (err) {
        skipped.add(id)
        log?.warn({ err, tenantId, artifactId: id }, 'artifact expiry failed')
      }
    }
  }
}

export type RunPatch = {
  tenantId: string
  projectId: string
  runId: string
  taskId: string | null
  memberId: string
  bytes: Buffer
}

/**
 * Stores the patch an executor captured from a run (P7-T06, feature capture) as the run's private `patch` artifact,
 * named `run-<first 8 of the run id>.patch`. Written only here: the hub upload never takes the kind, so a `patch` is
 * always a run's own capture. Not a hub call, so no hub_calls row. The caller redacted `bytes` already. Empty bytes
 * store nothing (a run that changed nothing has no patch); DR315 when no private provider is ready, DR506 when the
 * provider fails.
 */
export async function putRunPatch(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  patch: RunPatch,
): Promise<string | null> {
  if (patch.bytes.length === 0) return null
  const { tenantId, projectId, runId } = patch
  const name = `run-${runId.slice(0, 8)}.patch`
  const { provider, settings } = await withTenant(db, tenantId, (trx) => pick(trx, 'private', projectId))
  const who: Who = { runId, projectId, taskId: patch.taskId, memberId: patch.memberId }
  const resolved: Resolved[] = []
  const io = ioFor(db, vault, tenantId, provider, settings, ARTIFACT_TOOL.name, who, dataDir, resolved, [])
  const key = objectKey(tenantId, 'private', name)
  await provider.put(key, patch.bytes, contentTypeOf(name), io)
  try {
    return await withTenant(db, tenantId, async (trx) => {
      const row = await trx
        .insertInto('artifacts')
        .values({
          tenant_id: tenantId,
          project_id: projectId,
          run_id: runId,
          task_id: patch.taskId,
          kind: 'patch',
          name,
          content_type: contentTypeOf(name),
          sha256: createHash('sha256').update(patch.bytes).digest('hex'),
          bytes: patch.bytes.length,
          provider: provider.manifest.id,
          object_key: key,
          visibility: 'private',
          url: null,
          created_by: patch.memberId,
          expires_at: sql<Date>`now() + make_interval(days => ${lifetimeDays('private')})`,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return row.id
    })
  } catch (err) {
    // An object without a row would never expire: take it back, then report what failed.
    await provider.delete(key, io).catch(() => undefined)
    throw err
  }
}
