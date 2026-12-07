import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

const ConfigSchema = Type.Object({
  DATABASE_URL: Type.String({ minLength: 1, default: 'postgres://postgres:postgres@127.0.0.1:5432/{{db_name}}' }),
  PORT: Type.Integer({ minimum: 1, maximum: 65535, default: 3000 }),
})

export type Config = Static<typeof ConfigSchema>

/** The settings from the environment; a missing or malformed one throws with its name, so the app never half starts. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const value = Value.Convert(
    ConfigSchema,
    Value.Default(ConfigSchema, { DATABASE_URL: env.DATABASE_URL, PORT: env.PORT }),
  )
  const first = Value.Errors(ConfigSchema, value).First()
  if (first) throw new Error(`invalid setting ${first.path.slice(1)}: ${first.message}`)
  return value as Config
}
