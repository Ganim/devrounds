import { mkdir, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { THEME_BOOT_SCRIPT } from './src/data/prefs.ts'

// web/dist is gitignored; the control plane serves it at `/` (hash routes, so no server-side fallback is needed).
const dist = fileURLToPath(new URL('./dist/', import.meta.url))

// The theme lands on <html> before the first paint, so a reload never flashes the other theme.
const page = (title: string, name: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="color-scheme" content="dark light" />
    <title>${title}</title>
    <script>${THEME_BOOT_SCRIPT}</script>
    <link rel="stylesheet" href="${name}.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${name}.js"></script>
  </body>
</html>
`

// splitting: code behind a dynamic import (the graph pattern: React Flow and dagre) goes to its own chunk under
// chunks/ and loads on first use, so the first paint does not wait for it (P5 design §3 call 13). CSS stays one file
// per entry (app.css, gallery.css): a lazy module imports no CSS; ui/patterns/Graph.tsx, loaded eagerly, imports the
// graph styles.
await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })
// gallery: every primitive and pattern in both themes, no data (ui/gallery.tsx); its own entry, so the app's code
// does not grow (shared modules land in a shared chunk).
await build({
  entryPoints: {
    app: fileURLToPath(new URL('./src/app/main.tsx', import.meta.url)),
    gallery: fileURLToPath(new URL('./src/ui/gallery.tsx', import.meta.url)),
  },
  outdir: dist,
  chunkNames: 'chunks/[name]-[hash]',
  splitting: true,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
  sourcemap: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
await writeFile(`${dist}index.html`, page('DevRounds', 'app'))
await writeFile(`${dist}gallery.html`, page('DevRounds UI gallery', 'gallery'))
