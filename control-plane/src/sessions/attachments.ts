import { createHash } from 'node:crypto'
import { type Static, Type } from '@sinclair/typebox'
import { fail } from '../errors/error.ts'
import { findProject, run, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'
import { validate } from '../validate.ts'
import { findSession, requireSteer, type SessionCaller, type SessionRow } from './service.ts'

// Files attached in a session's composer (P5-T30, cx-env src/ui/uploads.ts): pasted pictures and any other file. The
// agent runs on a machine of its own, so the file cannot ride the instruction: it is stored here, the instruction names
// it with the command that fetches it (`devrounds session file`), and the agent runs that with its run's hub token.
// Tables: migrations/0056_session_attachments.ts.

/** Per file; the instruction body carries only the name and the command. */
export const MAX_SESSION_FILE_BYTES = 10 * 1024 * 1024
/** Per session: a live conversation's attachments, not an archive. */
export const MAX_SESSION_FILES = 100

export const SessionFileInput = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 200 }),
    mediaType: Type.String({ pattern: '^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$', maxLength: 100 }),
    // Base64 of the bytes.
    content: Type.String({ minLength: 1, maxLength: Math.ceil(MAX_SESSION_FILE_BYTES / 3) * 4 }),
  },
  { additionalProperties: false },
)
export type SessionFileInput = Static<typeof SessionFileInput>

export type SessionFileView = { id: string; name: string; mediaType: string; size: number; createdAt: Date }

const viewOf = (r: { id: string; name: string; media_type: string; size: number; created_at: Date }) => ({
  id: r.id,
  name: r.name,
  mediaType: r.media_type,
  size: r.size,
  createdAt: r.created_at,
})

/**
 * Stores a file for session `id`, before the instruction that names it is sent. Attaching is part of instructing, so
 * it needs a human member or the parent run (requireSteer).
 */
export function addSessionFile(
  caller: SessionCaller,
  projectKey: string,
  id: string,
  i: SessionFileInput,
): Promise<SessionFileView> {
  validate(SessionFileInput, i)
  const name = i.name.trim()
  if (name === '' || /[\\/\p{Cc}]/u.test(name)) {
    fail('DR101', { path: '/name', reason: 'must be a file name without slashes or control characters' })
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(i.content)) fail('DR101', { path: '/content', reason: 'is not base64' })
  const content = Buffer.from(i.content, 'base64')
  if (content.length === 0 || content.length > MAX_SESSION_FILE_BYTES) {
    fail('DR101', { path: '/content', reason: `must be 1 byte to ${MAX_SESSION_FILE_BYTES / 1024 / 1024} MiB` })
  }
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'attach a file to')
    if (row.state === 'ended') fail('DR316', { session: id, state: row.state })
    const { n } = await trx
      .selectFrom('session_attachments')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('session_id', '=', id)
      .executeTakeFirstOrThrow()
    if (Number(n) >= MAX_SESSION_FILES) {
      fail('DR101', { path: '/content', reason: `the session has ${MAX_SESSION_FILES} files, the most it keeps` })
    }
    const stored = await trx
      .insertInto('session_attachments')
      .values({
        tenant_id: ctx.tenantId,
        session_id: id,
        name,
        media_type: i.mediaType,
        size: content.length,
        sha256: createHash('sha256').update(content).digest(),
        created_by: ctx.actor.id,
      })
      .returning(['id', 'name', 'media_type', 'size', 'created_at'])
      .executeTakeFirstOrThrow()
    await trx
      .insertInto('session_attachment_contents')
      .values({ tenant_id: ctx.tenantId, attachment_id: stored.id, content })
      .execute()
    return viewOf(stored)
  })
}

// Who reads a session's files: any member, the session's own run (the agent the file was sent to) or its parent's.
async function requireReader(trx: Trx, caller: SessionCaller, row: SessionRow): Promise<void> {
  if (caller.run === null || caller.run.runId === row.run_id) return
  const parent =
    row.parent_session_id === null
      ? undefined
      : await trx.selectFrom('sessions').select('run_id').where('id', '=', row.parent_session_id).executeTakeFirst()
  // A run that is neither sees no such file, as for a session of another tenant.
  if (parent?.run_id !== caller.run.runId) fail('DR201', { kind: 'session', key: row.id })
}

/** One file of session `id` with its bytes; DR201 for an id not on that session. */
export function readSessionFile(caller: SessionCaller, projectKey: string, id: string, attachment: string) {
  return run(caller.ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id)
    await requireReader(trx, caller, row)
    const file = isUuid(attachment)
      ? await trx
          .selectFrom('session_attachments as f')
          .innerJoin('session_attachment_contents as c', 'c.attachment_id', 'f.id')
          .select(['f.id', 'f.name', 'f.media_type', 'f.size', 'f.created_at', 'c.content'])
          .where('f.id', '=', attachment)
          .where('f.session_id', '=', id)
          .executeTakeFirst()
      : undefined
    if (!file) fail('DR201', { kind: 'attachment', key: attachment })
    return { ...viewOf(file), content: file.content }
  })
}
