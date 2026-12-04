import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { saveLauncher } from '../sessions/defaults.ts'
import { type Ctx, findProject, run, type Trx } from './resolve.ts'
import { createProject, type Mutation, record } from './service.ts'

// The web's project writes (P5-T124, cx-env V2 openProjects): apart from planning/service.ts because they also save
// what "Novo terminal" opens (sessions/defaults.ts), and service.ts importing that would close an import cycle
// (sessions → flows → planning/service) that leaves flows/document.ts half-initialized.

/** A project's fields in the web's projects dialog (cx-env V2 openProjectForm); `key` absent creates one. */
export type ProjectInput = {
  key?: string
  name: string
  path: string
  skipPermissions: boolean
  startCommands: string[]
  default?: boolean
}

const requireHumanForProjects = (ctx: Ctx) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'manage projects' })
}

// The key a project made from the dialog gets: its name in lower-case ASCII words joined by dashes, numbered when an
// existing project (archived ones included, their keys stay referenced) already has it.
async function keyFromName(trx: Trx, name: string): Promise<string> {
  const base =
    name
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'project'
  const taken = new Set(
    (await trx.selectFrom('projects').select('key').where('key', 'like', `${base}%`).execute()).map((p) => p.key),
  )
  let key = base
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`
  return key
}

/**
 * Creates or edits a project from the web (P5-T124, cx-env V2 `/api/project` POST): its name, and what "Novo
 * terminal" opens in it (sessions/defaults.ts saveLauncher). `default` makes it the tenant's default project.
 */
export function saveProject(ctx: Ctx, i: ProjectInput): Promise<Mutation & { key: string }> {
  requireHumanForProjects(ctx)
  return run(ctx, async (trx) => {
    const name = i.name.trim()
    let project: { id: string; key: string }
    let eventId: string
    if (i.key === undefined) {
      const key = await keyFromName(trx, name)
      const created = await createProject({ ...ctx, trx }, { key, name })
      project = { id: created.projectId, key }
      eventId = created.eventId
    } else {
      const found = await findProject(trx, i.key, { lock: true })
      project = found
      await trx.updateTable('projects').set({ name }).where('id', '=', found.id).execute()
      eventId = await record(trx, ctx, { projectId: found.id, kind: 'edit_project', data: { name, path: i.path } })
    }
    await saveLauncher(trx, ctx, project.id, {
      cwd: i.path,
      startCommands: i.startCommands,
      skipPermissions: i.skipPermissions,
    })
    if (i.default) {
      // One default per tenant (projects_one_default): the old one is cleared first, in the same transaction.
      await trx.updateTable('projects').set({ is_default: false }).where('is_default', '=', true).execute()
      await trx.updateTable('projects').set({ is_default: true }).where('id', '=', project.id).execute()
    }
    return { eventId, key: project.key }
  })
}

/**
 * cx-env V2's "Remover" on a project: it leaves the list only. Runs, tasks and events keep pointing at it, so the row is
 * archived, never deleted. The default project stays, as cx-env offers no trash button on it.
 */
export function archiveProject(ctx: Ctx, key: string): Promise<Mutation> {
  requireHumanForProjects(ctx)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, key, { lock: true })
    const row = await trx
      .selectFrom('projects')
      .select('is_default')
      .where('id', '=', project.id)
      .executeTakeFirstOrThrow()
    if (row.is_default)
      fail('DR101', { path: '/key', reason: `${key} is the default project; make another one the default first` })
    await trx.updateTable('projects').set({ archived_at: sql`now()` }).where('id', '=', project.id).execute()
    return { eventId: await record(trx, ctx, { projectId: project.id, kind: 'archive_project', data: { key } }) }
  })
}
