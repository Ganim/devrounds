import type * as Monaco from 'monaco-editor'

export type MonacoApi = typeof Monaco

// The editor is built apart (web/monaco.ts → dist/monaco/, web/build.ts) and read on first use by URL: a literal
// import would pull its megabytes into the app's chunks. The URL is built at run time so esbuild leaves it alone.
let loading: Promise<MonacoApi> | null = null

/** Monaco, loaded once: its stylesheet, its worker and the DevRounds themes, which follow the page's theme. */
export function loadMonaco(): Promise<MonacoApi> {
  loading ??= start().catch((err: unknown) => {
    loading = null
    throw err
  })
  return loading
}

async function start(): Promise<MonacoApi> {
  const base = new URL('monaco/', document.baseURI)
  const env = globalThis as { MonacoEnvironment?: { getWorker: (id: string, label: string) => Worker } }
  env.MonacoEnvironment = { getWorker: () => new Worker(new URL('editor.worker.js', base), { type: 'module' }) }
  if (!document.getElementById('monaco-css')) {
    const link = document.createElement('link')
    link.id = 'monaco-css'
    link.rel = 'stylesheet'
    link.href = new URL('editor.css', base).href
    document.head.append(link)
  }
  const url = new URL('editor.js', base).href
  const { monaco } = (await import(url)) as { monaco: MonacoApi }
  applyTheme(monaco)
  new MutationObserver(() => applyTheme(monaco)).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })
  return monaco
}

// Monaco takes hex colors only and the V2 tokens are partly translucent, so each is resolved by the browser first. `value`
// is a token (`--text`) or any CSS color over tokens; every color here comes from the page's theme (ui/tokens.test.ts).
function hexOf(value: string): string {
  const probe = document.createElement('span')
  probe.style.color = value.startsWith('--') ? `var(${value})` : value
  document.body.append(probe)
  const rgb = getComputedStyle(probe).color
  probe.remove()
  const parts = rgb.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
  const [r = 0, g = 0, b = 0, a = 1] = parts
  const hex = (n: number) => Math.round(n).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}${a < 1 ? hex(a * 255) : ''}`
}

/** The editor in the V2 tokens: its background is the panel's (transparent), text, gutter and selection the theme's. */
function applyTheme(monaco: MonacoApi): void {
  const light = document.documentElement.dataset.theme === 'light'
  const accent = hexOf('--accent').slice(0, 7)
  const clear = hexOf('transparent')
  monaco.editor.defineTheme('devrounds', {
    base: light ? 'vs' : 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': clear,
      'editor.foreground': hexOf('--text'),
      'editorGutter.background': clear,
      'editorLineNumber.foreground': hexOf('--dim'),
      'editorLineNumber.activeForeground': hexOf('--muted'),
      'editor.selectionBackground': `${accent}55`,
      'editor.lineHighlightBackground': `${accent}14`,
      'editor.lineHighlightBorder': clear,
      // Find and hover widgets float over the code, so they take the page's solid background, not the glass.
      'editorWidget.background': hexOf('var(--bg1, var(--bg0))').slice(0, 7),
      'editorWidget.border': hexOf('--border2'),
      'scrollbarSlider.background': `${hexOf('--dim').slice(0, 7)}40`,
      'diffEditor.insertedTextBackground': `${hexOf('--ok').slice(0, 7)}26`,
      'diffEditor.removedTextBackground': `${hexOf('--bad').slice(0, 7)}26`,
      'diffEditor.insertedLineBackground': `${hexOf('--ok').slice(0, 7)}14`,
      'diffEditor.removedLineBackground': `${hexOf('--bad').slice(0, 7)}14`,
    },
  })
  monaco.editor.setTheme('devrounds')
}

/** The Monaco language of a path, by its file name or extension; plaintext when none claims it. */
export function languageOf(monaco: MonacoApi, path: string): string {
  const name = path.split('/').at(-1)?.toLowerCase() ?? ''
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.filenames?.some((f) => f.toLowerCase() === name)) return lang.id
    if (lang.extensions?.some((e) => name.endsWith(e.toLowerCase()))) return lang.id
  }
  return 'plaintext'
}
