import type { HubIo } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'

// One Linear GraphQL request for the provider's tools (provider.ts, board.ts). A personal key (`lin_api_...`) goes in
// Authorization as is; an OAuth token takes Bearer. A GraphQL error inside a 200 fails the call like an HTTP error.

export const SECRET = 'linear-api-key'
export const DEFAULT_URL = 'https://api.linear.app/graphql'

export async function graphql(
  io: HubIo,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const key = await io.secret(SECRET)
  const answer = await io.http({
    method: 'POST',
    url: String(io.config.url ?? DEFAULT_URL),
    headers: { authorization: key.startsWith('lin_api_') ? key : `Bearer ${key}` },
    body: { query, variables },
  })
  const body = answer.body as { data?: Record<string, unknown>; errors?: { message?: unknown }[] } | null
  const message = body?.errors?.[0]?.message
  if (answer.status >= 400 || typeof message === 'string' || !body?.data) {
    io.failure(statusReason(answer.status, typeof message === 'string' ? message : answer.body))
  }
  return body.data
}
