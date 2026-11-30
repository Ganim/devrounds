import { sql } from 'kysely'
import type { Trx } from '../planning/resolve.ts'

/** What a terminal session's agent runs on its hooks, with the event after it (cli/commands.ts `session hook`). */
export const SESSION_HOOK = 'devrounds session hook'

/**
 * The first message of resumed terminal run `runId`: the oldest instruction its session has not got yet, delivered
 * now as the launch's prompt, or none (''). A re-sent Offer of the same run gets the instruction its first Offer
 * delivered, so both carry one command.
 */
export async function launchPrompt(trx: Trx, runId: string): Promise<string> {
  const session = await trx
    .selectFrom('sessions')
    .innerJoin('runs', 'runs.job_id', 'sessions.job_id')
    .select(['sessions.id', 'runs.queued_at'])
    .where('runs.id', '=', runId)
    .executeTakeFirst()
  if (!session) return ''
  const sent = await trx
    .selectFrom('session_instructions')
    .select('body')
    .where('session_id', '=', session.id)
    .where('delivered_via', '=', 'launch')
    .where('delivered_at', '>=', session.queued_at)
    .orderBy('delivered_at', 'desc')
    .executeTakeFirst()
  if (sent) return sent.body
  const next = await trx
    .updateTable('session_instructions')
    .set({ delivered_at: sql<Date>`now()`, delivered_via: 'launch' })
    .where(
      'id',
      '=',
      trx
        .selectFrom('session_instructions')
        .select('id')
        .where('session_id', '=', session.id)
        .where('delivered_at', 'is', null)
        .orderBy('created_at')
        .limit(1),
    )
    .where('delivered_at', 'is', null)
    .returning('body')
    .executeTakeFirst()
  return next?.body ?? ''
}
