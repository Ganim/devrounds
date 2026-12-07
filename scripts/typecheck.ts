import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// The two projects share no files, so their checks run at once: the gate's typecheck takes as long as the slower one
// (F-0087: it ran one after the other and its p50 rose 33 % over a week). Each output is printed whole when its check
// ends, so a red one reads as one block instead of two interleaved.
const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url))

function check(project: string): Promise<{ project: string; code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsc, '-p', project], { cwd: root, windowsHide: true })
    const chunks: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => chunks.push(c))
    child.stderr.on('data', (c: Buffer) => chunks.push(c))
    child.on('error', (err) => resolve({ project, code: 1, output: String(err) }))
    child.on('close', (code) => resolve({ project, code: code ?? 1, output: Buffer.concat(chunks).toString() }))
  })
}

const results = await Promise.all([check('control-plane'), check('web')])
for (const r of results) {
  if (r.output.trim() !== '') process.stdout.write(`${r.output.trimEnd()}\n`)
}
// tsc exits 2 when it reports errors, which the job type classifies as a red check; keep that code.
process.exitCode = Math.max(...results.map((r) => r.code))
