import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { THEME_BOOT_SCRIPT } from './src/data/prefs.ts'

// web/dist is gitignored; the control plane serves it at `/` (hash routes, so no server-side fallback is needed).
const dist = fileURLToPath(new URL('./dist/', import.meta.url))

// The installed app's colors (P5-T23 PWA manifest and icon) come from ui/tokens.css, so a redesign still lands by
// editing the tokens alone: the dark background and the dark theme's accent.
const tokens = await readFile(new URL('./src/ui/tokens.css', import.meta.url), 'utf8')
const token = (name: string) => {
  const found = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,8})`).exec(tokens)
  if (!found) throw new Error(`web/build.ts: --${name} is not a hex color in ui/tokens.css`)
  return found[1]
}
const background = token('gray-12')
const accent = token('violet-4')

// The theme lands on <html> before the first paint, so a reload never flashes the other theme. The app page links the
// manifest, so a phone can install it and receive web push (iOS only delivers push to an installed web app).
// The app page is the cx-env V2 panel's (page-v2.html @7d69dd2): `data-ui="v2"` turns on its CSS, and the viewport
// blocks zoom as the panel does (an accidental pinch on the phone left the layout cropped; the owner's trade-off).
const page = (title: string, name: string, app = false) => `<!doctype html>
<html ${app ? 'lang="pt-BR" data-ui="v2"' : 'lang="en"'}>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="${app ? 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content' : 'width=device-width, initial-scale=1, viewport-fit=cover'}" />
    <meta name="color-scheme" content="dark light" />
    <title>${title}</title>
    <script>${THEME_BOOT_SCRIPT}</script>${
      app
        ? `
    <link rel="manifest" href="manifest.webmanifest" />
    <link rel="icon" href="icon.svg" type="image/svg+xml" />
    <meta name="theme-color" content="${background}" />
    <meta name="apple-mobile-web-app-capable" content="yes" />`
        : ''
    }
    <link rel="stylesheet" href="${name}.css" />${
      app
        ? `
    <link rel="stylesheet" href="v2.css" id="css-v2" />
    <link rel="stylesheet" href="v1.css" id="css-v1" media="not all" />`
        : ''
    }
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${name}.js"></script>
  </body>
</html>
`

const manifest = {
  name: 'DevRounds',
  short_name: 'DevRounds',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: background,
  theme_color: background,
  icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
}

const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="112" fill="${background}" />
  <text x="256" y="320" text-anchor="middle" font-family="system-ui, sans-serif" font-size="200" font-weight="700" fill="${accent}">DR</text>
</svg>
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
// The service worker on its own: a classic script at the root, so its scope is the whole app.
await build({
  entryPoints: { sw: fileURLToPath(new URL('./src/app/sw.ts', import.meta.url)) },
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
})
// The code viewer's editor (P7-T04, monaco.ts): an entry and a worker of their own under monaco/, which
// ui/patterns/monaco.ts imports by URL on first use, so the app bundle and its first paint stay as they were.
// The codicon font goes beside them (the file loader), referenced by monaco/editor.css.
await build({
  entryPoints: {
    editor: fileURLToPath(new URL('./monaco.ts', import.meta.url)),
    'editor.worker': fileURLToPath(
      new URL('./node_modules/monaco-editor/esm/vs/editor/editor.worker.js', import.meta.url),
    ),
  },
  outdir: `${dist}monaco/`,
  // Each language's grammar is a dynamic import in Monaco: its own chunk, read when a file of it opens.
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  loader: { '.ttf': 'file' },
  assetNames: '[name]-[hash]',
})
// The cx-env panels' own stylesheets, each a file of its own after app.css (so they win where both style an element):
// cx-env serves its V2 (page-v2.html) and its V1 (page.html) as two pages, and the two sheets share class names and
// :root tokens, so they cannot both apply. A screen the V2 opens in the V1 (P5-T53, ui/v1/V1Page.tsx) turns v2.css off
// and v1.css on through their `media`, the way cx-env's link to /v1/ swaps the whole page. Both load up front, so the
// swap never waits on the network.
await copyFile(new URL('./src/ui/v2/v2.css', import.meta.url), `${dist}v2.css`)
await copyFile(new URL('./src/ui/v1/v1.css', import.meta.url), `${dist}v1.css`)
await writeFile(`${dist}index.html`, page('DevRounds', 'app', true))
await writeFile(`${dist}gallery.html`, page('DevRounds UI gallery', 'gallery'))
await writeFile(`${dist}manifest.webmanifest`, `${JSON.stringify(manifest, null, 2)}\n`)
await writeFile(`${dist}icon.svg`, icon)
