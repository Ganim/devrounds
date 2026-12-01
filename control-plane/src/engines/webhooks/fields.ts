import type { Selectable } from 'kysely'
import type { PullRequestsTable } from '../../db/schema.ts'

export type PullRow = Selectable<PullRequestsTable>

// Flow input values of this shape only: identifiers, refs, shas, numbers. A title or a comment never reaches a job's
// argv or env through a template. The fields come from the code host, written by whoever can push to or comment on
// the repository.
const SAFE_INPUT = /^[A-Za-z0-9_.:/#@+-]{0,200}$/
const MAX_INPUT = 50

/** The fields of a pull request a trigger can match and a flow can read (`mergeable` empty while unknown). */
export function pullFields(pr: PullRow): Record<string, string> {
  return {
    number: String(pr.number),
    state: pr.state,
    ci: pr.ci ?? '',
    review: pr.review ?? '',
    head_sha: pr.head_sha ?? '',
    head_ref: pr.head_ref ?? '',
    base_ref: pr.base_ref ?? '',
    draft: pr.draft === null ? '' : String(pr.draft),
    mergeable: pr.mergeable === null ? '' : String(pr.mergeable),
    title: pr.title ?? '',
  }
}

/** `base` plus every field of `fields` of a safe shape, at most MAX_INPUT names in all: a flow run's input. */
export function safeInput(base: Record<string, string>, fields: Record<string, string>): Record<string, string> {
  const input = { ...base }
  for (const [name, value] of Object.entries(fields)) {
    if (Object.keys(input).length >= MAX_INPUT) break
    if (!(name in input) && SAFE_INPUT.test(value)) input[name] = value
  }
  return input
}

/** The subject of pull request `number`: a trigger fire's and a pull-request flow run's source key. */
export function pullSubject(provider: string, repo: string, number: number): string {
  return `${provider}:${repo}#${number}`
}
