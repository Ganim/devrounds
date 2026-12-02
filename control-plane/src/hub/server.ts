import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { basename } from 'node:path'
import { Value } from '@sinclair/typebox/value'
import pkg from '../../package.json' with { type: 'json' }
import { RUN_TOKEN_HEADER } from '../api/hub-routes.ts'
import { bearer } from '../auth/tokens.ts'
import type { BrowserLogin, PoolAnswer } from '../engines/browser/contract.ts'
import { type BrowserEngine, type BrowserLink, failureError, type PoolLink } from '../engines/browser/engine.ts'
import type { ListedTool } from '../engines/hub/calls.ts'
import { ARTIFACT_TOOL, type ArtifactPutArgs, ArtifactPutInput } from '../engines/storage/tool.ts'
import { ERROR_CODES, type ErrorCode } from '../errors/codes.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import { ARTIFACT_DIR, deniedDirs, readArtifactFile } from './artifact-path.ts'

// The machine's hub process (P4 design §2.B 9-11): an MCP server on 127.0.0.1 speaking streamable HTTP with JSON
// answers only (no SSE: no tool streams yet). A run's agent runtime reaches it with `Authorization: Bearer <run hub
// token>`; the hub forwards each tools/list and tools/call to the control plane with its own run's token as its
// identity and the caller's in RUN_TOKEN_HEADER, so the control plane checks both, applies the job type's policy,
// runs control-plane providers with vault values and audits the call (engines/hub/calls.ts). The hub holds no
// integration credential and logs nothing about a call: its only secret is its own run token, which dies with that
// run. The one state it keeps is the browser engine's (engines/browser/engine.ts): a context per calling run, with the
// granted logins applied to it, in memory only.

/**
 * Tools that act on the machine (engines/hub/contract.ts `where: machine`): the browser engine. The control plane
 * lists them (calls.ts listToolsFor) and decides each call: the hub asks POST /api/hub/machine/authorize before it
 * runs one and reports the outcome to /machine/audit after (engines/hub/machine.ts), since it has no policy of its own.
 */
export type MachineTools = Pick<BrowserEngine, 'has' | 'call'>

export type HubServerOptions = {
  // The control plane's base URL, e.g. http://127.0.0.1:4992.
  controlPlane: string
  // This hub run's own token (role `server`).
  token: string
  machineTools?: MachineTools
  // How long one forwarded request may take; a provider call is capped at 30 s per request on the other side.
  timeoutMs?: number
  // artifact_put reads only under the run's working directory and these (ARTIFACT_DIR by default), never under the
  // denied ones (artifact-path.ts deniedDirs by default); tests pass their own.
  artifactDirs?: string[]
  deniedDirs?: string[]
}

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MAX_BODY = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 330_000
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

type RpcId = string | number | null
type RpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
type CallFailure = { code: string; text: string; hint: string; data: Record<string, unknown> }
type Answer = { ok: true; value: unknown } | { ok: false; failure: CallFailure }

// DNS rebinding: a page in a local browser can resolve a name to 127.0.0.1, but its requests still carry its own
// Host and Origin.
function loopbackHost(value: string | undefined): boolean {
  if (value === undefined) return false
  const host = value.startsWith('[') ? value.slice(0, value.indexOf(']') + 1) : value.split(':')[0]
  return LOOPBACK.has(host)
}

function loopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true
  try {
    return LOOPBACK.has(new URL(origin).hostname === '::1' ? '[::1]' : new URL(origin).hostname)
  } catch {
    return false
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res: ServerResponse, error: DevRoundsError): void {
  const { text, hint, httpStatus } = explain(error.code, error.data)
  sendJson(res, httpStatus, { code: error.code, text, hint, data: error.data })
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new DevRoundsError('DR101', { path: '/', reason: `is larger than ${MAX_BODY} bytes` })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const knownCode = (code: unknown): code is ErrorCode =>
  typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)

