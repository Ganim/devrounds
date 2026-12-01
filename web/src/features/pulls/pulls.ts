import type { PullRequestJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// What the pull requests list and panel say about one pull request, from the code host's state DevRounds stored
// (pull_requests, engines/webhooks). Unknown is its own answer: the host computes mergeability and "behind" lazily,
// and a pull request with no check suite has no CI, so null never reads as a pass.

/** The member pref that names the label a pull request carries once it is ready for review (`pulls.ready-label`). */
export const READY_LABEL_PREF = 'pulls.ready-label'

/**
 * The member pref that names where "Ask for review" posts (P5-T23): a chat conversation id and the people to mention.
 * Read by the control plane (notifications/review-request.ts REVIEW_PREF), so the shape is a contract.
 */
export const REVIEW_PREF = 'pulls.review-channel'
export type ReviewTarget = { conversation: string; mentions?: string[] }

/**
 * The message "Ask for review" posts, for the dialog's preview. The control plane composes the real one
 * (notifications/review-request.ts reviewLines, the title without the task key there too); this mirrors it so the
 * preview reads the same, and a difference only misleads the preview, never the post.
 */
export function reviewPreview(pr: Pick<PullRequestJson, 'url' | 'title' | 'task'>, mentions: string[]): string {
  let title = (pr.title ?? '').trim()
  if (pr.task) {
    const key = pr.task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const stripped = title
      .replace(new RegExp(`[\\[(]?\\b${key}\\b[\\])]?\\s*[:–—-]?`, 'g'), ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[:–—-]\s*/, '')
      .replace(/\s*[:–—-]$/, '')
      .trim()
    if (stripped !== '') title = stripped
  }
  const lines = [`RFR - ${pr.url ?? ''}`, title]
  if (mentions.length > 0) lines.push(mentions.map((id) => `@${id}`).join(' '))
  return lines.join('\n')
}

export type Fact = { key: string; tone: Tone; label: string; title?: string }

const CI: Record<string, Omit<Fact, 'key'>> = {
  success: { tone: 'ok', label: 'CI passed' },
  failure: { tone: 'danger', label: 'CI failed' },
  pending: { tone: 'info', label: 'CI running' },
}

export const ciFact = (pr: PullRequestJson): Fact => {
  const { success, failure, pending } = pr.checks
  const title = `${success} passed, ${failure} failed, ${pending} running check suites on the head`
  return { key: 'ci', ...(CI[pr.ci ?? ''] ?? { tone: 'idle', label: 'no CI' }), title }
}

export const reviewFact = (pr: PullRequestJson): Fact =>
  pr.review === 'approved'
    ? { key: 'review', tone: 'ok', label: 'approved' }
    : pr.review === 'changes_requested'
      ? { key: 'review', tone: 'warn', label: 'changes requested' }
      : { key: 'review', tone: 'idle', label: 'no review' }

export const conflictFact = (pr: PullRequestJson): Fact =>
  pr.mergeable === false
    ? { key: 'conflict', tone: 'danger', label: 'conflict' }
    : pr.mergeable === true
      ? { key: 'conflict', tone: 'ok', label: 'no conflict' }
      : { key: 'conflict', tone: 'idle', label: 'conflict unknown', title: 'The host has not worked it out yet.' }

export const hasReadyLabel = (pr: PullRequestJson, readyLabel: string): boolean =>
  readyLabel !== '' && pr.labels.includes(readyLabel)

/** The facts a row shows, most telling first (a phone shows two): an open one's checks, then ready and draft. */
export function factsOf(pr: PullRequestJson, readyLabel: string): Fact[] {
  const facts: Fact[] = []
  if (pr.state === 'open') {
    facts.push(ciFact(pr), conflictFact(pr), reviewFact(pr))
    if (pr.behind) facts.push({ key: 'behind', tone: 'warn', label: 'behind base' })
  }
  if (hasReadyLabel(pr, readyLabel)) facts.push({ key: 'ready', tone: 'ok', label: 'ready', title: readyLabel })
  if (pr.draft) facts.push({ key: 'draft', tone: 'idle', label: 'draft' })
  return facts
}

const LIFECYCLE: Record<string, Tone> = { merged: 'ok', closed: 'idle' }

/** The row's status dot: the worst open check, else the lifecycle. */
export function statusOf(pr: PullRequestJson, readyLabel: string): { tone: Tone; live: boolean; label: string } {
  if (pr.state !== 'open') return { tone: LIFECYCLE[pr.state] ?? 'neutral', live: false, label: pr.state }
  if (pr.ci === 'failure') return { tone: 'danger', live: false, label: 'CI failed' }
  if (pr.mergeable === false) return { tone: 'danger', live: false, label: 'conflict' }
  if (pr.review === 'changes_requested') return { tone: 'warn', live: false, label: 'changes requested' }
  if (pr.behind) return { tone: 'warn', live: false, label: 'behind base' }
  if (pr.ci === 'pending') return { tone: 'info', live: true, label: 'CI running' }
  if (hasReadyLabel(pr, readyLabel)) return { tone: 'ok', live: false, label: 'ready' }
  return {
    tone: pr.ci === 'success' ? 'ok' : 'neutral',
    live: false,
    label: pr.ci === 'success' ? 'CI passed' : 'open',
  }
}

/** The quick filters over the loaded list, as cx-env's PR chips: what needs someone's hand. */
export const FOCUSES = [
  { value: 'all', label: 'All', test: () => true },
  { value: 'failing', label: 'CI failed', test: (pr: PullRequestJson) => pr.ci === 'failure' },
  { value: 'conflict', label: 'Conflict', test: (pr: PullRequestJson) => pr.mergeable === false },
  { value: 'behind', label: 'Behind', test: (pr: PullRequestJson) => pr.behind === true },
  { value: 'changes', label: 'Changes requested', test: (pr: PullRequestJson) => pr.review === 'changes_requested' },
  { value: 'ready', label: 'Ready', test: (pr: PullRequestJson, readyLabel: string) => hasReadyLabel(pr, readyLabel) },
] as const

export type Focus = (typeof FOCUSES)[number]['value']

/** Whether `pr` matches the free text `q`: number, title, branch, repository, task key or label. */
export function matchesText(pr: PullRequestJson, q: string): boolean {
  const term = q.trim().toLowerCase().replace(/^#/, '')
  if (term === '') return true
  return [String(pr.number), pr.title, pr.headRef, pr.repo, pr.task, ...pr.labels].some((value) =>
    value?.toLowerCase().includes(term),
  )
}

const FLOW_RUN: Record<string, Tone> = { running: 'info', done: 'ok', parked: 'warn', cancelled: 'idle' }

export const flowRunTone = (state: string): Tone => FLOW_RUN[state] ?? 'neutral'

/** An https link the host gave, or null: a stored url is checked by the database, this keeps the page safe anyway. */
export const safeHostLink = (url: string | null): string | null => (url?.startsWith('https://') ? url : null)
