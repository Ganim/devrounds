import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { listProjects } from '../planning/projects.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// GET /api/projects: the projects of the caller's tenant with their live counts, for the web view's project switcher.
// Read-only and tenant-wide like /api/system; switching only changes which project the view's other routes name, so
// it needs no new session. Creating a project stays with `devrounds-admin` and `plan import`.
export const projectListRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/', async (request) => ({ projects: await listProjects(memberCtx(db, request)) }))
}
