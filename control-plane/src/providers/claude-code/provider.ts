import { win32 } from 'node:path'
import {
  AGENT_RUNTIME_CONTRACT,
  AGENT_RUNTIME_ENGINE,
  type AgentCommand,
  type AgentDef,
  type AgentEvent,
  type AgentLaunch,
  type CliRuntimeProvider,
  type JsonSet,
  type Tokens,
} from '../../engines/agent-runtime/contract.ts'
import type { Issue } from '../../yaml-file.ts'

// Claude Code headless (`claude -p`) as an agent runtime: the flags of cx-env's launcher (P4 design §1.1), output as
// stream-json, one JSON object per line. A run with a hub gets it as its only MCP server (`--strict-mcp-config`): the
// config names the token's variable as `${VAR}`, which Claude Code expands from its environment, so the token itself
// never lands in argv, where the machine's process list would show it.

const PERMISSION_MODES = ['acceptEdits', 'auto', 'bypassPermissions', 'default', 'dontAsk', 'plan']

// The Claude Code hooks a terminal session reports through (`devrounds session hook <event>`, sessions/service.ts):
// SessionStart says the CLI is up, a prompt starts a turn, a notification is a permission question or an idle prompt,
// Stop ends the turn and may get the next queued instruction back as its `block` reason. Claude Code runs no hook in
// a workspace it does not trust, so SessionStart is also what tells a started session from one stuck before it.
const TERMINAL_HOOKS = { SessionStart: 'start', UserPromptSubmit: 'prompt', Notification: 'notification', Stop: 'stop' }

/**
 * Interactive Claude Code asks "Is this a project you created or one you trust?" in a directory it has no trust
 * record for, and nobody answers in a hidden console. `claude --help` documents no flag for it (only that `-p` skips
 * it); the record is `projects[<dir>].hasTrustDialogAccepted: true` in `.claude.json` under CLAUDE_CONFIG_DIR, else
 * the user's home (code.claude.com/docs/en/permissions, "Project allow rules and workspace trust"); the dialog's "Yes"
 * leaves it on the repository root. For the dialog, Claude Code counts a record on the directory or one above it up to
 * the repository root, keyed by the resolved path with forward slashes, so marking the run's own directory is enough
 * and trusts nothing above it. The home directory itself takes no record (its trust holds one session), so a session
 * there still asks.
 */
function trustCwd(cwd: string): JsonSet {
  const dir = win32.resolve(cwd).replaceAll('\\', '/')
  return {
    dir_env: ['CLAUDE_CONFIG_DIR', 'USERPROFILE'],
    file: '.claude.json',
    path: ['projects', dir, 'hasTrustDialogAccepted'],
    value: true,
  }
}

function terminalSettings(hook: string): string {
  const hooks = Object.fromEntries(
    Object.entries(TERMINAL_HOOKS).map(([event, name]) => [
      event,
      [{ hooks: [{ type: 'command', command: `${hook} ${name}` }] }],
    ]),
  )
  return JSON.stringify({ hooks })
}

function command(launch: AgentLaunch): AgentCommand {
  // Interactive in the run's pseudo console: the prompt is the first message, and the print-mode flags (output
  // format, budget, result schema) do not exist there; the session's report comes from the hooks instead.
  // --no-chrome: with the Chrome extension installed, an interactive start first asks whether to use the browser,
  // and nobody is at the hidden console to answer (live smoke of F-0019, 30/11/2026).
  const args = launch.terminal
    ? [
        ...(launch.prompt === '' ? [] : [launch.prompt]),
        '--settings',
        terminalSettings(launch.terminal.hook),
        '--no-chrome',
      ]
    : ['-p', launch.prompt, '--output-format', 'stream-json', '--verbose']
  args.push(launch.session.resume ? '--resume' : '--session-id', launch.session.id)
  if (launch.model !== undefined) args.push('--model', launch.model)
  if (launch.permissionMode !== undefined) args.push('--permission-mode', launch.permissionMode)
  if (launch.systemPromptAppend !== undefined) args.push('--append-system-prompt', launch.systemPromptAppend)
  if (!launch.terminal) {
    if (launch.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(launch.maxBudgetUsd))
    if (launch.resultSchema !== undefined) args.push('--json-schema', JSON.stringify(launch.resultSchema))
  }
  if (launch.hub !== undefined) {
    const server = {
      type: 'http',
      url: launch.hub.url,
      headers: { Authorization: `Bearer \${${launch.hub.tokenVar}}` },
    }
    args.push('--mcp-config', JSON.stringify({ mcpServers: { devrounds: server } }), '--strict-mcp-config')
  }
  return { args, env: {}, ...(launch.terminal ? { jsonSet: [trustCwd(launch.cwd)] } : {}) }
}

