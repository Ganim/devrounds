import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AGENT_RUNTIME_CONTRACT,
  AGENT_RUNTIME_ENGINE,
  type AgentCommand,
  type AgentDef,
  type AgentEvent,
  type AgentLaunch,
  type CliRuntimeProvider,
  type JsonSet,
  type TerminalCatalog,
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
// SubagentStop only refreshes the session's telemetry (its subagents, sessions/telemetry.ts).
const TERMINAL_HOOKS = {
  SessionStart: 'start',
  UserPromptSubmit: 'prompt',
  Notification: 'notification',
  Stop: 'stop',
  SubagentStop: 'subagent',
}

// How long the ask hook waits for an answer from the panel: a day, as a person may answer much later; at the timeout
// Claude Code goes on and draws its own dialog.
const ASK_WAIT_S = 86400

/**
 * Claude Code's own slash commands that do their work without a dialog, for a session's composer (P5-T16). Taken from
 * the cx-env panel's curated list (cx-env src/ui/builtin-commands.ts, checked against the 2026-10 CLI), minus the
 * ones that open an interactive screen (config, theme, login, permissions, resume, rewind...): in a hidden console
 * nobody would get past it. The commands of the checkout, the user and plugins are files on the machine.
 */
const TERMINAL_COMMANDS: [name: string, description: string][] = [
  ['add-dir', 'Add a new working directory'],
  ['clear', 'Start a new session with empty context'],
  ['compact', 'Free up context by summarizing the conversation so far'],
  ['context', 'Visualize current context usage as a colored grid'],
  ['effort', 'Set effort level for model usage'],
  ['fast', 'Turn fast mode on or off'],
  ['init', 'Initialize a new CLAUDE.md file'],
  ['loop', 'Run a prompt or slash command on a recurring interval'],
  ['model', 'Set the AI model for Claude Code'],
  ['reload-plugins', 'Activate pending plugin changes in the current session'],
  ['reload-skills', 'Pick up skills added or changed on disk during this session'],
  ['rename', 'Rename the current conversation'],
  ['review', 'Review a pull request'],
  ['skills', 'List available skills'],
  ['usage', 'Show session cost, plan usage, and activity stats'],
]

// The models `--model` and `/model` take, newest first (the cx-env panel's fallback list, src/ui/models.ts, and the
// priced models of providers/anthropic-api/price.ts).
const TERMINAL_MODELS: [id: string, name: string][] = [
  ['claude-fable-5-2', 'Claude Fable 5.2'],
  ['claude-fable-5-1', 'Claude Fable 5.1'],
  ['claude-opus-5-5', 'Claude Opus 5.5'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5'],
]

const TERMINAL_CATALOG: TerminalCatalog = {
  commands: TERMINAL_COMMANDS.map(([name, description]) => ({ name, description })),
  models: TERMINAL_MODELS.map(([id, name]) => ({ id, name })),
  modelCommand: 'model',
  // Interactive Claude Code's --dangerously-skip-permissions is this mode (code.claude.com/docs/en/permissions).
  skipPermissionsMode: 'bypassPermissions',
}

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

/**
 * The session mod (control-plane/mods/session): reports the slash command open in the terminal, which no settings hook
 * sees (P5-T126). Its path is this install's: a DevRounds machine runs the executor beside the control plane, from the
 * same checkout the `devrounds` CLI links to.
 */
export const SESSION_MOD_DIR = fileURLToPath(new URL('../../../mods/session', import.meta.url))

function terminalSettings(hook: string): string {
  const hooks: Record<string, unknown[]> = Object.fromEntries(
    Object.entries(TERMINAL_HOOKS).map(([event, name]) => [
      event,
      [{ hooks: [{ type: 'command', command: `${hook} ${name}` }] }],
    ]),
  )
  // The session panel's question card (sessions/questions.ts): ask waits for a member's answers and hands them to the
  // tool as its input (checked live with Claude Code 2.x, 04/12/2026: the dialog is never drawn), asked clears the card.
  hooks.PreToolUse = [
    { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: `${hook} ask`, timeout: ASK_WAIT_S }] },
  ]
  hooks.PostToolUse = [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: `${hook} asked` }] }]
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
        '--plugin-dir',
        SESSION_MOD_DIR,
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
    // The project's own login for the agent, so its runs never depend on the machine's `~/.claude` (CLAUDE_CONFIG_DIR),
    // whose login expires. Either an Anthropic-compatible gateway (url and token together, sent as a Bearer) or a
    // personal account's token from `claude setup-token`; the project's login beats the tenant's whole, and a mix of
    // kinds or half a gateway refuses the run (resolveRunSecrets). `anthropic-api-key` is not here: it is the
    // anthropic-api provider's. With none granted to this provider the run falls back to the machine's login.
    // To activate, per project and per secret:
    //   devrounds secret set <name> --scope project --project <p> --from-stdin
    //   devrounds secret grant <name> --provider claude-code --scope project --project <p>
    secrets: [
      { name: 'claude-gateway-url', as: 'ANTHROPIC_BASE_URL', optional: true },
      { name: 'claude-gateway-token', as: 'ANTHROPIC_AUTH_TOKEN', optional: true },
      { name: 'claude-oauth-token', as: 'CLAUDE_CODE_OAUTH_TOKEN', optional: true },
    ],
    tools: [],
  },
  program: 'claude',
  terminalCatalog: TERMINAL_CATALOG,
  checkAgent,
  command,
  parseLine,
}
