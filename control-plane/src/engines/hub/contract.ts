import type { Static, TObject } from '@sinclair/typebox'
import type { MaxRisk, ToolRisk } from '../../db/schema.ts'
import type { ProviderManifest } from '../manifest.ts'

// The integration hub's provider contract (P4 design §2.B). A tool is a named operation an agent run calls over MCP
// through its machine's hub process (hub/server.ts). Every tool belongs to a family, which is its provider's id and
// the prefix of its name (`<family>_<verb>`), and declares a risk. A job type's `hub` block names the families its
// runs may use, the highest risk, and the publish-external tools a human allowed (policy/hub.ts).
//
// Where a tool executes is the provider's `where`:
// - `control-plane`: an HTTP-API provider. The hub forwards the call to `POST /api/hub/calls` and it runs here, with
//   the vault value read through `io.secret`, so the stored credential never reaches a machine (§2.B 10). Every one
//   of these ships today.
// - `machine`: a provider that acts on the machine (browser, terminal, environment). It runs inside the hub process;
//   none ships yet, MACHINE_FAMILIES reserves their names so job types can list them, and hub/server.ts has the slot
//   (P4-T05 adds the browser). Such a call still needs the control plane's policy and audit before it runs, as
//   `artifact_put` (engines/storage/tool.ts) has: the hub only reads the file, POST /api/artifacts decides and audits.
//
// Adding a provider: a module under providers/<id>/ exporting a HubProvider, listed in engines/registry.ts. Its
// manifest's `tools` must name exactly its tools with the same risks (the registry checks), and its `secrets` the
// vault names `io.secret` may ask for; a human grants each to the provider (`devrounds secret grant <name> --provider
// <id>`). Nothing outside providers/ names a vendor.

export const HUB_CONTRACT = 1
// The engines whose providers serve hub tools; a provider's manifest names one of them.
export const HUB_ENGINES = ['issue-tracking', 'vcs', 'monitoring', 'messaging', 'mail-calendar'] as const
// Families of machine-local tools, which the hub process serves itself. `artifact` ships (engines/storage/tool.ts: the
// hub reads the file, the control plane decides and stores); the others are reserved so job types can already list them.
export const MACHINE_FAMILIES = ['browser', 'terminal', 'environment', 'artifact'] as const
// Families the control plane serves itself, with no provider: `code` runs a snippet as a child run of the caller
// (engines/code/tool.ts). Their names are reserved like the machine families'.
export const ENGINE_FAMILIES = ['code'] as const
// The variable a run gets its hub token in (secret_env), and the hub's fixed local address (AGENTS.md: fixed ports).
export const HUB_TOKEN_VAR = 'DEVROUNDS_HUB_TOKEN'
export const HUB_PORT = 4993
export const HUB_MCP_URL = `http://127.0.0.1:${HUB_PORT}/mcp`

export const RISKS: readonly ToolRisk[] = ['read', 'write-internal', 'publish-external']
export const MAX_RISKS: readonly MaxRisk[] = ['read', 'write-internal']

/** What the provider sent for one call, kept in hub_calls.requests: never a header, body or query. */
export type ProviderRequest = { method: string; url: string; status: number | null; ms: number }

export type HttpRequest = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url: string
  headers?: Record<string, string>
  // Sent as JSON.
  body?: unknown
  // Sent as an HTML form instead (application/x-www-form-urlencoded): what OAuth token endpoints take (RFC 6749 §4.1.3).
  form?: Record<string, string>
  // Sent as raw bytes instead (application/octet-stream): a file upload to a URL the provider handed out.
  bytes?: Uint8Array
  // A longer wait than REQUEST_TIMEOUT_MS, for a request whose body is large (an upload); never shorter.
  timeoutMs?: number
}

// retryAfterS: the answer's Retry-After in seconds, when it gave one (a rate limit says how long to wait).
export type HttpAnswer = { status: number; body: unknown; retryAfterS?: number }

