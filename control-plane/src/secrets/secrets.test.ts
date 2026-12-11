import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import { parseJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { claudeCode } from '../providers/claude-code/provider.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { FILE_PROVIDER, kekFromBytes, loadFileKek } from './kek.ts'
import { forms, redactor } from './redact.ts'
import {
  grantSecret,
  LoginConflictError,
  listSecrets,
  type RunSecretWant,
  resolveRunSecrets,
  runRedactor,
  setSecret,
} from './service.ts'
import { Vault } from './vault.ts'

const VALUE = 'dr-canary-0b9e4f7a1c35d628'
const OTHER = 'dr-canary-other-77aa01e5'
const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected
const tenantWide = { project: null, environment: 'default' }

// A tenant with project devrounds, job type `ship` declaring secret gh-token as GH_TOKEN, and one queued run of it.
async function setup() {
  const { db, admin, newTenant } = await testDb()
  const tenant = await newTenant()
  const human: Ctx = { db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: 'devrounds', name: 'DevRounds' })
  const def = parseJobTypeFile('key: ship\ncommand: { program: gh }\nsecrets: [{ name: gh-token, as: GH_TOKEN }]\n')
  await putJobType(human, 'devrounds', def)
  const runView = await enqueueRun(human, { projectKey: 'devrounds', jobTypeKey: 'ship', cwd: 'C:\\work' })
  const resolveFor = (vault: Vault, wanted: readonly RunSecretWant[] = def.secrets) =>
    withTenant(db, tenant.tenantId, async (trx) => {
      const jobType = await trx
        .selectFrom('job_types')
        .select(['id', 'project_id'])
        .where('key', '=', 'ship')
        .executeTakeFirstOrThrow()
      return resolveRunSecrets(trx, vault, tenant.tenantId, {
        runId: runView.id,
        projectId: jobType.project_id,
        jobTypeId: jobType.id,
        jobTypeKey: 'ship',
        taskId: null,
        memberId: tenant.human.id,
        wanted,
      })
    })
  return { db, admin, tenant, human, agent, runId: runView.id, resolveFor }
}

test('the control plane and the executor search for the same forms of a value', async () => {
  // The executor's redact.rs test reads this file; a form added on one side only fails one of the two.
  const fixture = new URL('../../../executor/crates/executor/fixtures/redaction-forms.json', import.meta.url)
  const cases = JSON.parse(await readFile(fixture, 'utf8')) as { value: string; forms: string[] }[]
  for (const { value, forms: expected } of cases) assert.deepEqual(forms(value), expected, value)
  const redact = redactor([{ name: 'gh-token', value: VALUE }])
  const basic = Buffer.from(`user:${VALUE}`).toString('base64')
  assert.equal(redact(`token ${VALUE} basic ${basic}`), 'token [secret:gh-token] basic dXNlcjp[secret:gh-token]A==')
})

test('values are write-only, at least 12 characters, and only humans set or grant them', async () => {
  const { human, agent } = await setup()
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  await assert.rejects(
    async () => setSecret(agent, vault, { name: 'gh-token', scope: tenantWide, value: VALUE }),
    code('DR453'),
  )
  await assert.rejects(
    async () => setSecret(human, vault, { name: 'gh-token', scope: tenantWide, value: 'short' }),
    code('DR105'),
  )
  const saved = await setSecret(human, vault, { name: 'gh-token', scope: tenantWide, value: VALUE })
  const rotated = await setSecret(human, vault, { name: 'gh-token', scope: tenantWide, value: OTHER, mustExist: true })
  assert.equal(rotated.version, saved.version + 1)
  const subject = { jobType: { project: 'devrounds', key: 'ship' } }
  await assert.rejects(async () => grantSecret(agent, 'gh-token', tenantWide, subject), code('DR453'))
  await grantSecret(human, 'gh-token', tenantWide, subject)
  const listed = JSON.stringify([saved, rotated, await listSecrets(human, {})])
  for (const value of [VALUE, OTHER]) assert.ok(!listed.includes(value), listed)
  assert.match(listed, /"kind":"job_type","subject":"ship"/)
})

