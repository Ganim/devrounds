import type { Tone } from '../../lib/tones.ts'

// The overview's pure rules (P5-T33): what needs a person, in one list, and how a budget cap typed in a form reads.

export type AttentionItem = { key: string; tone: Tone; title: string; meta: string; href: string }

/** What the overview counts; each is what one page already lists. */
export type AttentionCounts = {
  parkedFlowRuns: number
  sessionsAsking: number
  conventionsProposal: number | null
  visualProposals: number
  patrolsToConfirm: number
  overBudget: string[]
  openFindings: number
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * One row per kind of thing that waits for a person, most blocking first; kinds with nothing waiting are left out, so
 * an empty list means nothing waits. Findings come last: they are work to schedule, not a run held up.
 */
export function attentionItems(c: AttentionCounts): AttentionItem[] {
  const items: AttentionItem[] = []
  if (c.parkedFlowRuns > 0) {
    items.push({
      key: 'parked',
      tone: 'danger',
      title: plural(c.parkedFlowRuns, 'flow run parked', 'flow runs parked'),
      meta: 'Each waits for a person to answer or resume it',
      href: '#/notifications',
    })
  }
  if (c.sessionsAsking > 0) {
    items.push({
      key: 'sessions',
      tone: 'danger',
      title: plural(c.sessionsAsking, 'session asks a question', 'sessions ask a question'),
      meta: 'An agent stopped to ask',
      href: '#/sessions',
    })
  }
  if (c.overBudget.length > 0) {
    items.push({
      key: 'budget',
      tone: 'warn',
      title: plural(c.overBudget.length, 'agent budget holds runs', 'agent budgets hold runs'),
      meta: `Queued runs of ${c.overBudget.join(', ')} wait for a release, the next day or a higher cap`,
      href: '#/overview',
    })
  }
  if (c.conventionsProposal !== null) {
    items.push({
      key: 'conventions',
      tone: 'info',
      title: `Conventions proposal ${c.conventionsProposal} to decide`,
      meta: 'Approve or reject it',
      href: '#/conventions',
    })
  }
  if (c.visualProposals > 0) {
    items.push({
      key: 'visual',
      tone: 'info',
      title: plural(c.visualProposals, 'visual baseline to decide', 'visual baselines to decide'),
      meta: 'The visual check stays red until a person decides',
      href: '#/visual',
    })
  }
  if (c.patrolsToConfirm > 0) {
    items.push({
      key: 'patrols',
      tone: 'info',
      title: plural(c.patrolsToConfirm, 'monitor version to confirm', 'monitor versions to confirm'),
      meta: 'A stored version runs only once a person arms it',
      href: '#/monitors',
    })
  }
  if (c.openFindings > 0) {
    items.push({
      key: 'findings',
      tone: 'idle',
      title: plural(c.openFindings, 'open finding', 'open findings'),
      meta: 'Recorded problems not fixed yet',
      href: '#/findings',
    })
  }
  return items
}

/**
 * A cap typed in the budget form: blank is no cap (null), otherwise a number above 0; `invalid` for anything else, so
 * the form can refuse it before the server does (holding runs is the hold, never a cap of 0).
 */
export function capOf(text: string): number | null | 'invalid' {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const n = Number(trimmed)
  return Number.isFinite(n) && n > 0 ? n : 'invalid'
}
