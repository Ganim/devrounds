/** One file of a unified diff, as the two texts a side-by-side diff editor compares. */
export type PatchFile = {
  path: string
  previousPath: string | null
  original: string
  modified: string
  binary: boolean
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * The files of a unified diff: `git diff`/`git format-patch` output (a `diff --git` header per file), or one file's
 * hunks alone as GitHub's pull request files carry them (then `path` names it). A diff holds only the lines around a
 * change, so each side is rebuilt with empty lines standing for the ones it left out: line numbers stay the file's
 * own, and the stand-ins are equal on both sides, so the diff editor folds them as unchanged. A hunk is read by the
 * line counts of its header, so what follows it (format-patch's `-- ` signature) is never taken for a change.
 */
export function parsePatch(text: string, path = ''): PatchFile[] {
  const files: PatchFile[] = []
  let file: PatchFile | null = null
  let old: string[] = []
  let neu: string[] = []
  // Lines the open hunk still holds on each side.
  let oldLeft = 0
  let newLeft = 0
  const close = () => {
    if (!file) return
    file.original = old.join('\n')
    file.modified = neu.join('\n')
    files.push(file)
    file = null
  }
  const open = (name: string, previous: string | null) => {
    close()
    file = { path: name, previousPath: previous, original: '', modified: '', binary: false }
    old = []
    neu = []
  }
  for (const line of text.split(/\r?\n/)) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0] ?? ' '
      const body = line.slice(1)
      if (mark === '+') {
        neu.push(body)
        newLeft--
      } else if (mark === '-') {
        old.push(body)
        oldLeft--
      } else if (mark !== '\\') {
        // Context, or a blank context line some tools strip to nothing.
        old.push(body)
        neu.push(body)
        oldLeft--
        newLeft--
      }
      continue
    }
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
    if (header) {
      open(header[2], header[1] === header[2] ? null : header[1])
      continue
    }
    const hunk = HUNK.exec(line)
    if (hunk) {
      if (!file) open(path, null)
      const [oldStart, oldCount, newStart, newCount] = [hunk[1], hunk[2] ?? '1', hunk[3], hunk[4] ?? '1'].map(Number)
      // Pad each side up to the hunk's first line (a count of 0 names the line before it).
      while (old.length < oldStart - (oldCount === 0 ? 0 : 1)) old.push('')
      while (neu.length < newStart - (newCount === 0 ? 0 : 1)) neu.push('')
      oldLeft = oldCount
      newLeft = newCount
      continue
    }
    if (file && /^Binary files |^GIT binary patch/.test(line)) (file as PatchFile).binary = true
  }
  close()
  return files
}
