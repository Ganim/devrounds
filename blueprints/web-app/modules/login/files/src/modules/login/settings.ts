// Written from the module's option when the module is rendered, so reading it needs no setting at run time.
const SIGN_UP: string = '{{signup}}'

/** Sign-in attempts per client address: enough for a person mistyping, far too few to guess a long password. */
export const SIGN_IN_LIMIT = { window: 60, max: 5 }

export type LoginSettings = { secret: string; origin: string; signUp: boolean }

/** The module's settings from the environment; a missing or short secret throws with its name. */
export function loadLoginSettings(env: NodeJS.ProcessEnv): LoginSettings {
  const secret = env.AUTH_SECRET ?? ''
  if (secret.length < 32) throw new Error('invalid setting AUTH_SECRET: must be at least 32 characters')
  return {
    secret,
    origin: env.APP_ORIGIN ?? `http://127.0.0.1:${env.PORT ?? '3000'}`,
    signUp: SIGN_UP === 'open',
  }
}
