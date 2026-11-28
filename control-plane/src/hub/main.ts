#!/usr/bin/env node
import { HUB_PORT, HUB_TOKEN_VAR } from '../engines/hub/contract.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import { createHubServer } from './server.ts'

// The `devrounds-hub` bin: what a job type with `hub: {serve: true}` runs on each machine. The executor starts it as
// a run, so its token arrives in HUB_TOKEN_VAR through secret_env. DEVROUNDS_URL (the job type's env_set) names the
// control plane; DEVROUNDS_HUB_PORT moves the port for a second hub in development only, since runtimes are given
// the fixed HUB_MCP_URL.

const token = process.env[HUB_TOKEN_VAR]
if (token === undefined || token === '') {
  const { text, hint, exitCode } = explain('DR454')
  process.stderr.write(`DR454: ${text} ${hint}\n`)
  process.exit(exitCode)
}
const port = Number(process.env.DEVROUNDS_HUB_PORT ?? HUB_PORT)
const server = createHubServer({ controlPlane: process.env.DEVROUNDS_URL ?? 'http://127.0.0.1:4992', token })

const stop = () => server.close(() => process.exit(0))
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

server.on('error', (err: NodeJS.ErrnoException) => {
  const error =
    err.code === 'EADDRINUSE'
      ? new DevRoundsError('DR504', { port, holder: 'another process' })
      : new DevRoundsError('DR501')
  const { text, hint, exitCode } = explain(error.code, error.data)
  process.stderr.write(`${error.code}: ${text} ${hint}\n`)
  process.exit(exitCode)
})
server.listen(port, '127.0.0.1', () => process.stdout.write(`devrounds-hub listening on 127.0.0.1:${port}\n`))
