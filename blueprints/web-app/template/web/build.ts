import { copyFile, mkdir } from 'node:fs/promises'
import { build } from 'esbuild'

await mkdir('dist', { recursive: true })
await build({ entryPoints: ['src/main.tsx'], bundle: true, format: 'esm', outfile: 'dist/main.js', minify: true })
await copyFile('index.html', 'dist/index.html')
