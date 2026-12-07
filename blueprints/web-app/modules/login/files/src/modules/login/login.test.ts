import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from '../../db/schema.ts'
import { authOptions } from './auth.ts'
import create from './index.ts'
import { loadLoginSettings } from './settings.ts'

// The pool connects only when a query runs, and none of these tests runs one.
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: new pg.Pool() }) })
const SECRET = 'Zq7vL2mXp9Rt4wYb8NcD6hFs1GjK0aEu'
const signup: string = '{{signup}}'

test('the settings need a secret of 32 characters and default the origin from the port', () => {
  assert.throws(() => loadLoginSettings({ AUTH_SECRET: 'short' }), /invalid setting AUTH_SECRET/)
  const settings = loadLoginSettings({ AUTH_SECRET: SECRET, PORT: '4000' })
  assert.equal(settings.origin, 'http://127.0.0.1:4000')
  assert.equal(settings.signUp, signup === 'open')
})

test('sign-in is rate limited, writes are origin checked and sign-up follows the module option', () => {
  const options = authOptions(loadLoginSettings({ AUTH_SECRET: SECRET }), db as Kysely<unknown>)
  assert.deepEqual(options.rateLimit?.customRules?.['/sign-in/email'], { window: 60, max: 5 })
  assert.deepEqual(options.trustedOrigins, ['http://127.0.0.1:3000'])
  assert.equal(options.emailAndPassword?.disableSignUp, signup !== 'open')
})

test('/api/me answers 401 without a session', async () => {
  const app = Fastify()
  app.register(create({ db, env: { AUTH_SECRET: SECRET } }).routes)
  const answer = await app.inject({ method: 'GET', url: '/api/me' })
  assert.equal(answer.statusCode, 401, answer.body)
})
