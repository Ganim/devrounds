import { fail } from '../errors/error.ts'
import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'

/** A turn longer than this is cut (the column's own limit): a whole file pasted into a prompt stays readable. */
export const MAX_TURN_TEXT = 100_000
/** The page size the modal asks for, and the most one request returns. */
export const TURNS_PAGE = 40
const TURNS_MAX = 200

export type TurnRole = 'user' | 'assistant'

/** Records one turn of session `sessionId`; a blank text records nothing (a Stop after only tool calls). */
export async function recordTurn(trx: Trx, tenantId: string, sessionId: string, role: TurnRole, text: string) {
  const body = text.trim().slice(0, MAX_TURN_TEXT)
  if (body.length === 0) return
  await trx.insertInto('session_turns').values({ tenant_id: tenantId, session_id: sessionId, role, body }).execute()
}

type Block = { type?: unknown; text?: unknown }
type Line = { type?: unknown; isSidechain?: unknown; isMeta?: unknown; message?: { content?: unknown } }

/**
 * The answer the agent ended its turn with: the main thread's assistant text since the person's last prompt, in
 * order, from the transcript text `text` (JSON lines; a first line cut by the tail read is skipped). Tool calls,
 * their results and thinking are left out, as cx-env's thread shows only what was said. Null when there is none.
 */
export function lastAnswer(text: string): string | null {
  let parts: string[] = []
  for (const raw of text.split('\n')) {
    if (!raw.includes('"assistant"') && !raw.includes('"user"')) continue
    let line: Line
    try {
      line = JSON.parse(raw) as Line
    } catch {
      continue
    }
    if (line.isSidechain === true || line.isMeta === true) continue
    const content = line.message?.content
    if (line.type === 'user') {
      // A prompt (text, string content) starts a new answer; a tool result is part of the current one.
      const blocks = Array.isArray(content) ? (content as Block[]) : []
      if (typeof content === 'string' || blocks.some((b) => b.type === 'text')) parts = []
      continue
    }
    if (line.type !== 'assistant' || !Array.isArray(content)) continue
    for (const block of content as Block[]) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim())
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null
}

/**
 * A page of session `id`'s conversation, oldest first: the newest `limit` turns, or those before turn `before` (the
 * `seq` of the oldest one the modal holds). `more` tells whether older turns remain.
 */
export function listTurns(ctx: TenantCtx, projectKey: string, id: string, page: { before?: string; limit?: number }) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    // service.ts findSession, without its joins (and without importing service.ts, which records the turns).
    const found = isUuid(id)
      ? await trx
          .selectFrom('sessions')
          .select('id')
          .where('id', '=', id)
          .where('project_id', '=', project.id)
          .executeTakeFirst()
      : undefined
    if (!found) fail('DR201', { kind: 'session', key: id })
    if (page.before !== undefined && !/^\d{1,18}$/.test(page.before)) {
      fail('DR101', { path: '/before', reason: 'must be the seq of a turn' })
    }
    const limit = Math.min(Math.max(page.limit ?? TURNS_PAGE, 1), TURNS_MAX)
    let query = trx
      .selectFrom('session_turns')
      .select(['seq', 'role', 'body', 'created_at'])
      .where('session_id', '=', id)
      .orderBy('seq', 'desc')
      .limit(limit + 1)
    if (page.before !== undefined) query = query.where('seq', '<', page.before)
    const rows = await query.execute()
    return {
      turns: rows
        .slice(0, limit)
        .reverse()
        .map((row) => ({ seq: String(row.seq), role: row.role, text: row.body, at: row.created_at })),
      more: rows.length > limit,
    }
  })
}

export type TurnsPage = Awaited<ReturnType<typeof listTurns>>
