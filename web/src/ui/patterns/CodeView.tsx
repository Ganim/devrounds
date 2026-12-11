import { useEffect, useRef, useState } from 'react'
import { languageOf, loadMonaco, type MonacoApi } from './monaco.ts'
import './CodeView.css'

// Read-only views over Monaco (P7-T04): the code viewer's file and a change side by side. Monaco loads on the first
// one drawn (patterns/monaco.ts); until then, and if it fails to load, the text shows as plain preformatted text, so
// a file is never hidden behind the editor.

type Mounted = { dispose: () => void }

function useMonaco(): { monaco: MonacoApi | null; failed: boolean } {
  const [state, setState] = useState<{ monaco: MonacoApi | null; failed: boolean }>({ monaco: null, failed: false })
  useEffect(() => {
    let live = true
    loadMonaco().then(
      (monaco) => live && setState({ monaco, failed: false }),
      () => live && setState({ monaco: null, failed: true }),
    )
    return () => {
      live = false
    }
  }, [])
  return state
}

const VIEW_OPTIONS = {
  readOnly: true,
  domReadOnly: true,
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  renderLineHighlight: 'line',
  fontFamily: 'var(--mono)',
  fontSize: 13,
  fixedOverflowWidgets: true,
} as const

/** A file, read-only, with its language's highlighting; `line` scrolls to and marks that line. */
export function CodeEditor({ path, text, line, label }: { path: string; text: string; line?: number; label: string }) {
  const host = useRef<HTMLDivElement>(null)
  const { monaco, failed } = useMonaco()
  useEffect(() => {
    if (!monaco || !host.current) return
    const model = monaco.editor.createModel(text, languageOf(monaco, path))
    const editor = monaco.editor.create(host.current, { ...VIEW_OPTIONS, model, ariaLabel: label })
    if (line) {
      editor.revealLineInCenter(line)
      editor.setSelection(new monaco.Range(line, 1, line, model.getLineMaxColumn(line)))
    }
    const mounted: Mounted[] = [editor, model]
    return () => {
      for (const m of mounted) m.dispose()
    }
  }, [monaco, path, text, line, label])
  if (failed) return <pre className="dr-code-plain">{text}</pre>
  return (
    <div className="dr-code" ref={host} aria-busy={monaco ? undefined : true}>
      {monaco ? null : <pre className="dr-code-plain">{text}</pre>}
    </div>
  )
}

/**
 * A change side by side (inline on a narrow screen): `original` and `modified` are the two sides, unchanged runs
 * folded so the changes are what shows.
 */
export function DiffView({
  path,
  original,
  modified,
  label,
}: {
  path: string
  original: string
  modified: string
  label: string
}) {
  const host = useRef<HTMLDivElement>(null)
  const { monaco, failed } = useMonaco()
  useEffect(() => {
    if (!monaco || !host.current) return
    const language = languageOf(monaco, path)
    const before = monaco.editor.createModel(original, language)
    const after = monaco.editor.createModel(modified, language)
    const editor = monaco.editor.createDiffEditor(host.current, {
      ...VIEW_OPTIONS,
      originalEditable: false,
      renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: true,
      renderSideBySideInlineBreakpoint: 720,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 4, revealLineCount: 20 },
      renderOverviewRuler: false,
      ariaLabel: label,
    })
    editor.setModel({ original: before, modified: after })
    const mounted: Mounted[] = [editor, before, after]
    return () => {
      for (const m of mounted) m.dispose()
    }
  }, [monaco, path, original, modified, label])
  if (failed) return <pre className="dr-code-plain">{modified}</pre>
  return <div className="dr-code dr-diff" ref={host} aria-busy={monaco ? undefined : true} />
}
