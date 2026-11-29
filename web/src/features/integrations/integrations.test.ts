import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import {
  configChanges,
  issueIdOf,
  issuesOf,
  parseIssueId,
  parseSecretId,
  providerSecretOf,
  secretIdOf,
  trackersOf,
} from './integrations.ts'

// Why: these ids are links (#/vault/<id>, #/issues/<id>); one that does not read back opens "not found" with no error.
test('secret and issue ids read back, whatever the project key or identifier holds', () => {
  for (const project of [null, 'alpha', 'a:b']) {
    const id = secretIdOf({ name: 'tracker-key', environment: 'default', project })
    assert.deepEqual(parseSecretId(id), { name: 'tracker-key', environment: 'default', project })
  }
  assert.equal(parseSecretId('nonsense'), null)
  assert.deepEqual(parseIssueId(issueIdOf('tracker', 'ENG-1:x')), { provider: 'tracker', identifier: 'ENG-1:x' })
  assert.equal(parseIssueId(':ENG-1'), null)
})

// Why: the page shows "granted" for the secret a call would read; picking the other scope would show a provider as
// ready when its calls fail with DR201/DR403 (secrets/service.ts resolveProviderSecret).
test("a provider's secret is the project's own first, then the tenant-wide one, in environment default", () => {
  const secret = (project: string | null, environment = 'default') =>
    ({ name: 'k', project, environment, grants: [] }) as unknown as SecretJson
  const all = [secret(null), secret('alpha'), secret('beta', 'default'), secret('alpha', 'staging')]
  assert.equal(providerSecretOf(all, 'k', 'alpha'), all[1])
  assert.equal(providerSecretOf(all, 'k', 'gamma'), all[0])
  assert.equal(providerSecretOf([secret('alpha', 'staging')], 'k', 'alpha'), null)
})

test('settings send only what differs from the defaults; issues and trackers read defensively', () => {
  assert.deepEqual(configChanges(['url', 'org'], { url: 'https://x' }, { url: 'https://x', org: ' acme ' }), {
    org: 'acme',
  })
  assert.deepEqual(
    issuesOf({ issues: [{ id: 'i1', title: 'T', state: { name: 'Todo', type: 'unstarted' } }, { title: 'no id' }] }),
    [
      {
        id: 'i1',
        identifier: 'i1',
        title: 'T',
        url: null,
        state: { name: 'Todo', type: 'unstarted' },
        team: null,
        assignee: null,
        project: null,
        priority: null,
        labels: [],
        updatedAt: null,
        description: null,
      },
    ],
  )
  assert.deepEqual(issuesOf(null), [])
  const provider = (id: string, engine: string, tools: string[]) =>
    ({ provider: id, engine, tools: tools.map((name) => ({ name, risk: 'read' })) }) as unknown as ProviderJson
  const found = trackersOf([
    provider('t1', 'issue-tracking', ['t1_list_issues', 't1_get_issue']),
    provider('t2', 'issue-tracking', ['t2_list_issues']),
    provider('vcs', 'vcs', ['vcs_list_issues', 'vcs_get_issue']),
  ])
  assert.deepEqual(
    found.map((t) => [t.provider.provider, t.list, t.get]),
    [['t1', 't1_list_issues', 't1_get_issue']],
  )
})
