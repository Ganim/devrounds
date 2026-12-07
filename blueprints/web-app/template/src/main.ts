import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'
import { connect } from './db/connect.ts'
import { migrate } from './db/migrate.ts'
import { loadModules } from './modules.ts'
import { createServices } from './services/index.ts'

const config = loadConfig(process.env)
const db = connect(config.DATABASE_URL)
await migrate(db)
const modules = await loadModules({ db, env: process.env })
for (const module of modules) await module.migrate?.()
const app = buildApp(createServices(db), modules)
await app.listen({ port: config.PORT, host: '127.0.0.1' })
console.log(`{{project_name}} listening on http://127.0.0.1:${config.PORT}`)
