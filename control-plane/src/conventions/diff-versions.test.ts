import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffVersions } from './diff-versions.ts'
import { type ConventionsFile, withDefaults } from './file.ts'

const file = (severity: 'warn' | 'block'): ConventionsFile => ({
  targets: [{ path: 'AGENTS.md' }],
  rules: [
    {
      key: 'engine.no-tool-names',
      section: 'Never',
      title: 'Never put a tool name in engine code',
      why: 'Providers are adapters.',
      check: { kind: 'judgment' },
      severity,
      evidence: [{ path: 'AGENTS.md', excerpt: 'Never put a vendor', role: 'source' }],
    },
  ],
})

test('a changed severity lists the rule under changed with field severity', () => {
  const diff = diffVersions(withDefaults(file('warn')), withDefaults(file('block')))
  assert.deepEqual(diff, {
    added: [],
    removed: [],
    changed: [{ key: 'engine.no-tool-names', item: 'rule', severity: 'block', fields: ['severity'] }],
    targets: { added: [], removed: [] },
    reordered: [],
  })
})

test('a proposal that only reorders rules and targets reports the order, since the render changes', () => {
  // An explicit target: the default one is the first target, which the reorder would change.
  const rule = { ...file('warn').rules[0], target: 'AGENTS.md' }
  const a = { targets: [{ path: 'AGENTS.md' }, { path: 'web/AGENTS.md' }], rules: [rule, { ...rule, key: 'b' }] }
  const b = { targets: [...a.targets].reverse(), rules: [...a.rules].reverse() }
  const diff = diffVersions(withDefaults(a), withDefaults(b))
  assert.deepEqual([diff.added, diff.removed, diff.changed, diff.reordered], [[], [], [], ['rules', 'targets']])
})
