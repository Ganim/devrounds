import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { findProject, run as inTenant, type TenantCtx } from '../../planning/resolve.ts'
import { grantedSecret, recordSecretUse } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type HubServer, resolveHubServer } from '../hub/tokens.ts'
import { listBrowserProviders } from '../registry.ts'
import { type BrowserLogin, browserLoginProblem, originOf, stateForOrigin } from './contract.ts'
import {
  type ControlMessage,
  type DrawerViewport,
  parseHubMessage,
  SESSION_BYTES,
  sessionOf,
  type ViewerMessage,
} from './drawer-protocol.ts'

// The control plane's side of the browser drawer (P5-T22): it relays one person's drawer between their web view and
// the hub of the machine the browser runs on (drawer-protocol.ts). Live state only, like a terminal relay
// (executor/terminals.ts): which hub is connected for each machine, and which drawer sessions are open on it.
//
// What the relay guards:
// - Tenant: a session opens only on a hub of the viewer's own tenant, and a hub's message reaches a session only when
//   that session is on that hub's machine, so a hub can neither read nor write another tenant's drawer.
// - The person's browser is theirs: the hub keys its drawer browsers by member (drawer-host.ts), apart from the
//   agents' pool (engine.ts), and a session is opened only for a human member (api/browser-routes.ts, DR453).
// - Logins: a viewer names a login; the control plane checks the member's grant and the page's origin, records the use
//   and hands the value to the hub only. The viewer gets the filled field names back, never a value.
// - The hub is vetted: the first live hub run holds a machine's channel (no newest-wins), a login goes only to a hub
//   run a human started (whose serving job type only a human may change, job-types/service.ts requireHumanForHub),
//   and the run is read again before a session opens or a login goes out, besides the routes' periodic check.

/** A connected hub's socket, as the routes wrap it. */
export type HubChannel = {
  tenantId: string
  hubRun: string
  // The machine's name, for the words of a refusal.
  machine: string
  // A human enqueued the hub run (engines/hub/tokens.ts HubServer): only then are logins handed to it.
  startedByHuman: boolean
  // Whether the hub run is still live with its token and its machine is not revoked: read again before a session
  // opens or a login goes out, as the socket was authenticated only when it opened.
  live(): Promise<boolean>
  send(data: string | Buffer): void
  close(code: string | null): void
}

/** One open drawer's web view, as the routes wrap it. */
export type DrawerViewer = {
  text(message: Record<string, unknown>): void
  frame(data: Buffer): void
  // The session ended: null when the hub closed it on purpose, else the DR code why.
  closed(code: string | null): void
}

type Session = {
  id: string
  tenantId: string
  machineId: string
  memberId: string
  viewer: DrawerViewer
  // The page as the hub last reported it; a login is checked against its origin.
  url: string | null
}

const send = (channel: HubChannel, message: ControlMessage) => channel.send(JSON.stringify(message))

export class Drawers {
  readonly #hubs = new Map<string, HubChannel>()
  readonly #sessions = new Map<string, Session>()

  /**
   * Hub `channel` now serves machine `machineId`. The machine's channel is held by the first live hub run: another
   * run's socket is refused (DR359) while it lives, so a second hub run on the machine (one an agent started, say)
   * cannot take the channel and the logins sent through it. A channel whose run ended, or the same run's reconnect,
   * is replaced.
   */
  async connectHub(machineId: string, channel: HubChannel): Promise<void> {
    const held = this.#hubs.get(machineId)
    if (held && held.hubRun !== channel.hubRun && (await held.live())) {
      return fail('DR359', { machine: channel.machine, reason: `hub run ${held.hubRun} already serves it` })
    }
    // Another socket may have connected while the old one was checked: the first one in keeps the machine.
    if (this.#hubs.get(machineId) !== held) {
      return fail('DR359', { machine: channel.machine, reason: 'another hub run connected at the same time' })
    }
    this.#hubs.set(machineId, channel)
    if (held) {
      this.#endSessions(machineId, 'DR358')
      held.close(null)
    }
  }

