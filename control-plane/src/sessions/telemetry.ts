import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { type Static, Type } from '@sinclair/typebox'

// What a terminal session's agent shows besides its state (P5-T47, the V2 session card and modal of the cx-env panel):
// the model it runs on, how full its context window is, the subagents it started (running in the foreground, or "em
// segundo plano"), and the slash commands its checkout, its user and its plugins add to the runtime's own.
//
// The cx-env panel got these from a mod inside the runtime. A DevRounds session has only its hooks, so the hook
// command (`devrounds session hook`, run on the session's machine, cli/commands.ts) reads them there: the runtime's
// transcript, whose path every hook input names, and the command files under the checkout, the runtime's config
// directory and its installed plugins. Only metadata leaves the machine: a model id, token counts, a subagent's
// short description and status, a command's name and description. Never a message, a prompt or a tool's input.
//
// Read at each hook, so the numbers move turn by turn (the start, each prompt, each stop, each subagent's stop), not
// token by token. The commands are read only at the start: plugins change with a restart of the runtime anyway.

const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const Short = (max: number) => Type.String({ maxLength: max })

export const MAX_SUBAGENTS = 50
export const MAX_COMMANDS = 400

export const SubagentSchema = Type.Object(
  {
    id: Short(200),
    description: Short(200),
    type: Type.Union([Short(100), Type.Null()]),
    background: Type.Boolean(),
    status: Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed')]),
    startedAt: Type.Union([Short(40), Type.Null()]),
    endedAt: Type.Union([Short(40), Type.Null()]),
  },
  { additionalProperties: false },
)
export type Subagent = Static<typeof SubagentSchema>

export const CommandSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    description: Short(200),
    source: Type.Union([Type.Literal('project'), Type.Literal('user'), Type.Literal('plugin')]),
  },
  { additionalProperties: false },
)
export type SessionCommand = Static<typeof CommandSchema>

export const MAX_OPEN_COMMAND_SERVERS = 40

/**
 * The slash command running in the terminal now (P5-T126, cx-env 44fc265 `openCommand`), reported by the session mod
 * (providers/claude-code/mod): a dialog one (/mcp) stays here until it closes, and the prompt takes no instruction
 * meanwhile. `since` is epoch ms on the machine; `servers` the MCP servers as /mcp lists them, only while /mcp is open.
 */
export const OpenCommandSchema = Type.Object(
  {
    command: Type.String({ minLength: 1, maxLength: 40 }),
    since: Count,
    servers: Type.Union([
      Type.Array(
        Type.Object(
          { name: Type.String({ minLength: 1, maxLength: 120 }), scope: Short(20), state: Short(20) },
          { additionalProperties: false },
        ),
        { maxItems: MAX_OPEN_COMMAND_SERVERS },
      ),
      Type.Null(),
    ]),
  },
  { additionalProperties: false },
)
export type OpenCommand = Static<typeof OpenCommandSchema>

/** One hook's reading. A field left out keeps what the session last stored (the commands, read only at the start). */
export const TelemetrySchema = Type.Object(
  {
    model: Type.Optional(Type.Union([Short(100), Type.Null()])),
    context: Type.Optional(
      Type.Union([Type.Object({ tokens: Count, window: Count }, { additionalProperties: false }), Type.Null()]),
    ),
    subagents: Type.Optional(Type.Array(SubagentSchema, { maxItems: MAX_SUBAGENTS })),
    commands: Type.Optional(Type.Array(CommandSchema, { maxItems: MAX_COMMANDS })),
    openCommand: Type.Optional(Type.Union([OpenCommandSchema, Type.Null()])),
  },
  { additionalProperties: false },
)
export type Telemetry = Static<typeof TelemetrySchema>

// The runtime's context windows. A model id the runtime suffixes with [1m] runs on the 1M window; any reading over
// 200k proves the larger window too (the runtime would have compacted at 200k otherwise).
const WINDOW = 200_000
const LARGE_WINDOW = 1_000_000

// A transcript grows past tens of MB in a long session. Its tail holds the last usage, and a subagent older than
// this tail is long finished, so the hook reads only the end of the file.
export const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024

// The runtime's tools that start a subagent (the older name first).
const AGENT_TOOLS = new Set(['Task', 'Agent'])

type Block = {
  type?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  is_error?: unknown
}
type Line = {
  type?: unknown
  isSidechain?: unknown
  timestamp?: unknown
  message?: { model?: unknown; usage?: Record<string, unknown>; content?: unknown }
  toolUseResult?: { isAsync?: unknown; agentId?: unknown; status?: unknown }
}

