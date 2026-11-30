import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claudeCode } from './provider.ts'

// A terminal session starts interactive Claude Code in a directory it may never have trusted; its trust question
// would hold the hidden console forever (F-0019). The record must match the key Claude Code looks up: the resolved
// path with forward slashes, in .claude.json under CLAUDE_CONFIG_DIR, else the user's home.
test('a terminal launch marks its directory trusted; a headless one sets nothing', () => {
  const launch = { prompt: 'hi', cwd: 'C:\\work\\repo\\', session: { id: 's', resume: false } }
  assert.deepEqual(claudeCode.command({ ...launch, terminal: { hook: 'devrounds session hook' } }).jsonSet, [
    {
      dir_env: ['CLAUDE_CONFIG_DIR', 'USERPROFILE'],
      file: '.claude.json',
      path: ['projects', 'C:/work/repo', 'hasTrustDialogAccepted'],
      value: true,
    },
  ])
  assert.equal(claudeCode.command(launch).jsonSet, undefined)
})