function checkAgent(agent: AgentDef): Issue | null {
  if (agent.permission_mode !== undefined && !PERMISSION_MODES.includes(agent.permission_mode)) {
    return { path: '/agent/permission_mode', reason: `must be one of ${PERMISSION_MODES.join(', ')}` }
  }
  return null
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function tokens(usage: unknown): Tokens | null {
  if (!isObject(usage)) return null
  return {
    tokensIn: Math.trunc(count(usage.input_tokens)),
    tokensOut: Math.trunc(count(usage.output_tokens)),
    cacheRead: Math.trunc(count(usage.cache_read_input_tokens)),
    cacheWrite: Math.trunc(count(usage.cache_creation_input_tokens)),
  }
}

function blocks(message: Json): Json[] {
  return Array.isArray(message.content) ? message.content.filter(isObject) : []
}

const chars = (content: Json[]) =>
  content.reduce((sum, block) => sum + (block.type === 'text' ? (text(block.text)?.length ?? 0) : 0), 0)

function assistant(message: Json): AgentEvent[] {
  const content = blocks(message)
  const events: AgentEvent[] = []
  if (content.some((block) => block.type === 'text')) {
    events.push({ kind: 'message', role: 'assistant', chars: chars(content) })
  }
  for (const block of content) {
    if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      events.push({ kind: 'tool_call', call: block.id, name: block.name })
    }
  }
  const usage = tokens(message.usage)
  if (usage) events.push({ kind: 'usage', message: text(message.id), ...usage })
  return events
}

function user(message: Json): AgentEvent[] {
  const content = blocks(message)
  const events: AgentEvent[] = []
  if (typeof message.content === 'string') events.push({ kind: 'message', role: 'user', chars: message.content.length })
  else if (content.some((block) => block.type === 'text')) {
    events.push({ kind: 'message', role: 'user', chars: chars(content) })
  }
  for (const block of content) {
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      events.push({ kind: 'tool_result', call: block.tool_use_id, status: block.is_error === true ? 'error' : 'ok' })
    }
  }
  return events
}

function result(line: Json): AgentEvent[] {
  const events: AgentEvent[] = []
  for (const denial of Array.isArray(line.permission_denials) ? line.permission_denials.filter(isObject) : []) {
    if (typeof denial.tool_name === 'string') {
      events.push({ kind: 'permission_request', tool: denial.tool_name, decision: 'denied' })
    }
  }
  const subtype = text(line.subtype) ?? ''
  // error_max_turns and error_max_budget_usd: the runtime's own limits.
  const outcome = subtype.startsWith('error_max')
    ? 'limit'
    : subtype === 'success' && line.is_error !== true
      ? 'success'
      : 'error'
  const cost = line.total_cost_usd
  events.push({
    kind: 'result',
    outcome,
    sessionId: text(line.session_id),
    costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
    usage: tokens(line.usage),
    text: text(line.result),
    structured: line.structured_output ?? null,
  })
  return events
}

function parseLine(line: string): AgentEvent[] {
  if (!line.startsWith('{')) return []
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return []
  }
  if (!isObject(value)) return []
  switch (value.type) {
    case 'assistant':
      return isObject(value.message) ? assistant(value.message) : []
    case 'user':
      return isObject(value.message) ? user(value.message) : []
    case 'result':
      return result(value)
    default:
      return []
  }
}

export const claudeCode: CliRuntimeProvider = {
  mode: 'cli',
  manifest: {
    id: 'claude-code',
    engine: AGENT_RUNTIME_ENGINE,
    version: '1.0.0',
    contract: AGENT_RUNTIME_CONTRACT,
    capabilities: ['resume', 'json-schema', 'max-budget', 'terminal'],
    secrets: [],
    tools: [],
  },
  program: 'claude',
  checkAgent,
  command,
  parseLine,
}
