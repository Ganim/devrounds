import assert from 'node:assert/strict'
import { test } from 'node:test'
import { transcriptTelemetry } from './telemetry.ts'

// The transcript is Claude Code's own format, which changes without notice; a wrong reading shows a wrong context
// share or a subagent stuck "running" and fails nothing else. The lines below follow its 2026-12 shape.
const lines = [
  // A first line cut by the tail read.
  'ol_use","id":"x"}]}}',
  {
    type: 'assistant',
    timestamp: '2026-12-03T10:00:00Z',
    message: {
      model: 'claude-opus-5-5',
      usage: { input_tokens: 10, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 2_000 },
      content: [
        { type: 'tool_use', id: 'fg', name: 'Agent', input: { description: 'Map routes', subagent_type: 'Explore' } },
        { type: 'tool_use', id: 'bg', name: 'Agent', input: { description: 'Run gate', run_in_background: true } },
        { type: 'tool_use', id: 'rd', name: 'Read', input: { file_path: 'a.ts' } },
      ],
    },
  },
  // A subagent's own reply: neither the main context nor a subagent of the session.
  {
    type: 'assistant',
    isSidechain: true,
    message: { model: 'claude-haiku-5-5', usage: { input_tokens: 900_000 }, content: [] },
  },
  {
    type: 'user',
    timestamp: '2026-12-03T10:01:00Z',
    toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'bg' }] },
  },
  {
    type: 'user',
    timestamp: '2026-12-03T10:02:00Z',
    message: { content: [{ type: 'tool_result', tool_use_id: 'fg', is_error: true }] },
  },
  {
    type: 'queue-operation',
    timestamp: '2026-12-03T10:05:00Z',
    content: '<task-notification><task-id>a1</task-id><status>completed</status></task-notification>',
  },
  {
    type: 'assistant',
    message: {
      model: 'claude-opus-5-5',
      usage: { input_tokens: 5, cache_read_input_tokens: 60_000 },
      content: [{ type: 'tool_use', id: 'live', name: 'Agent', input: { description: 'Review' } }],
    },
  },
]

test('transcript telemetry: main context, model and subagent lifecycle', () => {
  const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
  const telemetry = transcriptTelemetry(text)
  assert.equal(telemetry.model, 'claude-opus-5-5')
  assert.deepEqual(telemetry.context, { tokens: 60_005, window: 200_000 })
  assert.deepEqual(
    telemetry.subagents.map((agent) => [agent.id, agent.type, agent.background, agent.status, agent.endedAt]),
    [
      ['fg', 'Explore', false, 'failed', '2026-12-03T10:02:00Z'],
      ['bg', null, true, 'completed', '2026-12-03T10:05:00Z'],
      ['live', null, false, 'running', null],
    ],
  )
})