  /** The socket of `channel` closed: its sessions end, as the browsers behind them are out of reach. */
  hubGone(machineId: string, channel: HubChannel): void {
    if (this.#hubs.get(machineId) !== channel) return
    this.#hubs.delete(machineId)
    this.#endSessions(machineId, 'DR358')
  }

  /** Whether machine `machineId` has a hub of tenant `tenantId` connected. */
  served(tenantId: string, machineId: string): boolean {
    return this.#hubs.get(machineId)?.tenantId === tenantId
  }

  /**
   * Opens a drawer session for member `memberId` on machine `machineId`; DR358 when no live hub of the member's
   * tenant serves it. Answers the session id.
   */
  async open(
    input: {
      tenantId: string
      machineId: string
      machine: string
      memberId: string
      viewport: DrawerViewport
      url: string | null
    },
    viewer: DrawerViewer,
  ): Promise<string> {
    const hub = await this.#liveHub(input.machineId)
    if (hub?.tenantId !== input.tenantId) return fail('DR358', { machine: input.machine })
    const id = randomUUID()
    this.#sessions.set(id, {
      id,
      tenantId: input.tenantId,
      machineId: input.machineId,
      memberId: input.memberId,
      viewer,
      url: null,
    })
    send(hub, { t: 'open', s: id, member: input.memberId, viewport: input.viewport, url: input.url })
    return id
  }

  /** The viewer of `session` left: the hub stops its pictures and keeps the browser for the person's next visit. */
  close(session: string): void {
    const found = this.#sessions.get(session)
    if (!found) return
    this.#sessions.delete(session)
    const hub = this.#hubs.get(found.machineId)
    if (hub) send(hub, { t: 'close', s: session })
  }

  /** A message of `session`'s viewer, already checked (drawer-protocol.ts parseViewerMessage); logins go to `login`. */
  fromViewer(session: string, message: Exclude<ViewerMessage, { t: 'login' }>): void {
    const found = this.#sessions.get(session)
    const hub = found && this.#hubs.get(found.machineId)
    if (hub) send(hub, { ...message, s: session })
  }

  /** The page `session` shows, as its hub last reported it; null before the first report. */
  pageOf(session: string): { url: string | null; tenantId: string; memberId: string } | null {
    const found = this.#sessions.get(session)
    return found ? { url: found.url, tenantId: found.tenantId, memberId: found.memberId } : null
  }

  /**
   * Resolves a login with `resolve` and hands it to the hub of `session`; the viewer never gets it. Only a live hub run
   * a human started receives one (DR453 otherwise, before anything is resolved or recorded), and the hub is read again
   * after the resolve, so a login never goes to a channel that changed meanwhile.
   */
  async applyLogin(session: string, name: string, resolve: () => Promise<BrowserLogin>): Promise<void> {
    const found = this.#sessions.get(session)
    if (!found) return
    const hub = this.#hubs.get(found.machineId)
    if (hub && !hub.startedByHuman) {
      return fail('DR453', { action: 'start the hub run a drawer login is handed to' })
    }
    if (!hub || !(await this.#liveHub(found.machineId)))
      return fail('DR358', { machine: hub?.machine ?? 'this machine' })
    const login = await resolve()
    if (this.#hubs.get(found.machineId) !== hub || !this.#sessions.has(session)) {
      return fail('DR358', { machine: hub.machine })
    }
    send(hub, { t: 'login', s: session, name, login })
  }

  /**
   * A message from the hub of `machineId`: a picture for one session, or what the hub says about one. A message that
   * is not one of the hub's (drawer-protocol.ts parseHubMessage) is dropped.
   */
  fromHub(machineId: string, data: Buffer, binary: boolean): void {
    if (binary) {
      const session = this.#own(machineId, sessionOf(data))
      session?.viewer.frame(data.subarray(SESSION_BYTES))
      return
    }
    const message = parseHubMessage(data.toString('utf8'))
    if (message === null) return
    const session = this.#own(machineId, message.s)
    if (!session) return
    const { s: _, ...rest } = message
    if (rest.t === 'closed') {
      this.#sessions.delete(session.id)
      session.viewer.closed(rest.code)
      return
    }
    if (rest.t === 'state') session.url = rest.url
    session.viewer.text(rest)
  }

  /** The hub of `machineId` when it is still live; one that is not is dropped with its sessions. */
  async #liveHub(machineId: string): Promise<HubChannel | undefined> {
    const hub = this.#hubs.get(machineId)
    if (!hub) return undefined
    if (await hub.live()) return this.#hubs.get(machineId) === hub ? hub : undefined
    this.hubGone(machineId, hub)
    hub.close('DR454')
    return undefined
  }

  #own(machineId: string, id: string | null): Session | undefined {
    const session = id === null ? undefined : this.#sessions.get(id)
    return session?.machineId === machineId ? session : undefined
  }

  #endSessions(machineId: string, code: string): void {
    for (const [id, session] of this.#sessions) {
      if (session.machineId !== machineId) continue
      this.#sessions.delete(id)
      session.viewer.closed(code)
    }
  }
}

