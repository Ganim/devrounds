import { useQuery } from '@tanstack/react-query'
import { endpoints, type SlotJson, type SlotsJson } from './contract.ts'
import { type ApiError, request, urlOf, write } from './http.ts'
import { queryClient, queryKeyOf } from './query.tsx'

// Configurações › Slots de trabalho (P5-T63). The screen polls as cx-env's does (page-v2.html @7d69dd2 slLoad): fast
// while a slot works, so a refresh's steps land as they finish, then slow. The live stream refreshes it too when a
// verb's run changes state (topics.ts `run`).
const FAST_MS = 2_500
const SLOW_MS = 15_000

/** cx-env `slBusy`: a verb is running, or a refresh is. */
export const slotBusy = (s: SlotJson) => s.busy !== null || s.action?.finishedAt === null || s.state === 'refreshing'

const key = () => queryKeyOf('slots')

export function useSlots() {
  const result = useQuery({
    queryKey: key(),
    queryFn: () => request<SlotsJson>(urlOf(endpoints.slots)),
    refetchInterval: (q) => ((q.state.data?.slots ?? []).some(slotBusy) ? FAST_MS : SLOW_MS),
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
