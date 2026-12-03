// Execução's words in Portuguese for the states the API answers in English (gates/service.ts GateState, JobState,
// RunState, FailureClass), and their V2 dot tone.

export type Dot = 'ok' | 'bad' | 'warn' | 'run' | ''

export const GATE_STATE: Record<string, [label: string, dot: Dot]> = {
  running: ['Rodando', 'run'],
  passed: ['Passou', 'ok'],
  failed: ['Falhou', 'bad'],
  cancelled: ['Cancelado', ''],
}

export const JOB_STATE: Record<string, [label: string, dot: Dot]> = {
  open: ['Em aberto', 'run'],
  finished: ['Concluído', 'ok'],
  failed: ['Falhou', 'bad'],
  stopped: ['Parado', 'warn'],
  skipped: ['Pulado', ''],
}

export const RUN_STATE: Record<string, [label: string, dot: Dot]> = {
  queued: ['Na fila', ''],
  offered: ['Oferecido', 'run'],
  admitted: ['Admitido', 'run'],
  running: ['Rodando', 'run'],
  finished: ['Concluído', 'ok'],
  failed: ['Falhou', 'bad'],
  stopped: ['Parado', 'warn'],
  orphaned: ['Órfão', 'bad'],
  skipped: ['Pulado', ''],
}

export const FAILURE: Record<string, string> = {
  check_red: 'checagem vermelha',
  environment: 'ambiente',
  timeout: 'tempo esgotado',
  memory: 'memória',
  infra: 'infraestrutura',
  cancelled: 'cancelado',
}

export const stateOf = (table: Record<string, [string, Dot]>, state: string): [string, Dot] =>
  table[state] ?? [state, '']

/** "2026-12-03 14:05" from an ISO time, in the browser's zone. */
export function at(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}
