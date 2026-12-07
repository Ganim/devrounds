import { Type } from '@sinclair/typebox'
import { tool } from '../../engines/hub/contract.ts'
import { graphql } from './graphql.ts'

// The key owner's Linear inbox for the notification dock (P5 parity row 9; cx-env linear-client.ts
// `unreadNotifications` / `markAllNotificationsRead`). The unread count is Linear's own, so reading in Linear empties
// the bubble on the next poll. Linear lists the newest notifications with `readAt` but has no read filter, so unread
// ones are filtered here; archived and snoozed ones are not in the default listing, and a snoozed one is skipped.

type Raw = Record<string, unknown>
const obj = (value: unknown): Raw | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Raw) : null
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export const INBOX_PAGE = 30
// Ids one marking call takes, one aliased mutation per id in a single request.
export const MARK_BATCH = 50
export const NOTIFICATION_ID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

export type InboxNotification = {
  id: string
  // Linear's notification type (issueComment, issueAssignedToYou, issueStatusChanged...).
  type: string
  createdAt: string
  actor: string | null
  tag: string | null
  title: string
  url: string | null
  comment: string | null
}

export type UnreadInbox = { unread: number; items: InboxNotification[] }

const UNREAD_QUERY = `query($first: Int!) {
  notificationsUnreadCount
  notifications(first: $first) { nodes { id type createdAt readAt snoozedUntilAt actor { name }
    ... on IssueNotification { issue { identifier title url } comment { body } }
    ... on ProjectNotification { project { name url } } } }
}`

export function readUnread(data: Raw, now: number): UnreadInbox {
  const list = obj(data.notifications)
  const items: InboxNotification[] = []
  for (const raw of Array.isArray(list?.nodes) ? (list.nodes as unknown[]) : []) {
    const n = obj(raw)
    if (n === null || typeof n.id !== 'string' || n.readAt != null) continue
    if (typeof n.snoozedUntilAt === 'string' && Date.parse(n.snoozedUntilAt) > now) continue
    const issue = obj(n.issue)
    const project = obj(n.project)
    const actor = obj(n.actor)?.name
    items.push({
      id: n.id,
      type: str(n.type),
      createdAt: str(n.createdAt),
      actor: typeof actor === 'string' ? actor : null,
      tag: typeof issue?.identifier === 'string' ? issue.identifier : null,
      title: str(issue?.title) || str(project?.name) || str(n.type),
      url: str(issue?.url) || str(project?.url) || null,
      comment: str(obj(n.comment)?.body).replace(/\s+/g, ' ').slice(0, 200) || null,
    })
  }
  const count = data.notificationsUnreadCount
  return { unread: typeof count === 'number' ? count : items.length, items }
}

const unreadNotifications = tool({
  name: 'linear_unread_notifications',
  risk: 'read',
  description: "The key owner's unread Linear inbox: Linear's own unread count and the newest unread notifications.",
  input: Type.Object({}, { additionalProperties: false }),
  call: async (_args, io) => readUnread(await graphql(io, UNREAD_QUERY, { first: INBOX_PAGE }), Date.now()),
})

const markNotificationsRead = tool({
  name: 'linear_mark_notifications_read',
  risk: 'write-internal',
  description:
    "Marks notifications of the key owner's Linear inbox read, by id (the dock's click). Returns how many Linear confirmed.",
  input: Type.Object(
    { ids: Type.Array(Type.String({ pattern: NOTIFICATION_ID }), { minItems: 1, maxItems: MARK_BATCH }) },
    { additionalProperties: false },
  ),
  call: async (args, io) => {
    // One alias per id; the ids are validated as uuids by the schema, so only variables travel in the query.
    const declared = args.ids.map((_, i) => `$i${i}: String!`).join(', ')
    const calls = args.ids.map((_, i) => `n${i}: notificationUpdate(id: $i${i}, input: $input) { success }`).join(' ')
    const variables: Record<string, unknown> = { input: { readAt: new Date().toISOString() } }
    args.ids.forEach((id, i) => {
      variables[`i${i}`] = id
    })
    const data = await graphql(io, `mutation($input: NotificationUpdateInput!, ${declared}) { ${calls} }`, variables)
    return { marked: args.ids.filter((_, i) => obj(data[`n${i}`])?.success === true).length }
  },
})

export const INBOX_TOOLS = [unreadNotifications, markNotificationsRead]
