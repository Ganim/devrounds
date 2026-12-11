import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { sql } from 'kysely'
import { setProvider } from '../engines/hub/settings.ts'
import { FEATURES, type RunEvent } from '../executor/protocol.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { PRIVATE_KEY_SECRET } from '../providers/github/app.ts'
import { claimedOffer } from '../runs/dispatch.ts'
import { applyRunEvent } from '../runs/record.ts'
import { loadRunView } from '../runs/view.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'

// P6-T13 criterion 1: the checkout credential of a workspace run reaches the machine only as a secret_env entry the
// executor keeps for the fetch; it is in no argument, URL, run variable or run view, and redaction knows it. It is
// the App's token for the one repository: without the App the run is refused, so the tenant token never leaves. The
// machine that ran it is then recorded as holding the mirror (criterion 2's warm placement reads that row).
test('a workspace run carries its checkout credential only as a step secret, and records the mirror at start', async (t) => {
  const token = 'ghs-canary-workspace-5f2c9a71e04b'
  const minted: string[] = []
  const api = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      minted.push(`${req.method} ${req.url}`)
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(req.method === 'POST' ? { token, expires_at: '2099-01-01T00:00:00Z' } : { id: 4242 }))
    })
  })
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done))
  t.after(() => api.close())
  const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  const { db, admin, newTenant } = await testDb()
  const tenant = await newTenant()
  const human: Ctx = { db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await putJobType(human, 'alpha', { key: 'check', command: { program: 'make', args: ['test'] } })
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const tenantWide = { project: null, environment: 'default' }
  const tenantToken = 'ghp-canary-tenant-token-81d3b7c0'
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: tenantToken })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
  await setSecret(human, vault, { name: PRIVATE_KEY_SECRET, scope: tenantWide, value: pem })
  await grantSecret(human, PRIVATE_KEY_SECRET, tenantWide, { provider: 'github' })
  await setProvider(human, 'vcs', 'github', { config: { url: apiUrl } })
  const { machineId } = await withTenant(db, tenant.tenantId, async (trx) => {
    const project = await trx.selectFrom('projects').select('id').executeTakeFirstOrThrow()
    await trx
      .insertInto('vcs_repos')
      .values({
        tenant_id: tenant.tenantId,
        provider: 'github',
        repo: 'acme/app',
        project_id: project.id,
        created_by: tenant.human.id,
      })
      .execute()
    const machine = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'linux-01',
        token_hash: randomBytes(32),
        os: 'linux',
        executor_version: '0.1.0',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { machineId: machine.id }
  })
  const offered = async (features: readonly string[]) => {
    const { id } = await enqueueRun(human, {
      projectKey: 'alpha',
      jobTypeKey: 'check',
      workspace: { repo: 'acme/app', ref: 'main' },
    })
    await admin
      .updateTable('runs')
      .set({ state: 'offered', machine_id: machineId, offered_at: sql<Date>`now()` })
      .where('id', '=', id)
      .execute()
    const claimed = await withTenant(db, tenant.tenantId, (trx) =>
      claimedOffer(trx, tenant.tenantId, id, 256n << 20n, null, { vault, features, secure: true }),
    )
    return { id, offer: claimed.offer }
  }

  // An executor without the feature would run the job in cwd '': the run is refused, with no credential minted.
  const old = await offered(FEATURES.filter((feature) => feature !== 'workspace'))
  assert.equal(old.offer, null)
  const refused = await withTenant(db, tenant.tenantId, (trx) => loadRunView(trx, old.id))
  assert.match(refused.outcome.failureSummary ?? '', /protocol feature workspace/)

  // Without the App only the tenant token exists, and it reads every repository it can: refused, nothing minted.
  const noApp = await offered(FEATURES)
  assert.equal(noApp.offer, null)
  const noAppView = await withTenant(db, tenant.tenantId, (trx) => loadRunView(trx, noApp.id))
  assert.match(noAppView.outcome.failureSummary ?? '', /DR315 .*GitHub App/)
  assert.deepEqual(minted, [])

  await setProvider(human, 'vcs', 'github', { config: { url: apiUrl, app_id: '77' } })

  const { id, offer } = await offered(FEATURES)
  assert.ok(offer)
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
  const workspace = offer.job.workspace
  assert.ok(workspace)
  assert.deepEqual(workspace.secret_env, ['GIT_CONFIG_VALUE_0'])
  assert.deepEqual(
    offer.secret_env?.map((secret) => [secret.name, secret.value]),
    [['GIT_CONFIG_VALUE_0', header]],
  )
  assert.equal(offer.job.cwd, '')
  assert.ok(workspace.fetch.some((step) => step.args.includes(`${apiUrl}/acme/app.git`)))
  assert.deepEqual(minted, ['GET /repos/acme/app/installation', 'POST /app/installations/4242/access_tokens'])
  // The run's git commands never use the mirror as their repository: the run gets a clone of its own.
  assert.ok(workspace.checkout.every((step) => !step.args.includes('{mirror}') || step.args[0] === 'clone'))
  assert.deepEqual([workspace.pristine, workspace.scrub], [['config'], ['hooks', 'info']])
  // Everything of the Offer but its secret_env: argv, cwd, env, the checkout commands and their plain env.
  const visible = JSON.stringify(offer.job)
  for (const value of [token, tenantToken, header, Buffer.from(`x-access-token:${token}`).toString('base64')]) {
    assert.ok(!visible.includes(value), 'the credential is outside secret_env')
  }
  const redact = vault.remembered(id)
  assert.ok(redact)
  assert.ok(!redact(`fatal: ${header}`).includes(header))

  const event = (e: RunEvent) => applyRunEvent(human, machineId, e, new Date())
  await event({ kind: 'Admitted', run: id })
  await event({ kind: 'RunStarted', run: id, pid: 42, start_time: '1', boot_id: 'boot-1' })
  const view = await withTenant(db, tenant.tenantId, (trx) => loadRunView(trx, id))
  assert.ok(!JSON.stringify(view).includes(token))
  assert.ok(!JSON.stringify(view).includes(tenantToken))
  const mirrors = await admin
    .selectFrom('workspaces')
    .select(['machine_id', 'repo'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  assert.deepEqual(mirrors, [{ machine_id: machineId, repo: 'acme/app' }])
})