const str = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

/**
 * The model, context and subagents of the transcript text `text` (JSON lines; a first line cut by the tail read is
 * skipped). The context is the last main-thread reply's prompt size: what the runtime sent, cached or not.
 */
export function transcriptTelemetry(text: string): Required<Pick<Telemetry, 'model' | 'context' | 'subagents'>> {
  let model: string | null = null
  let context: Telemetry['context'] = null
  const agents = new Map<string, Subagent>()
  // A background subagent is named by the id its launch result carries, and finished by a notification with it.
  const byAgentId = new Map<string, string>()
  const ended = new Map<string, { status: Subagent['status']; at: string | null }>()
  for (const raw of text.split('\n')) {
    if (raw.length === 0) continue
    if (raw.includes('<task-notification>')) {
      const id = /<task-id>([^<]{1,200})<\/task-id>/.exec(raw)?.[1]
      const status = /<status>([^<]{1,40})<\/status>/.exec(raw)?.[1]
      if (id && status && !ended.has(id)) {
        ended.set(id, { status: status === 'completed' ? 'completed' : 'failed', at: timestampOf(raw) })
      }
    }
    if (!raw.includes('"assistant"') && !raw.includes('"tool_result"')) continue
    let line: Line
    try {
      line = JSON.parse(raw) as Line
    } catch {
      continue
    }
    // A subagent's own lines (sidechain) count neither for the main context nor as the session's subagents.
    if (line.isSidechain === true) continue
    const at = str(line.timestamp, 40)
    const content = Array.isArray(line.message?.content) ? (line.message.content as Block[]) : []
    if (line.type === 'assistant') {
      const usage = line.message?.usage
      const id = str(line.message?.model, 100)
      if (usage && id !== null && !id.startsWith('<')) {
        model = id
        const tokens =
          num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens)
        const window = tokens > WINDOW || /\[1m\]/i.test(id) ? LARGE_WINDOW : WINDOW
        context = { tokens, window }
      }
      for (const block of content) {
        if (block.type !== 'tool_use' || !AGENT_TOOLS.has(String(block.name))) continue
        const id = str(block.id, 200)
        if (id === null) continue
        const input = (block.input ?? {}) as Record<string, unknown>
        agents.set(id, {
          id,
          description: str(input.description, 200) ?? '',
          type: str(input.subagent_type, 100),
          background: input.run_in_background === true,
          status: 'running',
          startedAt: at,
          endedAt: null,
        })
      }
    }
    if (line.type === 'user') {
      for (const block of content) {
        if (block.type !== 'tool_result') continue
        const agent = agents.get(String(block.tool_use_id))
        if (!agent) continue
        const result = line.toolUseResult
        if (result?.isAsync === true || result?.status === 'async_launched') {
          agent.background = true
          const agentId = str(result.agentId, 200)
          if (agentId !== null) byAgentId.set(agentId, agent.id)
          continue
        }
        agent.status = block.is_error === true ? 'failed' : 'completed'
        agent.endedAt = at
      }
    }
  }
  for (const [agentId, toolId] of byAgentId) {
    const end = ended.get(agentId)
    const agent = agents.get(toolId)
    if (end && agent) {
      agent.status = end.status
      agent.endedAt = end.at
    }
  }
  // The newest last, as the panel lists them; only the latest fit.
  const subagents = [...agents.values()].slice(-MAX_SUBAGENTS)
  return { model, context, subagents }
}

const timestampOf = (raw: string): string | null => /"timestamp":"([^"]{1,40})"/.exec(raw)?.[1] ?? null

