/** The flow the board follows unless the URL names another (`?flow=`). */
export const DEFAULT_FLOW = 'task-to-pr'

/** The run input the document's templates read (`{{input.repo}}`), in order of first use: what a start must give. */
export function inputNamesOf(doc: { nodes: unknown }): string[] {
  const names = new Set<string>()
  for (const [, name] of JSON.stringify(doc.nodes).matchAll(/\{\{\s*input\.([A-Za-z0-9_]{1,64})\s*\}\}/g))
    names.add(name)
  return [...names]
}

/**
 * The input a start of the delivery flow on a task with no run gives: each name the document reads, from the newest
 * board run that has it, and `repo` from `fallbackRepo` (a linked pull request's repository) when no run has one.
 * `missing` names what stays unset, so the start is refused with a reason instead of a DR101 from the server.
 */
export function startInput(
  names: string[],
  runs: { input: Record<string, string> }[],
  fallbackRepo: string | null,
): { input: Record<string, string>; missing: string[] } {
  const input: Record<string, string> = {}
  const missing: string[] = []
  for (const name of names) {
    const value = runs.find((r) => r.input[name])?.input[name] ?? (name === 'repo' ? fallbackRepo : null)
    if (value) input[name] = value
    else missing.push(name)
  }
  return { input, missing }
}
