import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { Sessions } from '../executor/gateway.ts'
import { systemView } from '../machines/system.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// GET /api/system: the tenant's machines with their memory by category and admission state (machines/system.ts),
// plus whether each has a live session. Read-only, for members.
export const systemRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; sessions: Sessions }> = async (
  app,
  { db, sessions },
) => {
  authenticateMembers(app, db)

  app.get('/', async (request) => {
    const view = await systemView(memberCtx(db, request))
    return {
      ...view,
      machines: view.machines.map((machine) => {
        const session = sessions.get(machine.id)
        // The commands the machine's executor takes (Computador's Reiniciar, Otimizar, Ler de novo).
        const commands = session?.features.filter((f) => f === 'machine-commands' || f === 'reclaim') ?? []
        return { ...machine, connected: session !== undefined, commands }
      }),
    }
  })
}
