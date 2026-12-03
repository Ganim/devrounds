import type { ScheduleJson } from '../../data/contract.ts'
import { dur } from '../../ui/v2/format.ts'

// The words of a schedule card in Configurações › Agendamentos, in plain Portuguese (P5 IA spec §4).

/** "A cada 15 min", "Todo dia às 09:00 (America/Sao_Paulo)". */
export function timingWords(s: Pick<ScheduleJson, 'every' | 'dailyAt' | 'timeZone'>): string {
  if (s.dailyAt !== null) return `Todo dia às ${s.dailyAt} (${s.timeZone})`
  if (s.every === null) return '–'
  if (s.every % 86_400 === 0) return s.every === 86_400 ? 'Uma vez por dia' : `A cada ${s.every / 86_400} dias`
  if (s.every % 3_600 === 0) return s.every === 3_600 ? 'De hora em hora' : `A cada ${s.every / 3_600} h`
  if (s.every % 60 === 0) return `A cada ${s.every / 60} min`
  return `A cada ${s.every} s`
}

/** What the schedule makes: a job of a type, or a flow on a task. */
export function scheduleTarget(s: ScheduleJson): string {
  if (s.flow !== null) return `Fluxo ${s.flow} v${s.flowVersion ?? '?'}${s.task ? ` na tarefa ${s.task}` : ''}`
  const where = [s.queue ? `fila ${s.queue}` : null, s.machine ? `máquina ${s.machine}` : 'qualquer máquina']
  return `Job ${s.jobType ?? '?'} · ${where.filter(Boolean).join(' · ')}`
}

/** "em 12 min", "agora", from the ISO time it is next due. */
export function nextRunText(nextDueAt: string, now = Date.now()): string {
  const ms = Date.parse(nextDueAt) - now
  return ms <= 30_000 ? 'agora' : `em ${dur(ms)}`
}

const JOB_WORDS: Record<string, [string, 'ok' | 'warn' | 'bad']> = {
  open: ['rodando', 'ok'],
  finished: ['terminou bem', 'ok'],
  failed: ['falhou', 'bad'],
  stopped: ['parada', 'warn'],
  skipped: ['pulada', 'warn'],
  running: ['rodando', 'ok'],
  done: ['terminou bem', 'ok'],
  parked: ['esperando uma pessoa', 'warn'],
  cancelled: ['cancelada', 'warn'],
}

/** The last thing the schedule made and how it ended, or null when it never fired. */
export function lastRunText(s: Pick<ScheduleJson, 'lastJob' | 'lastFlowRun'>): {
  text: string
  tone: 'ok' | 'warn' | 'bad'
} | null {
  const state = s.lastJob?.state ?? s.lastFlowRun?.state
  if (!state) return null
  const [text, tone] = JOB_WORDS[state] ?? [state, 'warn']
  return { text, tone }
}
