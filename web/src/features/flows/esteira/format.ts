/** Short Portuguese formats of the canvas (durations, relative times, statuses): cx-env src/ui/canvas/format.ts. */

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`
  return `${Math.floor(h / 24)} d`
}

export function ago(at: number | null, now: number = Date.now()): string {
  if (!at) return '–'
  const d = now - at
  if (d < 45_000) return 'agora'
  if (d < 3_600_000) return `há ${Math.round(d / 60_000)} min`
  if (d < 86_400_000) return `há ${Math.round(d / 3_600_000)} h`
  return `${new Date(at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}

export const RUN_STATUS: Record<string, [string, string]> = {
  running: ['rodando', 'running'],
  done: ['concluída', 'ok'],
  parked: ['parada', 'failed'],
  cancelled: ['cancelada', 'cancelled'],
  needs_attention: ['precisa de você', 'waiting'],
}

// `stored`: a DevRounds flow is always a stored version (control-plane src/flows/esteira.ts).
export const SOURCE_LABEL: Record<string, string> = {
  builtin: 'embutido',
  file: 'arquivo',
  'last-good': 'última válida',
  stored: 'gravado',
}

export function actorLabel(actor: string): string {
  if (actor === 'human') return 'você'
  if (actor.startsWith('session:')) return 'sessão'
  if (actor.startsWith('agent:')) return actor.slice(6)
  return actor
}

/** A run's short reference, as the Fluxo screens print it (`#` + the uuid's first 4). */
export const runRef = (id: string) => `#${id.slice(0, 4)}`
