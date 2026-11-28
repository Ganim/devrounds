// The DR506 reason HTTP-API providers give for a failed answer: the status and the service's own message, cut short.
// The message goes to the agent and, redacted of vault values, into the call's audit row; a service's error message
// names what was wrong (a missing field, a permission), not the request's data.

const MAX_MESSAGE = 300

function messageOf(body: unknown): string | null {
  if (typeof body === 'string') return body.trim() === '' ? null : body
  if (typeof body !== 'object' || body === null) return null
  const record = body as Record<string, unknown>
  for (const key of ['message', 'detail', 'error']) {
    if (typeof record[key] === 'string') return record[key] as string
  }
  return null
}

/** `HTTP <status>: <message>`, or the message alone for a failure inside a 200 (GraphQL errors). */
export function statusReason(status: number, body: unknown): string {
  const message = messageOf(body)?.replace(/\s+/g, ' ').slice(0, MAX_MESSAGE) ?? null
  if (status >= 400) return message === null ? `HTTP ${status}` : `HTTP ${status}: ${message}`
  return message ?? 'the answer had no data'
}
