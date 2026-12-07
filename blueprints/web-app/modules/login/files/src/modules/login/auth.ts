import type { BetterAuthOptions } from 'better-auth'
import type { Kysely } from 'kysely'
import { type LoginSettings, SIGN_IN_LIMIT } from './settings.ts'

/** The header the routes fill from the socket, so a caller cannot pick its own rate limit bucket. */
export const CLIENT_IP_HEADER = 'x-client-ip'

export function authOptions(settings: LoginSettings, db: Kysely<unknown>): BetterAuthOptions {
  return {
    appName: '{{project_name}}',
    baseURL: settings.origin,
    basePath: '/api/auth',
    secret: settings.secret,
    database: { db, type: 'postgres' },
    telemetry: { enabled: false },
    // The people of the app live in `members`.
    user: { modelName: 'members' },
    emailAndPassword: { enabled: true, disableSignUp: !settings.signUp, minPasswordLength: 12 },
    // Better Auth refuses a cookie-bearing write whose Origin is not listed here.
    trustedOrigins: [settings.origin],
    rateLimit: { enabled: true, customRules: { '/sign-in/email': SIGN_IN_LIMIT } },
    advanced: {
      cookiePrefix: '{{db_name}}',
      useSecureCookies: settings.origin.startsWith('https://'),
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
  }
}