/** The last TRANSCRIPT_TAIL_BYTES of the transcript at `path`, or null when it cannot be read. */
export async function readTranscriptTail(path: string): Promise<string | null> {
  try {
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      const length = Math.min(size, TRANSCRIPT_TAIL_BYTES)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, size - length)
      // A cut first line is not JSON; transcriptTelemetry skips it.
      return buffer.toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** The `description:` of a markdown file's front matter, or ''. */
function descriptionOf(text: string): string {
  if (!text.startsWith('---')) return ''
  const end = text.indexOf('\n---', 3)
  const head = end === -1 ? '' : text.slice(3, end)
  // A folded or literal block (`description: >`) continues on the indented lines below.
  const match = /^description:[ \t]*([>|][-+]?[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)|.*)$/m.exec(head)
  const value = match?.[2] !== undefined ? match[2].replace(/\s+/g, ' ') : (match?.[1] ?? '')
  return value
    .trim()
    .replace(/^["']|["']$/g, '')
    .slice(0, 200)
}

const nameOf = (text: string): string | null => {
  if (!text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  const match = /^name:\s*(.*)$/m.exec(end === -1 ? '' : text.slice(3, end))
  return match?.[1]?.trim().replace(/^["']|["']$/g, '') || null
}

async function readSmall(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > 256 * 1024) return null
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function listDir(path: string): Promise<import('node:fs').Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return []
  }
}

// commands/<a>/<b>.md is /a:b, as the runtime names a command in a subdirectory.
async function commandFiles(root: string, prefix: string, source: SessionCommand['source'], out: SessionCommand[]) {
  const walk = async (dir: string, depth: number) => {
    for (const entry of await listDir(dir)) {
      if (out.length >= MAX_COMMANDS) return
      const path = join(dir, entry.name)
      if (entry.isDirectory() && depth < 3) await walk(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const text = await readSmall(path)
        if (text === null) continue
        const name = relative(root, path).slice(0, -3).split(sep).join(':')
        out.push({ name: `${prefix}${name}`.slice(0, 120), description: descriptionOf(text), source })
      }
    }
  }
  await walk(root, 0)
}

// skills/<dir>/SKILL.md is /<name>, the front matter's name or the directory's.
async function skillFiles(root: string, prefix: string, source: SessionCommand['source'], out: SessionCommand[]) {
  for (const entry of await listDir(root)) {
    if (out.length >= MAX_COMMANDS) return
    if (!entry.isDirectory()) continue
    const text = await readSmall(join(root, entry.name, 'SKILL.md'))
    if (text === null) continue
    const name = nameOf(text) ?? entry.name
    out.push({ name: `${prefix}${name}`.slice(0, 120), description: descriptionOf(text), source })
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  const text = await readSmall(path)
  if (text === null) return null
  try {
    const value = JSON.parse(text) as unknown
    return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * The slash commands that checkout `cwd`, the runtime's config directory (CLAUDE_CONFIG_DIR, else ~/.claude) and its
 * enabled plugins add: `.claude/commands` and `.claude/skills` of each, a plugin's prefixed `<plugin>:`. Enabled is
 * the user settings' `enabledPlugins`, overridden by the checkout's settings; a plugin no settings name counts as
 * enabled, and a project-scoped install counts only in its own project. Duplicates keep the first (project, user,
 * plugin), as the runtime resolves them.
 */
export async function scanCommands(cwd: string, configDir: string | undefined): Promise<SessionCommand[]> {
  const config = configDir && configDir.length > 0 ? configDir : join(homedir(), '.claude')
  const out: SessionCommand[] = []
  await commandFiles(join(cwd, '.claude', 'commands'), '', 'project', out)
  await skillFiles(join(cwd, '.claude', 'skills'), '', 'project', out)
  await commandFiles(join(config, 'commands'), '', 'user', out)
  await skillFiles(join(config, 'skills'), '', 'user', out)
  const enabled: Record<string, unknown> = {}
  for (const file of [
    join(config, 'settings.json'),
    join(cwd, '.claude', 'settings.json'),
    join(cwd, '.claude', 'settings.local.json'),
  ]) {
    const plugins = (await readJson(file))?.enabledPlugins
    if (plugins && typeof plugins === 'object') Object.assign(enabled, plugins)
  }
  const installed = (await readJson(join(config, 'plugins', 'installed_plugins.json')))?.plugins
  if (installed && typeof installed === 'object') {
    const here = resolve(cwd).toLowerCase()
    for (const [key, installs] of Object.entries(installed as Record<string, unknown>)) {
      if (enabled[key] === false || !Array.isArray(installs)) continue
      const install = (installs as Array<Record<string, unknown>>).find(
        (item) =>
          typeof item.installPath === 'string' &&
          (item.scope !== 'project' ||
            (typeof item.projectPath === 'string' && resolve(item.projectPath).toLowerCase() === here)),
      )
      if (!install) continue
      const plugin = key.split('@')[0] ?? basename(String(install.installPath))
      await commandFiles(join(String(install.installPath), 'commands'), `${plugin}:`, 'plugin', out)
      await skillFiles(join(String(install.installPath), 'skills'), `${plugin}:`, 'plugin', out)
    }
  }
  const seen = new Set<string>()
  return out.filter((command) => !seen.has(command.name) && seen.add(command.name)).slice(0, MAX_COMMANDS)
}

/** The context share the view shows, a whole percent; null without a reading. */
export const contextPercent = (context: Telemetry['context'] | undefined): number | null =>
  context ? Math.min(100, Math.round((context.tokens / Math.max(1, context.window)) * 100)) : null
