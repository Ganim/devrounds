import type { Tone } from './tones.ts'

// How an agent session reads (P5-T16), shared by the sessions page and the work board's conversation (P5-T28): a
// feature never imports another, so the words live here. Typed by shape, not by the server's types (lib imports lib).

const STATE: Record<string, { tone: Tone; label: string }> = {
  working: { tone: 'info', label: 'working' },
  // Idle and ready for the next instruction: it needs someone, as cx-env's amber "aguardando".
  waiting_input: { tone: 'warn', label: 'waiting for input' },
  question: { tone: 'danger', label: 'question' },
  // Working with no hook since its run started (sessions/service.ts viewState): stuck before the agent came up.
  stalled: { tone: 'danger', label: 'stalled' },
  parked: { tone: 'idle', label: 'parked' },
  ended: { tone: 'neutral', label: 'ended' },
}

export const stateOf = (state: string): { tone: Tone; label: string } =>
  STATE[state] ?? { tone: 'neutral', label: state }

const EVENT: Record<string, string> = {
  start: 'agent started',
  prompt: 'turn started',
  stop: 'turn ended',
  notification: 'notified',
}

/** What the agent last said through its hooks, in words: the hook's message when it sent one. */
export function lastReportText(s: { lastReport: unknown }): string | null {
  const report = s.lastReport as { event?: string; message?: string } | null
  if (report?.message) return report.message
  return report?.event ? (EVENT[report.event] ?? report.event) : null
}
