import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import Fastify from 'fastify'
import { healthRoutes } from './routes/health.ts'
import type { Services } from './services/index.ts'

export function buildApp(services: Services) {
  const app = Fastify({ logger: false }).withTypeProvider<TypeBoxTypeProvider>()
  // Every module registers here, one line each; modules added by DevRounds keep their line in the marked block.
  // devrounds:modules routes
  app.register(healthRoutes, { services })
  return app
}
