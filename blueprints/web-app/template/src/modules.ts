import { readdir } from 'node:fs/promises'
import type { FastifyPluginAsync } from 'fastify'
import type { Kysely } from 'kysely'
import type { Database } from './db/schema.ts'

export type ModuleContext = { db: Kysely<Database>; env: NodeJS.ProcessEnv }

export type AppModule = {
  id: string
  routes: FastifyPluginAsync
  // Creates the module's own tables; runs at every start, so it must be safe to run again.
  migrate?: () => Promise<void>
}

// A module is a folder src/modules/<id>/ whose index.ts default-exports a factory. Finding them by folder is what lets
// DevRounds add a module as new files only: nothing here or in app.ts names a module, so no existing file is edited.
export async function loadModules(context: ModuleContext): Promise<AppModule[]> {
  const entries = await readdir(new URL('./modules/', import.meta.url), { withFileTypes: true }).catch(() => [])
  const found: AppModule[] = []
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  for (const name of names) {
    const loaded = (await import(`./modules/${name}/index.ts`)) as { default: (context: ModuleContext) => AppModule }
    found.push(loaded.default(context))
  }
  return found
}
