import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { FEATURES, type RunEvent } from '../executor/protocol.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { claimedOffer } from '../runs/dispatch.ts'
import { applyRunEvent } from '../runs/record.ts'
import { loadRunView } from '../runs/view.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'

// P6-T13 criterion 1: the checkout credential of a workspace run reaches the machine only as a secret_env entry the
// executor keeps for the checkout commands; it is in no argument, URL, run variable or run view, and redaction knows
// it. The machine that ran it is then recorded as holding the mirror (criterion 2's warm placement reads that row).
test('a workspace run carries its checkout credential only as a step secret, and records the mirror at start', async () => {
  const { db, admin, newTenant } = await testDb()
  const tenant = await newTenant()
  const human: Ctx = { db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await putJobType(human, 'alpha', { key: 'check', command: { program: 'make', args: ['test'] } })
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const tenantWide = { project: null, environment: 'default' }
  const token = 'ghp-canary-workspace-5f2c9a71e04b'
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: token })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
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
  assert.ok(workspace.fetch.some((step) => step.args.includes('https://github.com/acme/app.git')))
  // Everything of the Offer but its secret_env: argv, cwd, env, the checkout commands and their plain env.
  const visible = JSON.stringify(offer.job)
  for (const value of [token, header, Buffer.from(`x-access-token:${token}`).toString('base64')]) {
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
  const mirrors = await admin
    .selectFrom('workspaces')
    .select(['machine_id', 'repo'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  assert.deepEqual(mirrors, [{ machine_id: machineId, repo: 'acme/app' }])
})
