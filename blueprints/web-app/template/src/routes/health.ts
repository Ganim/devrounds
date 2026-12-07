import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { HealthResponse } from '../api-types.ts'
import type { Services } from '../services/index.ts'

export const healthRoutes: FastifyPluginAsyncTypebox<{ services: Services }> = async (app, { services }) => {
  app.get('/health', { schema: { response: { 200: HealthResponse } } }, () => services.health.check())
}
