import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { HubIo } from '../../engines/hub/contract.ts'
import {
  type RelayDelivery,
  WEBHOOKS_CONTRACT,
  WEBHOOKS_ENGINE,
  type WebhookRelay,
} from '../../engines/webhooks/contract.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { statusReason } from '../http-errors.ts'
import { MAX_PULL } from './worker/relay.ts'

// The pull relay's client (engines/webhooks/contract.ts WebhookRelay): the control plane asks the relay for what it
// holds and acknowledges what it stored, both over outbound HTTPS with vault secret `webhook-relay-token` (granted to
// provider `relay`) as Bearer. The relay's protocol is worker/relay.ts; the first implementation is a Cloudflare
// Worker (worker/index.ts), but anything that speaks it fits. What the relay answers is checked here and believed for
// nothing but bytes: the engine verifies every signature again with its own copy of the webhook secret.

const SECRET = 'webhook-relay-token'

const Pulled = Type.Object({
  deliveries: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1, maxLength: 200 }),
      source: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
      received_at: Type.String({ maxLength: 40 }),
      headers: Type.Record(Type.String(), Type.String()),
      body: Type.String(),
    }),
    { maxItems: MAX_PULL },
  ),
})

// The batch size the last answer fit in, per relay address.
const narrowed = new Map<string, number>()

const auth = async (io: HubIo) => ({ authorization: `Bearer ${await io.secret(SECRET)}` })
const base = (io: HubIo) => String(io.config.url).replace(/\/+$/, '')

export const webhookRelay: WebhookRelay = {
  manifest: {
    id: 'relay',
    engine: WEBHOOKS_ENGINE,
    version: '1.0.0',
    contract: WEBHOOKS_CONTRACT,
    capabilities: ['pull', 'ack'],
    secrets: [{ name: SECRET }],
    tools: [],
  },
  configSchema: Type.Object(
    { url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) },
    { additionalProperties: false },
  ),
  defaults: {},
  notReady: (config) => (config.url === undefined ? 'config url (the relay address) is not set' : null),
  async pull(io, limit): Promise<RelayDelivery[]> {
    const url = base(io)
    let asked = Math.min(limit, narrowed.get(url) ?? limit)
    let answer: Awaited<ReturnType<HubIo['http']>>
    for (;;) {
      try {
        answer = await io.http({ method: 'GET', url: `${url}/deliveries?limit=${asked}`, headers: await auth(io) })
        break
      } catch (err) {
        // A relay that does not cap its answer by bytes (the first deployment) sends more than the hub client
        // reads once a backlog of large deliveries builds up; asking for fewer is the only way past it (F-0106).
        if (asked > 1 && err instanceof DevRoundsError && String(err.data.reason).startsWith('answer over')) {
          asked = Math.ceil(asked / 2)
          narrowed.set(url, asked)
          continue
        }
        throw err
      }
    }
    if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
    const wrong = Value.Errors(Pulled, answer.body).First()
    if (wrong) io.failure(`the relay answered a bad shape at ${wrong.path || '/'}: ${wrong.message}`)
    const { deliveries } = answer.body as typeof Pulled.static
    // A short answer means the backlog is gone: the next pull asks for the whole batch again.
    if (deliveries.length < asked) narrowed.delete(url)
    return deliveries.map((d) => ({
      id: d.id,
      source: d.source,
      receivedAt: d.received_at,
      headers: Object.fromEntries(Object.entries(d.headers).map(([k, v]) => [k.toLowerCase(), v])),
      body: Buffer.from(d.body, 'base64'),
    }))
  },
  async ack(io, ids): Promise<void> {
    if (ids.length === 0) return
    const answer = await io.http({
      method: 'POST',
      url: `${base(io)}/deliveries/ack`,
      headers: await auth(io),
      body: { ids },
    })
    if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
  },
}