const providerId = () => listBrowserProviders()[0]?.manifest.id ?? 'browser'

/**
 * Login `name` for member `memberId`'s drawer on a page of `url`: DR201 kind secret when there is none, DR403 without
 * a grant to the member, DR458 when it is not a browser login or not for the page's origin (no use row then: nothing
 * was handed over). Every hand-over is a secret_uses row with the member and no run.
 */
export function resolveDrawerLogin(
  ctx: TenantCtx,
  vault: Vault,
  input: { projectKey: string; memberId: string; name: string; url: string | null },
): Promise<BrowserLogin> {
  const origin =
    (input.url === null ? null : originOf(input.url)) ??
    fail('DR458', { name: input.name, reason: 'the drawer shows no web page yet; open the site first' })
  return inTenant(ctx, async (trx) => {
    const project = await findProject(trx, input.projectKey)
    const secret = await grantedSecret(trx, vault, ctx.tenantId, {
      name: input.name,
      projectId: project.id,
      subjects: [{ kind: 'member', memberId: input.memberId }],
      label: 'you',
    })
    if (secret.kind !== 'browser_login') fail('DR458', { name: input.name, reason: 'it is not a browser login' })
    if (browserLoginProblem(secret.value) !== null) {
      fail('DR458', { name: input.name, reason: 'its value is not a browser login a human can have set' })
    }
    const login = JSON.parse(secret.value) as BrowserLogin
    if (login.origin !== origin) fail('DR458', { name: input.name, reason: `it is for ${login.origin}, not ${origin}` })
    await recordSecretUse(trx, ctx.tenantId, secret, {
      runId: null,
      taskId: null,
      memberId: input.memberId,
      provider: providerId(),
      tool: 'browser_drawer',
    })
    return 'state' in login ? { origin, state: stateForOrigin(login.state, origin) } : login
  })
}

export type DrawerView = {
  // The tenant's machines, and whether a hub serves the drawer there now.
  machines: { name: string; drawer: boolean }[]
  // The browser logins granted to the calling member in this project (its own and the tenant-wide ones): names only.
  logins: string[]
}

/** GET /api/projects/:key/browser: where the caller can open the drawer and which logins it may apply there. */
export function drawerView(
  ctx: TenantCtx,
  drawers: Drawers,
  input: { projectKey: string; memberId: string },
): Promise<DrawerView> {
  return inTenant(ctx, async (trx) => {
    const project = await findProject(trx, input.projectKey)
    const machines = await trx
      .selectFrom('machines')
      .select(['id', 'name'])
      .where('revoked_at', 'is', null)
      .orderBy('name')
      .execute()
    const logins = await trx
      .selectFrom('secrets as s')
      .innerJoin('secret_grants as g', 'g.secret_id', 's.id')
      .select('s.name')
      .distinct()
      .where('s.kind', '=', 'browser_login')
      .where('s.deleted_at', 'is', null)
      .where('s.environment', '=', 'default')
      .where('g.member_id', '=', input.memberId)
      .where((eb) => eb.or([eb('s.project_id', '=', project.id), eb('s.project_id', 'is', null)]))
      .orderBy('s.name')
      .execute()
    return {
      machines: machines.map((m) => ({ name: m.name, drawer: drawers.served(ctx.tenantId, m.id) })),
      logins: logins.map((l) => l.name),
    }
  })
}

/**
 * The serving hub run behind `token` when it may serve the drawer now: its run live (resolveHubServer) and its
 * machine not revoked. DR454 otherwise, as for any hub call. Read when the hub's socket opens and again while it lives.
 */
export async function liveDrawerHub(
  db: Kysely<Database>,
  token: string | undefined,
): Promise<HubServer & { machine: string }> {
  const server = await resolveHubServer(db, token)
  const machine = await withTenant(db, server.tenantId, (trx) =>
    trx
      .selectFrom('machines')
      .select('name')
      .where('id', '=', server.machineId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst(),
  )
  return machine ? { ...server, machine: machine.name } : fail('DR454')
}

/** The live machine `name` of the caller's tenant; DR201 for a revoked, unknown or other tenant's machine. */
export function drawerMachine(ctx: TenantCtx, name: string): Promise<{ id: string; name: string }> {
  return inTenant(
    ctx,
    async (trx) =>
      (await trx
        .selectFrom('machines')
        .select(['id', 'name'])
        .where('name', '=', name)
        .where('revoked_at', 'is', null)
        .executeTakeFirst()) ?? fail('DR201', { kind: 'machine', key: name }),
  )
}
