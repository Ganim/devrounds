#!/usr/bin/env node
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DrawerHost } from '../engines/browser/drawer-host.ts'
import { BrowserEngine } from '../engines/browser/engine.ts'
import { HUB_PORT, HUB_TOKEN_VAR } from '../engines/hub/contract.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import { restrictDirToOwner } from '../owner-only.ts'
import { drawerLauncherFor } from '../providers/playwright/drawer-driver.ts'
import { launcherFor } from '../providers/playwright/driver.ts'
import { browsersDir, installBrowser, verifiedBinary } from '../providers/playwright/install.ts'
import { playwrightBrowser } from '../providers/playwright/provider.ts'
import { connectDrawerChannel } from './drawer-channel.ts'
import { createHubServer, poolLink } from './server.ts'

// The `devrounds-hub` bin: what a job type with `hub: {serve: true}` runs on each machine. The executor starts it as
// a run, so its token arrives in HUB_TOKEN_VAR through secret_env. DEVROUNDS_URL (the job type's env_set) names the
// control plane; DEVROUNDS_HUB_PORT moves the port for a second hub in development only, since runtimes are given
// the fixed HUB_MCP_URL.
//
// `devrounds-hub browser install|verify` is the machine's setup of the browser tools, run by a human once per machine
// and release: it downloads the pinned browser into ~/.devrounds/browsers (DEVROUNDS_BROWSERS_DIR) and checks it.

function exitWith(err: unknown): never {
  const error = err instanceof DevRoundsError ? err : new DevRoundsError('DR501')
  const { text, hint, exitCode } = explain(error.code, error.data)
  process.stderr.write(`${error.code}: ${text} ${hint}\n`)
  process.exit(exitCode)
}

const [command, action] = process.argv.slice(2)
if (command === 'browser') {
  if (action !== 'install' && action !== 'verify') {
    process.stderr.write('usage: devrounds-hub browser install|verify\n')
    process.exit(2)
  }
  try {
    const root = browsersDir()
    if (action === 'install') {
      const { exe, removed } = await installBrowser(root, (line) => process.stdout.write(`${line}\n`))
      for (const dir of removed) process.stdout.write(`removed ${dir}\n`)
      process.stdout.write(`installed and verified ${exe}\n`)
    } else process.stdout.write(`verified ${await verifiedBinary(root)}\n`)
    process.exit(0)
  } catch (err) {
    exitWith(err)
  }
}

const token = process.env[HUB_TOKEN_VAR]
if (token === undefined || token === '') exitWith(new DevRoundsError('DR454'))
const port = Number(process.env.DEVROUNDS_HUB_PORT ?? HUB_PORT)

// Where a browser trace sits between its recording and its upload (engine.ts): owner-only, one per port so a second
// hub in development keeps its own, emptied at each start of a crash's leftovers.
const workDir = join(homedir(), '.devrounds', 'hub', `work-${port}`)
await rm(workDir, { recursive: true, force: true })
await mkdir(workDir, { recursive: true, mode: 0o700 })
await restrictDirToOwner(workDir)

const controlPlane = process.env.DEVROUNDS_URL ?? 'http://127.0.0.1:4992'
// The machine's browser pool (engine.ts): its browsers are this process's children, so they live in this run's Job
// and die with it; it reports to the control plane with this run's token, which learns which runs ended from it.
const browser = new BrowserEngine({
  launch: launcherFor(),
  workDir,
  provider: playwrightBrowser.manifest.id,
  pool: poolLink(controlPlane, token),
})
const server = createHubServer({ controlPlane, token, machineTools: browser })
// The people's browser drawers (P5-T22): apart from the pool, children of this process like it, reached through a
// socket this hub keeps open to the control plane.
const drawers = new DrawerHost({ launch: drawerLauncherFor(), provider: playwrightBrowser.manifest.id })
const drawerChannel = connectDrawerChannel(controlPlane, token, drawers)

const stop = () => {
  drawerChannel.close()
  void Promise.all([browser.close(), drawers.close()]).finally(() => server.close(() => process.exit(0)))
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

server.on('error', (err: NodeJS.ErrnoException) => {
  exitWith(err.code === 'EADDRINUSE' ? new DevRoundsError('DR504', { port, holder: 'another process' }) : err)
})
server.listen(port, '127.0.0.1', () => process.stdout.write(`devrounds-hub listening on 127.0.0.1:${port}\n`))