/** What a tool reaches the world through. Everything a call does outside the control plane goes through here. */
export type HubIo = {
  // The provider's settings for the run's tenant (`config` checked against its configSchema, defaults filled).
  config: Record<string, unknown>
  // The value of vault secret `name` (one of the manifest's), granted to this provider; DR201 or DR403 otherwise.
  // Each read is a secret_uses row naming the run, provider and tool.
  secret(name: string): Promise<string>
  // One HTTP request; JSON in and out, no redirects, a timeout and a size cap (engines/hub/http.ts). A status >= 400
  // comes back as an answer, for the provider to turn into DR506 with what the service said.
  http(request: HttpRequest): Promise<HttpAnswer>
  // DR506 for this call, naming the provider and tool.
  failure(reason: string): never
}

export type HubTool<Input extends TObject = TObject> = {
  // `<family>_<verb>`, e.g. `tracker_get_issue` for family `tracker`.
  name: string
  risk: ToolRisk
  // What the agent reads in tools/list: what the tool does and what it returns, in one or two sentences.
  description: string
  // Arguments, checked before `call` (DR101 at `/args/...`); also the MCP inputSchema.
  input: Input
  // The tool's answer: plain JSON, shaped to what an agent needs (not the service's whole payload).
  call(args: Static<Input>, io: HubIo): Promise<unknown>
}

/** Keeps a tool's `call` typed by its own `input`, while the provider lists tools of any shape. */
export function tool<Input extends TObject>(definition: HubTool<Input>): HubTool {
  return definition as unknown as HubTool
}

export type RepoFile = { path: string; content: string }

/**
 * What a code host may be asked to write for the control plane itself, outside any run (P7 design §2.A 5, §2.B 9):
 * blueprints start a project in an empty repository, and a module proposal goes to a `devrounds/*` branch. The
 * provider refuses every other write before sending a request. Text files only. Failures are DR506 through `io`.
 */
export type RepoWriter = {
  /** True when the repository has no commit. */
  isEmpty(io: HubIo, repo: string): Promise<boolean>
  /** The first commit of an empty repository, on its default branch, as the only commit; its sha. Refuses a non-empty one. */
  createInitialCommit(io: HubIo, repo: string, files: RepoFile[], message: string): Promise<string>
  /** One commit on `branch` (a `devrounds/*` name, else refused) on top of the default branch's head; its sha. */
  commitFiles(io: HubIo, repo: string, branch: string, files: RepoFile[], message: string): Promise<string>
  /** The file paths of the default branch's head, never their contents; DR506 when the host truncates the listing. */
  listTree(io: HubIo, repo: string): Promise<string[]>
  /** A pull request from `branch` (a `devrounds/*` name, else refused) to the default branch; the open one if it exists. */
  openPullRequest(
    io: HubIo,
    repo: string,
    branch: string,
    title: string,
    body: string,
  ): Promise<{ number: number; url: string }>
}

export type HubProvider = {
  manifest: ProviderManifest
  where: 'control-plane'
  // A tenant's settings (providers.config): no secret ever goes here, only names and addresses.
  configSchema: TObject
  defaults: Record<string, unknown>
  // What a tenant's settings still lack before any tool can run (DR315), e.g. a required account name.
  notReady?(config: Record<string, unknown>): string | null
  tools: HubTool[]
  // The vault secret its `<id>_merge_pull_request` tool merges with: a person's own code host token, read only for
  // the member who stored it (engines/webhooks/merge.ts). Absent, the provider cannot merge from the web.
  mergeToken?: string
  // The writes it offers the control plane (blueprints, module proposals); absent, projects cannot start from it.
  repo?: RepoWriter
  // The reads behind the web's code viewer (P7 design §2.D 20); absent, its repositories cannot be browsed.
  read?: RepoReader
}

/** One entry of a repository directory, as the code viewer's tree lists it. */
export type RepoEntry = { path: string; name: string; type: 'file' | 'dir' | 'link' | 'submodule'; size: number | null }

