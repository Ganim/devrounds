import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import Fastify from 'fastify'
import type { AppModule } from './modules.ts'
import { healthRoutes } from './routes/health.ts'
import type { Services } from './services/index.ts'

export function buildApp(services: Services, modules: AppModule[] = []) {
  const app = Fastify({ logger: false }).withTypeProvider<TypeBoxTypeProvider>()
  app.register(healthRoutes, { services })
  for (const module of modules) app.register(module.routes)
  return app
}
