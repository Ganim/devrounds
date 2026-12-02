import { randomUUID } from 'node:crypto'
import { fail } from '../../errors/error.ts'
import { findProject, run as inTenant, type TenantCtx } from '../../planning/resolve.ts'
import { grantedSecret, recordSecretUse } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { listBrowserProviders } from '../registry.ts'
import { type BrowserLogin, browserLoginProblem, originOf, stateForOrigin } from './contract.ts'
import {
  type ControlMessage,
  type DrawerViewport,
  type HubMessage,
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

/** A connected hub's socket, as the routes wrap it. */
export type HubChannel = {
  tenantId: string
  hubRun: string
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

  /** Hub `channel` now serves machine `machineId`; a previous hub of the machine (an earlier run) is dropped. */
  connectHub(machineId: string, channel: HubChannel): void {
    const old = this.#hubs.get(machineId)
    this.#hubs.set(machineId, channel)
    if (old && old !== channel) {
      this.#endSessions(machineId, 'DR358')
      old.close(null)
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
   * Opens a drawer session for member `memberId` on machine `machineId`; DR358 when no hub of the member's tenant
   * serves it. Answers the session id.
   */
  open(
    input: {
      tenantId: string
      machineId: string
      machine: string
      memberId: string
      viewport: DrawerViewport
      url: string | null
    },
    viewer: DrawerViewer,
  ): string {
    const hub = this.#hubs.get(input.machineId)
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

  /** Hands a resolved login to the hub of `session`; the viewer never gets it. */
  applyLogin(session: string, name: string, login: BrowserLogin): void {
    const found = this.#sessions.get(session)
    const hub = found && this.#hubs.get(found.machineId)
    if (hub) send(hub, { t: 'login', s: session, name, login })
  }

  /** A message from the hub of `machineId`: a picture for one session, or what the hub says about one. */
  fromHub(machineId: string, data: Buffer, binary: boolean): void {
    if (binary) {
      const session = this.#own(machineId, sessionOf(data))
      session?.viewer.frame(data.subarray(SESSION_BYTES))
      return
    }
    let message: HubMessage
    try {
      message = JSON.parse(data.toString('utf8')) as HubMessage
    } catch {
      return
    }
    const session = this.#own(machineId, typeof message?.s === 'string' ? message.s : null)
    if (!session) return
    const { s: _, ...rest } = message
    if (rest.t === 'closed') {
      this.#sessions.delete(session.id)
      session.viewer.closed(rest.code)
      return
    }
    if (rest.t === 'state') session.url = typeof rest.url === 'string' ? rest.url : null
    session.viewer.text(rest)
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
