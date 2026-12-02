import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import {
  byProject,
  configChanges,
  issueEdits,
  issueIdOf,
  issueOf,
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
        priorityValue: null,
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
    found.map((t) => [t.provider.provider, t.list, t.get, t.save]),
    [['t1', 't1_list_issues', 't1_get_issue', null]],
  )
})

// Why: a field sent unchanged overwrites the tracker's newer value without anyone seeing it, and a group that drops
// the issues with no project hides them from the page.
test('an edit sends only the changed fields, and issues group by project with the loose ones last', () => {
  const issue = issueOf({
    id: 'i1',
    identifier: 'ENG-1',
    title: 'Fix it',
    description: 'Steps',
    state: { name: 'Todo', type: 'unstarted' },
    priority: 2,
  })
  if (issue === null) return assert.fail('issue')
  const same = { title: 'Fix it', description: 'Steps', state: 'Todo', priority: '2' }
  assert.deepEqual(issueEdits(issue, same), {})
  assert.deepEqual(issueEdits(issue, { ...same, title: ' ', state: 'Done', priority: '0' }), {
    state: 'Done',
    priority: 0,
  })
  assert.deepEqual(issueEdits(issue, { ...same, title: ' Fix it now ', description: '' }), {
    title: 'Fix it now',
    description: '',
  })

  const issues = [
    { id: 'a', project: null },
    { id: 'b', project: { name: 'Web' } },
    { id: 'c', project: { name: 'Api' } },
    { id: 'd', project: { name: 'Web' } },
  ].flatMap((raw) => issueOf(raw) ?? [])
  assert.deepEqual(
    byProject(issues).map((g) => [g.project, g.issues.map((i) => i.id)]),
    [
      ['Api', ['c']],
      ['Web', ['b', 'd']],
      [null, ['a']],
    ],
  )
})
