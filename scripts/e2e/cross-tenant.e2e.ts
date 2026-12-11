#!/usr/bin/env node
// Cross-tenant check against a running control plane with two real tenants (P6-T15 criterion 2). The in-process suite
// (control-plane/src/tenancy/cross-tenant.test.ts) walks every route against a test database; this one asks a deployed
// server the same question with real tokens, so what the proxy, the access layer and the real data add is covered too.
//
//   DEVROUNDS_E2E_URL        base URL of the control plane, e.g. https://devrounds.example.com
//   DEVROUNDS_E2E_TOKEN_A    a human token of tenant A
//   DEVROUNDS_E2E_TOKEN_B    a human token of tenant B
//   DEVROUNDS_E2E_PROJECT_A  the key of a project of tenant A that has runs
//
// Tenant A's project must not exist for B: every route under it answers DR201, and nothing B lists carries a name, key
// or id of A's. Exits 1 on the first leak, 0 when none was found. Reads only; it creates nothing in either tenant.
import assert from 'node:assert/strict'

const url = required('DEVROUNDS_E2E_URL').replace(/\/$/, '')
const tokenA = required('DEVROUNDS_E2E_TOKEN_A')
const tokenB = required('DEVROUNDS_E2E_TOKEN_B')
const project = required('DEVROUNDS_E2E_PROJECT_A')

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is required (see the header of scripts/e2e/cross-tenant.e2e.ts)`)
    process.exit(2)
  }
  return value
}

async function get(path: string, token: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } })
  return { status: res.status, body: await res.text() }
}

// Project keys are unique per tenant, not globally: if B has a project with the same key, B's answers are about its
// own project and every route below would read as a leak. Refuse that pairing instead of reporting false leaks.
const listedForB = JSON.parse((await get('/api/projects/', tokenB)).body) as { projects?: { key: string }[] }
if (listedForB.projects?.some((p) => p.key === project)) {
  console.error(`tenant B has its own project ${project}; pick a project key of A that B does not have`)
  process.exit(2)
}

const base = `/api/projects/${encodeURIComponent(project)}`
const own = await get(`${base}/plan`, tokenA)
assert.equal(own.status, 200, `A cannot read its own project ${project}: ${own.status} ${own.body.slice(0, 200)}`)
const runs = JSON.parse((await get(`${base}/runs`, tokenA)).body) as { runs?: { id: string }[] }
const runId = runs.runs?.[0]?.id

// What of A's would show in an answer to B: the project's identity, plus every run id.
const secrets = [project, ...(runs.runs ?? []).map((run) => run.id)]
const aRoutes = [
  `${base}/plan`,
  `${base}/events`,
  `${base}/balance`,
  `${base}/export`,
  `${base}/runs`,
  `${base}/job-types`,
  `${base}/queues`,
  ...(runId ? [`${base}/runs/${runId}`, `${base}/runs/${runId}/logs`] : []),
]

const leaks: string[] = []
for (const route of aRoutes) {
  const res = await get(route, tokenB)
  // A leak can answer in a non-JSON body (the export is YAML); judge it by status, not by a parse error.
  let code: string | undefined
  try {
    code = (JSON.parse(res.body || '{}') as { code?: string }).code
  } catch {
    code = undefined
  }
  if (res.status !== 404 || code !== 'DR201')
    leaks.push(`GET ${route} answered ${res.status} ${code ?? ''} to tenant B`)
}
for (const route of ['/api/projects/', '/api/machines/', '/api/secrets/', '/api/account/', '/api/usage/']) {
  const res = await get(route, tokenB)
  for (const secret of secrets) {
    if (res.body.includes(secret)) leaks.push(`GET ${route} shows ${secret} of tenant A to tenant B`)
  }
}

if (leaks.length > 0) {
  console.error(leaks.join('\n'))
  process.exit(1)
}
console.log(`cross-tenant: ${aRoutes.length} routes refused to B, ${secrets.length} identifiers absent from B's lists`)
