import type { HttpRequest, HubIo } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'
import { apiBase, apiHeaders, installationToken } from './app.ts'

// One GitHub REST request for `repo`, with the credential the tenant set up: an installation token of the App when
// `app_id` is in the provider's config (app.ts), else vault secret `github-token` (a fine-grained personal token).
// Hub tools and the reconciliation both come through here, so switching a tenant to the App changes neither.

export const TOKEN_SECRET = 'github-token'

export async function repoToken(io: HubIo, repo: string): Promise<string> {
  return io.config.app_id === undefined ? io.secret(TOKEN_SECRET) : installationToken(io, repo)
}

/** The answer's body; a status >= 400 is DR506 through `io.failure`, naming the status and GitHub's message. */
export async function rest(
  io: HubIo,
  repo: string,
  request: Omit<HttpRequest, 'url' | 'headers'> & { path: string },
): Promise<unknown> {
  const answer = await io.http({
    method: request.method,
    url: `${apiBase(io)}${request.path}`,
    headers: apiHeaders(await repoToken(io, repo)),
    ...(request.body === undefined ? {} : { body: request.body }),
  })
  if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
  return answer.body
}