test('a database dump without the KEK decrypts nothing, and a ciphertext moved to another secret does not open', async () => {
  const { admin, tenant, human, resolveFor } = await setup()
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  await setSecret(human, vault, { name: 'gh-token', scope: tenantWide, value: VALUE })
  await setSecret(human, vault, { name: 'other', scope: tenantWide, value: OTHER })
  await grantSecret(human, 'gh-token', tenantWide, { jobType: { project: 'devrounds', key: 'ship' } })
  const rows = await admin
    .selectFrom('secrets')
    .select(['name', 'ciphertext', 'nonce'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  for (const row of rows) assert.ok(!row.ciphertext.includes(Buffer.from(VALUE)) && !row.ciphertext.includes(OTHER))

  // The rows as a dump has them, read by a control plane with another KEK or none.
  await assert.rejects(resolveFor(new Vault(kekFromBytes(randomBytes(32)))), code('DR505'))
  await assert.rejects(resolveFor(new Vault(null)), code('DR505'))

  const other = rows.find((row) => row.name === 'other') ?? assert.fail('other')
  await admin
    .updateTable('secrets')
    .set({ ciphertext: other.ciphertext, nonce: other.nonce })
    .where('tenant_id', '=', tenant.tenantId)
    .where('name', '=', 'gh-token')
    .execute()
  await assert.rejects(resolveFor(vault), code('DR501'))
})

test('secrets set under the DPAPI KEK resolve after its bytes move to the cloud key file', async () => {
  // The cutover (P6 §2R R9) moves the key, not the data keys: rows keep their kek_ref and must open unchanged.
  const { human, resolveFor } = await setup()
  const bytes = randomBytes(32)
  await setSecret(human, new Vault(kekFromBytes(bytes)), { name: 'gh-token', scope: tenantWide, value: VALUE })
  await grantSecret(human, 'gh-token', tenantWide, { jobType: { project: 'devrounds', key: 'ship' } })
  const dir = await mkdtemp(join(tmpdir(), 'devrounds-kek-'))
  try {
    const path = join(dir, 'devrounds-kek')
    await writeFile(path, bytes)
    const kek = (await loadFileKek(path)) ?? assert.fail('no kek')
    assert.equal(kek.provider, FILE_PROVIDER)
    assert.deepEqual((await resolveFor(new Vault(kek))).env, [{ name: 'GH_TOKEN', secret: 'gh-token', value: VALUE }])
    assert.equal(await loadFileKek(join(dir, 'missing')), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a use needs a grant, is recorded, and is redacted again after a control plane restart', async () => {
  const { db, admin, tenant, human, runId, resolveFor } = await setup()
  const kek = kekFromBytes(randomBytes(32))
  const vault = new Vault(kek)
  await setSecret(human, vault, { name: 'gh-token', scope: tenantWide, value: VALUE })
  await assert.rejects(resolveFor(vault), (err: unknown) => {
    return code('DR403')(err) && (err as DevRoundsError).data.subject === 'job type ship'
  })
  assert.equal((await admin.selectFrom('secret_uses').select('id').where('run_id', '=', runId).execute()).length, 0)

  await grantSecret(human, 'gh-token', tenantWide, { jobType: { project: 'devrounds', key: 'ship' } })
  const { env } = await resolveFor(vault)
  assert.deepEqual(env, [{ name: 'GH_TOKEN', secret: 'gh-token', value: VALUE }])
  const uses = await admin.selectFrom('secret_uses').select(['run_id', 'version']).where('run_id', '=', runId).execute()
  assert.deepEqual(uses, [{ run_id: runId, version: 1 }])

  // A restarted control plane remembers nothing and reads the run's uses back.
  const restarted = new Vault(kek)
  const redact = await runRedactor({ db, tenantId: tenant.tenantId }, restarted, runId)
  assert.equal(redact(`GH_TOKEN=${VALUE}`), 'GH_TOKEN=[secret:gh-token]')
})

test("an agent runtime's secret needs a grant to its provider, not to the job type, and its use names it", async () => {
  const { admin, human, runId, resolveFor } = await setup()
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  await setSecret(human, vault, { name: 'anthropic-key', scope: tenantWide, value: OTHER })
  const wanted = [{ name: 'anthropic-key', as: 'ANTHROPIC_API_KEY', environment: 'default', provider: 'claude-code' }]
  // The job type's grant is not the provider's.
  await grantSecret(human, 'anthropic-key', tenantWide, { jobType: { project: 'devrounds', key: 'ship' } })
  await assert.rejects(resolveFor(vault, wanted), (err: unknown) => {
    return code('DR403')(err) && (err as DevRoundsError).data.subject === 'provider claude-code'
  })
  await grantSecret(human, 'anthropic-key', tenantWide, { provider: 'claude-code' })
  const { env } = await resolveFor(vault, wanted)
  assert.deepEqual(env, [{ name: 'ANTHROPIC_API_KEY', secret: 'anthropic-key', value: OTHER }])
  const uses = await admin.selectFrom('secret_uses').select('provider').where('run_id', '=', runId).execute()
  assert.deepEqual(uses, [{ provider: 'claude-code' }])
})

test("an agent's login is the project's, else the tenant's, else the machine's; a mixed or half login is refused", async () => {
  const { human, resolveFor } = await setup()
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const inProject = { project: 'devrounds', environment: 'default' }
  const logins = claudeCode.manifest.secrets.map((s) => ({
    name: s.name,
    as: s.as ?? s.name,
    environment: 'default',
    provider: 'claude-code',
    optional: true,
  }))
  const envOf = async () => (await resolveFor(vault, logins)).env.map(({ name }) => name)
  const put = async (name: string, scope: { project: string | null; environment: string }) => {
    await setSecret(human, vault, { name, scope, value: VALUE })
    await grantSecret(human, name, scope, { provider: 'claude-code' })
  }

  assert.deepEqual(await envOf(), [], 'no login: the machine keeps its own')
  // Half a gateway is refused, not completed from elsewhere.
  await put('claude-gateway-url', tenantWide)
  await assert.rejects(envOf(), LoginConflictError)
  await put('claude-gateway-token', tenantWide)
  assert.deepEqual(await envOf(), ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'])
  // The project's login replaces the tenant's pair whole.
  await put('claude-oauth-token', inProject)
  assert.deepEqual(await envOf(), ['CLAUDE_CODE_OAUTH_TOKEN'])
  // Two kinds at the project's scope.
  await put('claude-gateway-url', inProject)
  await assert.rejects(envOf(), LoginConflictError)
})

// A login handed over while the run is not remembered yet must survive the database read that remembers it.
test('a value handed over before the run is remembered is still redacted', () => {
  const vault = new Vault(null)
  const runId = '00000000-0000-4000-8000-000000000001'
  vault.rememberHandedOver(runId, [{ name: 'login-example', value: 'hunter2-is-the-password' }])
  vault.remember(runId, [{ name: 'api-key', value: 'sk-0123456789abcdef' }])
  const redact = vault.remembered(runId)
  assert.ok(redact)
  assert.equal(
    redact('pw hunter2-is-the-password key sk-0123456789abcdef'),
    'pw [secret:login-example] key [secret:api-key]',
  )
})
