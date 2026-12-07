import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { type HealthService, healthService } from './health.ts'

export type Services = { health: HealthService }

export function createServices(db: Kysely<Database>): Services {
  return { health: healthService(db) }
}
