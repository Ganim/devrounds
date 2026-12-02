// The live lines of a running run's log (GET /runs/:id/logs/live, P5-T34) sit after its stored lines until a stored
// segment holds them too: the executor sends each line live within a poll, then ships it in a segment up to 30 s later.

/** Live lines kept at most; past it the oldest go, as the stored log has them by then or soon. */
export const LIVE_LINES = 2000

/** `live` with `lines` appended, the oldest dropped past LIVE_LINES. */
export function appendLive(live: string[], lines: string[]): string[] {
  const next = [...live, ...lines]
  return next.length > LIVE_LINES ? next.slice(next.length - LIVE_LINES) : next
}

/**
 * `live` without the lines a newly stored page brought (`stored`, in seq order). Each stored line takes out the first
 * live line with its text, so the order of the two streams within a poll (the executor sends stdout before stderr, the
 * log keeps them as written) never leaves a line twice. A stored line with no live twin (written before the watch
 * opened, or dropped past LIVE_LINES) takes out nothing, unless the same text comes again later: a line repeated
 * verbatim may then show one copy short until its own segment is stored.
 */
export function settleLive(live: string[], stored: string[]): string[] {
  if (live.length === 0 || stored.length === 0) return live
  const left = [...live]
  for (const text of stored) {
    const at = left.indexOf(text)
    if (at !== -1) left.splice(at, 1)
  }
  return left
}
