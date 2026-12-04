import type { EngineInterface, Register } from 'claude-code'

// The DevRounds session mod (P5-T126, the open-dialog part of cx-env's cockpit mod @44fc265): loaded into every
// Claude Code terminal session with `--plugin-dir` (providers/claude-code/provider.ts). Claude Code's settings hooks
// say nothing about a slash command, and a dialog one (/mcp, /config) holds the input box until it closes, so a panel
// prompt typed meanwhile would land inside the dialog. This mod sees each command through `command.run`, whose `next`
// stays pending while the dialog is open, and reports it with `devrounds session hook command` (the session's own hub
// token from the environment, as the settings hooks use), so the control plane holds the queue and the session modal
// shows the cx-env card. A command that ends within SHOW_AFTER_MS is a plain one finishing and is never reported.

const SHOW_AFTER_MS = 1_500
// While /mcp is open its servers connect one by one: their states are re-read this often, sent only when they change.
const REFRESH_MS = 5_000
const REPORT_TIMEOUT_MS = 15_000

type Server = { name: string; scope: string; state: string }
type Open = { command: string; since: number; shown: boolean }

let open: Open | null = null
// Reports go out one at a time, in order, so a dialog's "closed" never overtakes its last "open".
let chain: Promise<unknown> = Promise.resolve()

function report($: EngineInterface, payload: { command: string; since: number; servers: Server[] | null } | null) {
  chain = chain
    .then(() =>
      // `devrounds` is an npm shim (a .cmd on Windows), which only a shell starts.
      $.process.run(['cmd', '/d', '/c', 'devrounds', 'session', 'hook', 'command'], {
        stdin: JSON.stringify({ openCommand: payload }),
        timeoutMs: REPORT_TIMEOUT_MS,
      }),
    )
    .catch(() => undefined)
}

async function serversOf($: EngineInterface): Promise<Server[] | null> {
  try {
    const list = (await $.state.get({ plugin: 'engine', key: 'servers' }))?.value
    return list === undefined ? null : list.map((s) => ({ name: s.name, scope: s.scope, state: s.state }))
  } catch {
    return null
  }
}

// Reports command `mine` once it has stayed open SHOW_AFTER_MS, then again whenever /mcp's servers change.
async function watch($: EngineInterface, mine: Open): Promise<void> {
  await $.clock.sleep(SHOW_AFTER_MS)
  let last = ''
  while (open === mine) {
    const servers = mine.command === 'mcp' ? await serversOf($) : null
    const key = JSON.stringify(servers)
    if (open !== mine) return
    if (!mine.shown || key !== last) {
      mine.shown = true
      last = key
      report($, { command: mine.command, since: mine.since, servers })
    }
    await $.clock.sleep(REFRESH_MS)
  }
}

export const register: Register = (on) => {
  on('command.run', async ($, e, next) => {
    const mine: Open = { command: e.command, since: await $.clock.now(), shown: false }
    open = mine
    void watch($, mine)
    try {
      return await next(e)
    } finally {
      if (open === mine) open = null
      if (mine.shown) report($, null)
    }
  })
}
