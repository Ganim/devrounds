import type { endpoints } from './contract.ts'

// Apart from live.ts, which needs the query client (a .tsx node cannot load), so contract.test.ts can check it.

type QueryName = keyof typeof endpoints

/**
 * The queries each live topic refreshes (topics: control-plane migrations/0035_live_notify.ts and the gateway's
 * `machine`). `reset` (events may have been lost) refreshes everything; `log` feeds the run log tail (live.ts
 * onRunLog); a topic no page shows yet maps to [].
 */
export const TOPIC_QUERIES: Record<string, QueryName[] | 'all'> = {
  reset: 'all',
  plan: ['plan', 'balance', 'events'],
  job: ['jobs', 'queues'],
  run: ['runs', 'run', 'jobs', 'queues', 'machines', 'indicators', 'indicatorsNow'],
  log: [],
  queue: ['queues', 'jobs'],
  machine: ['machines', 'indicatorsNow'],
  gate: ['indicators', 'indicatorsNow'],
  conventions: ['conventions', 'conventionsVersion', 'conventionsDiff'],
  flow: [],
}

/** The queries to refresh for `topics`, 'all' when one of them says so; unknown topics refresh nothing. */
export function queriesOf(topics: Iterable<string>): Set<QueryName> | 'all' {
  const names = new Set<QueryName>()
  for (const topic of topics) {
    const mapped = TOPIC_QUERIES[topic] ?? []
    if (mapped === 'all') return 'all'
    for (const name of mapped) names.add(name)
  }
  return names
}
