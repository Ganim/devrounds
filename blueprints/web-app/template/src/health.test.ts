import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'

test('GET /health answers the service result', async () => {
  const app = buildApp({ health: { check: async () => ({ status: 'ok', database: false }) } })
  const answer = await app.inject({ method: 'GET', url: '/health' })
  assert.equal(answer.statusCode, 200)
  assert.deepEqual(answer.json(), { status: 'ok', database: false })
})

test('settings default and a malformed one is named', () => {
  assert.equal(loadConfig({}).PORT, 3000)
  assert.throws(() => loadConfig({ PORT: 'abc' }), /invalid setting PORT/)
})
