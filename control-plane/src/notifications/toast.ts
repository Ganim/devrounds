import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { Sessions } from '../executor/gateway.ts'
import { withTenant } from '../tenancy/scope.ts'
import type { PushMessage } from './web-push.ts'

// System notifications (P5-T43): a member's notification is also shown as a native toast by the executor of the
// machines they sit at, like cx-env's toasts, instead of only as a browser notification.
//
// Which member a machine shows toasts for: the member who made the pairing code that paired it (the latest used code
// for the live machine's name; codes are never deleted). Machines have no owner column, and the person who paired a
// machine is the one at its desk, so no migration and no setting is needed for one person per machine. A shared
// machine (P6) will need an explicit choice.
//
// Web push and toasts together: there is no link between a browser subscription and a machine, so when a member's
// notification reached at least one of their executors, their desktop browsers (label from the web's deviceLabel:
// "… on Windows/macOS/Linux") are skipped and only phones get the web push. Without a live executor speaking `notify`
// every device gets it as before. Toasts are best effort: the executor logs one it could not show, and this side
// counts a toast as delivered once the frame is on the socket.

export const NOTIFY_FEATURE = 'notify'

const DESKTOP_LABEL = / on (Windows|macOS|Linux)$/

/** A push device whose label names a desktop system: skipped for a member whose executor showed the toast. */
export const isDesktopDevice = (label: string) => DESKTOP_LABEL.test(label)

/** The tenants with a live executor session that speaks `notify`. */
export function toastTenants(sessions: Sessions): Set<string> {
  return new Set(
    sessions
      .list()
      .filter((s) => s.features.includes(NOTIFY_FEATURE))
      .map((s) => s.tenantId),
  )
}

/** Per member of the tenant, the live machines that show their toasts. */
export async function toastMachines(
  db: Kysely<Database>,
  sessions: Sessions,
  tenantId: string,
): Promise<Map<string, string[]>> {
  const live = sessions
    .list()
    .filter((s) => s.tenantId === tenantId && s.features.includes(NOTIFY_FEATURE))
    .map((s) => s.machineId)
  const byMember = new Map<string, string[]>()
  if (live.length === 0) return byMember
  const rows = await withTenant(db, tenantId, (trx) =>
    trx
      .selectFrom('machines as m')
      .where('m.id', 'in', live)
      .where('m.revoked_at', 'is', null)
      .select((eb) => [
        'm.id',
        eb
          .selectFrom('pairing_codes as c')
          .select('c.created_by')
          .whereRef('c.machine_name', '=', 'm.name')
          .where('c.used_at', 'is not', null)
          .orderBy('c.used_at', 'desc')
          .limit(1)
          .as('member_id'),
      ])
      .execute(),
  )
  for (const row of rows) {
    if (!row.member_id) continue
    byMember.set(row.member_id, [...(byMember.get(row.member_id) ?? []), row.id])
  }
  return byMember
}

/** The absolute address of a dock item's `#/…` url on the web at `origin`. */
export function itemUrl(origin: string, url: string): string {
  const base = origin.replace(/\/+$/, '')
  return url.startsWith('#') ? `${base}/${url}` : `${base}/#/notifications`
}

/**
 * Sends `message` as a toast to the machines of each member in `memberIds`; answers the members whose toast went out
 * on at least one machine.
 */
export function sendToasts(
  sessions: Sessions,
  machines: Map<string, string[]>,
  memberIds: Iterable<string>,
  id: string,
  message: PushMessage,
  origin: string,
): Set<string> {
  const toasted = new Set<string>()
  for (const memberId of memberIds) {
    for (const machineId of machines.get(memberId) ?? []) {
      const sent = sessions.send(machineId, {
        type: 'Notify',
        id: id.slice(0, 300),
        title: message.title.slice(0, 300),
        body: message.body.slice(0, 1000),
        url: itemUrl(origin, message.url).slice(0, 2000),
      })
      if (sent) toasted.add(memberId)
    }
  }
  return toasted
}
