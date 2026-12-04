import { useQuery } from '@tanstack/react-query'
import { endpoints, type SlotJson, type SlotsJson } from './contract.ts'
import { type ApiError, request, urlOf, write } from './http.ts'
import { useLiveConnected } from './live.ts'
import { queryClient, queryKeyOf } from './query.tsx'

// Configurações › Slots de trabalho (P5-T63). cx-env polls it (page-v2.html @7d69dd2 slLoad); here the live stream
// refreshes it when a slot or its settings change (`slot`, 0072_live_operational.ts), so a refresh's steps land as
// they are written, and when a verb's run changes state (`run`). Polled only while the stream is down.
const DISCONNECTED_POLL_MS = 30_000

/** cx-env `slBusy`: a verb is running, or a refresh is. */
export const slotBusy = (s: SlotJson) => s.busy !== null || s.action?.finishedAt === null || s.state === 'refreshing'

const key = () => queryKeyOf('slots')

export function useSlots() {
  const live = useLiveConnected()
  const result = useQuery({
    queryKey: key(),
    queryFn: () => request<SlotsJson>(urlOf(endpoints.slots)),
    refetchInterval: live ? false : DISCONNECTED_POLL_MS,
  })
  return { data: result.data ?? null, error: result.error as ApiError | null, loading: result.isFetching }
}

/** "Ler a saúde agora" (`?fresh=1`): each idle slot's machine reads its folder and lane again. */
export async function readSlotsHealth() {
  const data = await request<SlotsJson>(urlOf(endpoints.slots, {}, new URLSearchParams({ fresh: '1' })))
  queryClient.setQueryData(key(), data)
}

const reload = () => queryClient.invalidateQueries({ queryKey: key() })

export type SlotSetup = { profile: string; units: string[]; autoRefresh: boolean }

/** The screen's writes; each reads the list again after, as cx-env's `slRun` does. */
export const slotWrites = {
  create: async (body: { name: string } & SlotSetup) => {
    await write(urlOf(endpoints.createSlot), { method: 'POST', action: 'slots.create', body })
    await reload()
  },
  verb: async (name: string, verb: string, body: Record<string, unknown> = {}) => {
    await write(urlOf(endpoints.slotVerb, { name, verb }), { method: 'POST', action: `slots.${verb}`, body })
    await reload()
  },
  interval: async (autoRefreshMinutes: number) => {
    await write(urlOf(endpoints.slotSettings), {
      method: 'PUT',
      action: 'slots.settings',
      body: { autoRefreshMinutes },
    })
    await reload()
  },
}
