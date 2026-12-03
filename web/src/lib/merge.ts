// What the merge box (P5-T31, parity rows 26 and 30) says about one pull request before a person clicks Merge. The
// server refuses a merge that is not open, is a draft, conflicts with its base or moved its head (DR334); the code host
// refuses what its branch rules forbid. Guilherme decided on 03/12/2026 that a web merge never gets around an approval
// flow, so the box also blocks a pull request that is not approved, whose CI is still running, or that is behind its
// base, even where the repository has no such rule; the server then merges only what the host reports mergeable as is.

/** The pull request facts the box reads (data/contract PullRequestJson has them all). */
export type MergeFacts = {
  state: string
  draft: boolean | null
  headSha: string | null
  mergeable: boolean | null
  ci: string | null
  review: string | null
  behind: boolean | null
}

export type MergeReadiness = { blocked: string | null; warnings: string[] }

export function mergeReadiness(pr: MergeFacts): MergeReadiness {
  const blocked =
    pr.state !== 'open'
      ? `It is ${pr.state}.`
      : pr.draft
        ? 'It is a draft: mark it ready on the code host first.'
        : !pr.headSha
          ? 'Its head commit is not known yet.'
          : pr.mergeable === false
            ? 'It conflicts with its base: resolve the conflict on the branch and push.'
            : pr.ci === 'failure'
              ? 'CI failed on its head.'
              : pr.review === 'changes_requested'
                ? 'Changes were requested.'
                : pr.ci === 'pending'
                  ? 'CI is still running on its head: wait for it to finish.'
                  : pr.review !== 'approved'
                    ? 'Not approved yet: it needs a review before it can be merged.'
                    : pr.behind
                      ? 'It is behind its base: update the branch first.'
                      : null
  if (blocked !== null) return { blocked, warnings: [] }
  const warnings: string[] = []
  if (pr.ci === null) warnings.push('No CI reported on its head.')
  if (pr.mergeable === null) warnings.push('The host has not worked out whether it merges cleanly.')
  return { blocked, warnings }
}

export const MERGE_METHODS = [
  { value: 'squash', label: 'Squash' },
  { value: 'merge', label: 'Merge commit' },
  { value: 'rebase', label: 'Rebase' },
] as const

export type MergeMethodName = (typeof MERGE_METHODS)[number]['value']

/** The member pref with the merge method last used (`pulls.merge-method`), so the box opens on it. */
export const MERGE_METHOD_PREF = 'pulls.merge-method'

export const methodOf = (value: unknown): MergeMethodName =>
  MERGE_METHODS.find((m) => m.value === value)?.value ?? 'squash'

/** The conflict map's shape (engines/webhooks/merge.ts ConflictMapView), as far as the helpers below read it. */
export type ConflictMap = {
  pullRequests: { id: string; number: number; title: string | null; repo: string; mergeable: boolean | null }[]
  overlaps: { a: string; b: string; files: string[]; more: number }[]
  order: string[]
  skipped: { id: string; reason: string }[]
}

export type Overlap = { id: string; number: number; title: string | null; files: string[]; more: number }

/** The other open pull requests that change a file `id` changes, most shared files first. */
export function overlapsOf(map: ConflictMap, id: string): Overlap[] {
  const byId = new Map(map.pullRequests.map((p) => [p.id, p]))
  return map.overlaps.flatMap((o) => {
    const other = o.a === id ? o.b : o.b === id ? o.a : null
    const pr = other === null ? undefined : byId.get(other)
    return pr ? [{ id: pr.id, number: pr.number, title: pr.title, files: o.files, more: o.more }] : []
  })
}

/** Where `id` stands in its repository's suggested merge order (1-based) and how many are in it; null when absent. */
export function orderOf(map: ConflictMap, id: string): { place: number; of: number } | null {
  const repo = map.pullRequests.find((p) => p.id === id)?.repo
  if (repo === undefined) return null
  const repoOrder = map.order.filter((o) => map.pullRequests.find((p) => p.id === o)?.repo === repo)
  const at = repoOrder.indexOf(id)
  return at < 0 ? null : { place: at + 1, of: repoOrder.length }
}