/**
 * One committed file. `text` is null when the file is not shown here: `binary` (a NUL byte in its start) or `too-large`
 * (over the caller's cap, or the host would not send it inline); the viewer then offers the host's page instead.
 */
export type RepoBlob = {
  path: string
  size: number
  sha: string
  text: string | null
  withheld: 'binary' | 'too-large' | null
}

/** One file a pull request changes; `patch` is the unified diff hunks, null when the host leaves them out (binary, huge). */
export type RepoChange = {
  path: string
  previousPath: string | null
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number
  deletions: number
  patch: string | null
}

/**
 * What a code host may be asked to read for the web's code viewer (P7 design §2.D 20): committed files only, read on
 * request and streamed to the member, never stored and never sent to a model. Failures are DR506 through `io`.
 */
/** One command of a workspace (P6-T13); `{mirror}` and `{checkout}` in an argument become the machine's paths. */
export type WorkspaceStep = { program: string; args: string[] }

/**
 * What a machine runs to check `ref` of a repository out for one run (workspaces/checkout.ts, executor workspace.rs):
 * `init` makes the mirror when the machine has none; `stage` prepares the run's private staging directory, `fetch`
 * brings the ref into it, `store` moves it into the mirror and `checkout` copies it into the run's directory;
 * `remove` drops what the run left in the mirror. Placeholders: {mirror}, {stage}, {checkout}, {workspaces}.
 *
 * `secretEnv` reaches `fetch` only (the other commands see its names empty) and is redacted from the run's output like
 * a vault secret, so the credential is never in a command reading the shared mirror. `env` reaches every command,
 * never the run. Before each command series on the mirror the executor deletes every top-level entry outside `keep`,
 * writes each `write` file afresh and deletes each `scrub` path. The provider names the tool, so the executor does
 * not; no credential may go in an argument or a URL.
 */
export type WorkspaceCheckout = {
  init: WorkspaceStep[]
  stage: WorkspaceStep[]
  fetch: WorkspaceStep[]
  store: WorkspaceStep[]
  checkout: WorkspaceStep[]
  remove: WorkspaceStep[]
  keep: string[]
  write: Record<string, string>
  scrub: string[]
  env: Record<string, string>
  secretEnv: { name: string; value: string }[]
}

export type RepoReader = {
  /**
   * The commands that check `ref` of `repo` out on a machine for run `run`, with a read-only credential minted for
   * that one repository (P6-T13). Absent: the provider cannot make workspaces.
   */
  checkout?(io: HubIo, repo: string, ref: string, run: string): Promise<WorkspaceCheckout>
  /** The branch a ref-less view opens. */
  defaultBranch(io: HubIo, repo: string): Promise<string>
  /** The entries of directory `dir` ('' is the root) at `ref`, directories first, then by name. */
  list(io: HubIo, repo: string, ref: string, dir: string): Promise<RepoEntry[]>
  /** File `path` at `ref`; its text only when it is at most `maxBytes` and not binary. */
  file(io: HubIo, repo: string, ref: string, path: string, maxBytes: number): Promise<RepoBlob>
  /** The files pull request `number` changes, at most `maxFiles`; `truncated` when it changes more. */
  pullChanges(
    io: HubIo,
    repo: string,
    number: number,
    maxFiles: number,
  ): Promise<{ changes: RepoChange[]; truncated: boolean }>
  /** The host's own page for `path` (or the repository at `ref` when absent), for a deeplink. */
  webUrl(io: HubIo, repo: string, ref: string, path?: string): string
}

/** True when `risk` is at most `max`; publish-external is never below a max (it needs allow_publish). */
export function riskWithin(risk: ToolRisk, max: MaxRisk): boolean {
  return risk !== 'publish-external' && RISKS.indexOf(risk) <= RISKS.indexOf(max)
}

/** The family a tool name belongs to: what comes before its first `_`. */
export const familyOf = (toolName: string) => toolName.split('_', 1)[0] ?? toolName

/** A tool as the integrations page and `provider list` show it. */
export type ToolView = { name: string; risk: ToolRisk; description: string }
