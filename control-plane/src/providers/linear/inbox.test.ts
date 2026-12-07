import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readUnread } from './inbox.ts'

// Why: the dock shows what this reads from a GraphQL answer nobody types for us; a field Linear renames or a read or
// snoozed notification leaking in would show wrong items with no error.
test("the unread inbox keeps unread, unsnoozed notifications and Linear's own count", () => {
  const now = Date.parse('2026-12-01T12:00:00Z')
  const inbox = readUnread(
    {
      notificationsUnreadCount: 7,
      notifications: {
        nodes: [
          {
            id: 'a',
            type: 'issueMention',
            createdAt: '2026-12-01T10:00:00Z',
            actor: { name: 'Ana' },
            issue: { identifier: 'FLOWS-1', title: 'Fix it', url: 'https://linear.app/x/issue/FLOWS-1' },
            comment: { body: 'look\n  at   this' },
          },
          { id: 'b', type: 'issueMention', readAt: '2026-12-01T11:00:00Z' },
          { id: 'c', type: 'issueMention', snoozedUntilAt: '2026-12-02T00:00:00Z' },
          { id: 'd', type: 'projectUpdate', project: { name: 'Roadmap', url: 'https://linear.app/x/project/r' } },
        ],
      },
    },
    now,
  )
  assert.equal(inbox.unread, 7)
  assert.deepEqual(
    inbox.items.map((i) => [i.id, i.tag, i.title, i.comment]),
    [
      ['a', 'FLOWS-1', 'Fix it', 'look at this'],
      ['d', null, 'Roadmap', null],
    ],
  )
})
