import { type Static, Type } from '@sinclair/typebox'

// The only module the web package may import from the server (src/boundaries.test.ts): the shapes the API answers.
export const HealthResponse = Type.Object({
  status: Type.Literal('ok'),
  database: Type.Boolean(),
})

export type HealthResponse = Static<typeof HealthResponse>