/** Builds the hub's HTTP server; the caller listens (hub/main.ts on HUB_PORT, tests on port 0). */
export function createHubServer(opts: HubServerOptions): Server {
  const base = opts.controlPlane.replace(/\/+$/, '')
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const artifactDirs = opts.artifactDirs ?? [ARTIFACT_DIR]
  const denied = opts.deniedDirs ?? deniedDirs()

  // One request to the control plane's hub routes. A DevRounds error answer comes back as CallFailure; a transport
  // failure is DR558.
  function forward(runToken: string, path: string, body?: unknown): Promise<Answer> {
    return send(runToken, `/api/hub${path}`, body === undefined ? undefined : { json: body })
  }

  // `json` goes as JSON; `bytes` as an octet stream (an artifact's file).
  async function send(runToken: string, path: string, body?: { json: unknown } | { bytes: Buffer }): Promise<Answer> {
    let res: Response
    try {
      res = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${opts.token}`,
          [RUN_TOKEN_HEADER]: runToken,
          ...(body === undefined
            ? {}
            : { 'content-type': 'json' in body ? 'application/json' : 'application/octet-stream' }),
        },
        ...(body === undefined
          ? {}
          : { body: 'json' in body ? JSON.stringify(body.json) : new Uint8Array(body.bytes) }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } }
      const reason = e.name === 'TimeoutError' ? `no answer in ${timeoutMs} ms` : (e.cause?.code ?? e.name)
      return { ok: false, failure: failureOf(new DevRoundsError('DR558', { url: base, reason })) }
    }
    const text = await res.text()
    let parsed: { code?: unknown; data?: unknown } & Record<string, unknown> = {}
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        ok: false,
        failure: failureOf(new DevRoundsError('DR558', { url: base, reason: `HTTP ${res.status} without JSON` })),
      }
    }
    if (res.ok) return { ok: true, value: parsed }
    if (!knownCode(parsed.code)) {
      return {
        ok: false,
        failure: failureOf(
          new DevRoundsError('DR558', { url: base, reason: `HTTP ${res.status} without an error code` }),
        ),
      }
    }
    const data = typeof parsed.data === 'object' && parsed.data !== null ? (parsed.data as Record<string, unknown>) : {}
    // The control plane's words, rebuilt from the code: the hub and the control plane ship together.
    return { ok: false, failure: failureOf(new DevRoundsError(parsed.code, data)) }
  }

  // artifact_put (engines/storage/tool.ts), the one machine tool this process serves: it reads the file the run names,
  // only inside the run's working directory (artifact-path.ts), and sends the bytes with both tokens. The control
  // plane checks the tokens and the job type's policy, applies the visibility rules, stores the bytes and audits the
  // call; no storage credential is ever here.
  async function putArtifact(runToken: string, input: Record<string, unknown>): Promise<unknown> {
    const wrong = Value.Errors(ArtifactPutInput, input).First()
    if (wrong)
      return toolError(failureOf(new DevRoundsError('DR101', { path: `/args${wrong.path}`, reason: wrong.message })))
    const args = input as ArtifactPutArgs
    // Asked first: a caller the control plane refuses (DR454) learns nothing about the machine's files.
    const workspace = await send(runToken, '/api/artifacts/workspace')
    if (!workspace.ok) return toolError(workspace.failure)
    const { cwd } = workspace.value as { cwd: string }
    const read = await readArtifactFile(args.path, [cwd, ...artifactDirs], denied)
    if (!read.ok) return toolError(failureOf(new DevRoundsError('DR101', { path: '/args/path', reason: read.reason })))
    const { bytes } = read
    const query = new URLSearchParams({ kind: args.kind, name: args.name ?? basename(args.path) })
    if (args.visibility) query.set('visibility', args.visibility)
    const answer = await send(runToken, `/api/artifacts?${query}`, { bytes })
    if (!answer.ok) return toolError(answer.failure)
    return toolResult(answer.value)
  }

  // The browser engine's way back to the control plane, with this call's tokens: a login, a saved login, an upload.
  function browserLink(runToken: string): BrowserLink {
    const answerOf = (answer: Answer): unknown => {
      if (!answer.ok) throw failureError(answer.failure)
      return answer.value
    }
    return {
      login: async (name, url) => answerOf(await forward(runToken, '/browser/login', { name, url })) as BrowserLogin,
      saveLogin: async (input) =>
        answerOf(await forward(runToken, '/browser/logins', input)) as Record<string, unknown>,
      // No visibility: a screenshot gets the default (private) and a trace is always private (DR106).
      putArtifact: async (kind, name, bytes) =>
        answerOf(await send(runToken, `/api/artifacts?${new URLSearchParams({ kind, name })}`, { bytes })),
    }
  }

  // A machine tool: authorized first, run here, audited after with its outcome (the engine already redacted it). A
  // failed audit does not hide the call's own answer.
  async function callMachineTool(tools: MachineTools, runToken: string, name: string, input: Record<string, unknown>) {
    const allowed = await forward(runToken, '/machine/authorize', { tool: name, args: input })
    if (!allowed.ok) return toolError(allowed.failure)
    const { run, tenant } = allowed.value as { run: string; tenant: string }
    const started = performance.now()
    let outcome: Answer
    try {
      outcome = { ok: true, value: await tools.call(name, input, { run, tenant, link: browserLink(runToken) }) }
    } catch (err) {
      outcome = { ok: false, failure: failureOf(err instanceof DevRoundsError ? err : new DevRoundsError('DR501')) }
    }
    await forward(runToken, '/machine/audit', {
      tool: name,
      args: input,
      durationMs: Math.round(performance.now() - started),
      error: outcome.ok ? null : { code: outcome.failure.code, data: outcome.failure.data },
    })
    return outcome.ok ? toolResult(outcome.value) : toolError(outcome.failure)
  }

  async function listTools(runToken: string): Promise<Answer> {
    const answer = await forward(runToken, '/tools')
    if (!answer.ok) return answer
    const tools = (answer.value as { tools: ListedTool[] }).tools.map((t) => ({
      name: t.name,
      description: `${t.description} Risk: ${t.risk}.`,
      inputSchema: t.inputSchema,
    }))
    return { ok: true, value: { tools } }
  }

  async function callTool(runToken: string, params: unknown): Promise<unknown> {
    const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: unknown }
    if (typeof name !== 'string') return null
    const input = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}
    if (name === ARTIFACT_TOOL.name) return putArtifact(runToken, input)
    if (opts.machineTools?.has(name)) return callMachineTool(opts.machineTools, runToken, name, input)
    const answer = await forward(runToken, '/calls', { tool: name, args: input })
    if (!answer.ok) return toolError(answer.failure)
    return toolResult((answer.value as { result: unknown }).result)
  }

  async function handleRpc(runToken: string, message: RpcMessage): Promise<{ status: number; body?: unknown }> {
    const id = (typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null) as RpcId
    const isRequest = 'id' in message && message.id !== undefined
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { status: 400, body: rpcError(id, -32600, 'Invalid Request') }
    }
    // A notification (initialized, cancelled) or a response to nothing we asked: accepted, nothing to answer.
    if (!isRequest) return { status: 202 }
    switch (message.method) {
      case 'initialize': {
        const asked = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        const protocolVersion =
          typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0]
        return {
          status: 200,
          body: rpcResult(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'devrounds-hub', version: pkg.version },
          }),
        }
      }
      case 'ping':
        return { status: 200, body: rpcResult(id, {}) }
      case 'tools/list': {
        const answer = await listTools(runToken)
        if (!answer.ok) return { status: 200, body: rpcError(id, -32603, answer.failure.text, answer.failure) }
        return { status: 200, body: rpcResult(id, answer.value) }
      }
      case 'tools/call': {
        const result = await callTool(runToken, message.params)
        if (result === null) return { status: 200, body: rpcError(id, -32602, 'Invalid params: name is required') }
        return { status: 200, body: rpcResult(id, result) }
      }
      default:
        return { status: 200, body: rpcError(id, -32601, `Method not found: ${message.method}`) }
    }
  }

  return createServer((req, res) => {
    void (async () => {
      if (!loopbackHost(req.headers.host) || !loopbackOrigin(req.headers.origin)) {
        sendError(res, new DevRoundsError('DR101', { path: '/headers', reason: 'must name a loopback host' }))
        return
      }
      const path = (req.url ?? '/').split('?')[0]
      if (path === '/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, version: pkg.version })
        return
      }
      if (path !== '/mcp') {
        sendError(res, new DevRoundsError('DR202', { route: `${req.method} ${path}` }))
        return
      }
      // No server-to-client stream: GET (the SSE channel) and DELETE (session end; there are no sessions) are 405.
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' })
        res.end()
        return
      }
      const runToken = bearer(req.headers.authorization)
      if (runToken === undefined) {
        sendError(res, new DevRoundsError('DR454'))
        return
      }
      let message: unknown
      try {
        message = JSON.parse(await readBody(req))
      } catch (err) {
        if (err instanceof DevRoundsError) sendError(res, err)
        else sendJson(res, 400, rpcError(null, -32700, 'Parse error'))
        return
      }
      if (typeof message !== 'object' || message === null || Array.isArray(message)) {
        sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'))
        return
      }
      const { status, body } = await handleRpc(runToken, message as RpcMessage)
      if (body === undefined) {
        res.writeHead(status)
        res.end()
      } else sendJson(res, status, body)
    })().catch(() => {
      // Nothing about the call is logged (§2.B 13); the caller sees a bare 500.
      if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, 'Internal error'))
      else res.end()
    })
  })
}

// How long one pool report may take: it is resent every REPORT_MS, so a slow one is better dropped than waited for.
const POOL_TIMEOUT_MS = 10_000

/**
 * The browser engine's pool link (engine.ts PoolLink): POST /api/hub/browser/pool with this hub run's token alone, as
 * no calling run is involved. A refusal or a transport failure throws; the engine keeps its previous answer.
 */
export function poolLink(controlPlane: string, token: string): PoolLink {
  const url = `${controlPlane.replace(/\/+$/, '')}/api/hub/browser/pool`
  return {
    async report(report) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(report),
        redirect: 'error',
        signal: AbortSignal.timeout(POOL_TIMEOUT_MS),
      })
      const body = (await res.json().catch(() => null)) as PoolAnswer | { code?: unknown; data?: unknown } | null
      if (!res.ok || body === null || !('ended' in body)) {
        const failure = body as { code?: unknown; data?: unknown } | null
        throw failureError({
          code: typeof failure?.code === 'string' ? failure.code : 'DR558',
          data:
            typeof failure?.data === 'object' && failure.data !== null
              ? (failure.data as Record<string, unknown>)
              : { url: controlPlane, reason: `HTTP ${res.status}` },
        })
      }
      return body
    },
  }
}

function failureOf(error: DevRoundsError): CallFailure {
  const { text, hint } = explain(error.code, error.data)
  return { code: error.code, text, hint, data: error.data }
}

function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

// A tool's answer as MCP content: the JSON as text for every client, and as structuredContent when it is an object.
function toolResult(value: unknown) {
  const structured = typeof value === 'object' && value !== null && !Array.isArray(value)
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(structured ? { structuredContent: value } : {}),
    isError: false,
  }
}

// A refused or failed call is a tool result the agent reads (MCP isError), not a protocol error: the code says why,
// the hint what to do.
function toolError(failure: CallFailure) {
  return {
    content: [{ type: 'text', text: `${failure.code}: ${failure.text} ${failure.hint}` }],
    structuredContent: { code: failure.code, text: failure.text, hint: failure.hint, data: failure.data },
    isError: true,
  }
}
