// The `whisper` service job type's command (roadmap/fixtures/job-types/whisper.yaml, P5-T61): starts the local
// Whisper server (whisper_server.py, next to this file) with the venv's Python and lives as long as it does. A job
// type names a program on PATH, and the venv's interpreter is not one, so node finds it: DEVROUNDS_WHISPER_PYTHON, or
// ~/.devrounds/whisper/venv. The executor ends the run's whole process tree on stop, so Python goes with this process.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const venv = join(homedir(), '.devrounds', 'whisper', 'venv')
const python =
  process.env.DEVROUNDS_WHISPER_PYTHON ??
  (process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python'))
if (!existsSync(python)) {
  console.error(`whisper: no Python at ${python}; create the venv as README "Voice input" says`)
  process.exit(2)
}
const server = fileURLToPath(new URL('./whisper_server.py', import.meta.url))
const child = spawn(python, [server], { stdio: 'inherit', windowsHide: true })
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
