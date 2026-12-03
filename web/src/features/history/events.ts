import type { EventView } from '../../data/contract.ts'

// How Configurações › Eventos reads an event (P5-T72): a Portuguese sentence for the kinds the planning and engine code
// write (planning/*.ts `kind:`, engines' flow_run_* and service_*), and the filter group each kind falls into. A kind
// not listed reads as its own name, so a new kind shows up before anyone words it.

export type EventGroup = 'plano' | 'fluxos' | 'servicos' | 'outros'
export const EVENT_GROUPS: { id: EventGroup | 'todos'; label: string }[] = [
  { id: 'todos', label: 'Todos' },
  { id: 'plano', label: 'Plano' },
  { id: 'fluxos', label: 'Fluxos' },
  { id: 'servicos', label: 'Serviços' },
]

const STATE: Record<string, string> = {
  todo: 'a fazer',
  in_progress: 'em andamento',
  blocked: 'bloqueada',
  done: 'feita',
  cancelled: 'cancelada',
  failed: 'falhou',
  parked: 'parada',
  running: 'rodando',
  delivered: 'entregue',
}
const state = (s: unknown) => (typeof s === 'string' ? (STATE[s] ?? s.replace(/_/g, ' ')) : '')

/** The event's group, for the filter and the dot's color. */
export function groupOf(kind: string): EventGroup {
  if (kind.startsWith('flow_run')) return 'fluxos'
  if (kind.startsWith('service_')) return 'servicos'
  if (
    /^(add|edit|remove|check|move|deliver|reopen)_(task|criterion|dependency|phase|phase_dependency|link)$/.test(
      kind,
    ) ||
    kind === 'transition' ||
    kind === 'create_project'
  )
    return 'plano'
  return 'outros'
}

/** The dot's tone: a failure is red, a delivery green, the rest by group. */
export function toneOf(e: Pick<EventView, 'kind' | 'data'>): 'ok' | 'bad' | 'warn' | 'info' | '' {
  const d = (e.data ?? {}) as Record<string, unknown>
  if (e.kind === 'flow_run_end') return d.state === 'done' ? 'ok' : d.state === 'failed' ? 'bad' : 'warn'
  if (e.kind === 'transition') return d.to === 'done' ? 'ok' : d.to === 'blocked' ? 'warn' : ''
  if (e.kind === 'deliver_phase' || e.kind === 'check_criterion') return 'ok'
  if (e.kind === 'service_restart') return 'warn'
  if (e.kind === 'service_stop') return ''
  return groupOf(e.kind) === 'fluxos' ? 'info' : ''
}

export type EventText = {
  /** The sentence after the actor's name ("moveu P5-T72 de a fazer para em andamento"). */
  text: string
  /** A second, dimmer line: the task's title, a criterion, an evidence note, a reason. */
  detail: string | null
  /** False when the sentence has its own subject ("O fluxo patrol terminou"), so the actor is not prefixed. */
  byActor: boolean
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const LINK: Record<string, string> = { commit: 'o commit', pr: 'a PR', doc: 'o doc', note: 'a nota' }

export function describe(e: Pick<EventView, 'kind' | 'data' | 'taskKey' | 'phaseKey' | 'reason'>): EventText {
  const d = (e.data ?? {}) as Record<string, unknown>
  const task = e.taskKey ?? str(d.taskKey)
  const phase = e.phaseKey ?? str(d.phaseKey)
  const by = (text: string, detail: string | null = null): EventText => ({ text, detail, byActor: true })
  switch (e.kind) {
    case 'transition':
      return by(`moveu ${task} de ${state(d.from)} para ${state(d.to)}`)
    case 'add_task':
      return by(`criou ${task || str(d.key)}`, str(d.title) || null)
    case 'edit_task':
      return by(`editou ${task}`)
    case 'add_criterion':
      return by(`adicionou um critério a ${task}`, str(d.text) || null)
    case 'edit_criterion':
      return by(`editou um critério de ${task}`, str(d.text) || null)
    case 'check_criterion':
      return by(`marcou um critério de ${task}`, str(d.evidence).replace(/^note:/, '') || null)
    case 'add_dependency':
      return by(`fez ${task} esperar por ${str(d.blockedByKey)}`)
    case 'remove_dependency':
      return by(`tirou a espera de ${task} por ${str(d.blockedByKey)}`)
    case 'add_phase':
      return by(`criou a fase ${phase}`, str(d.title) || null)
    case 'edit_phase':
      return by(`editou a fase ${phase}`)
    case 'move_phase':
      return by(`mudou a ordem da fase ${phase}`)
    case 'reopen_phase':
      return by(`reabriu a fase ${phase}`)
    case 'add_phase_dependency':
      return by(`fez a fase ${phase} esperar por ${str(d.blockedByKey)}`)
    case 'remove_phase_dependency':
      return by(`tirou a espera da fase ${phase} por ${str(d.blockedByKey)}`)
    case 'deliver_phase':
      return d.automatic
        ? { text: `A fase ${phase} foi entregue: todas as tarefas ficaram feitas`, detail: null, byActor: false }
        : by(`entregou a fase ${phase}`)
    case 'add_link':
      return by(`ligou ${LINK[str(d.kind)] ?? str(d.kind)} ${str(d.ref).slice(0, 12)} a ${task}`, str(d.title) || null)
    case 'create_project':
      return by(`criou o projeto ${str(d.name) || str(d.key)}`)
    case 'flow_run_start':
      return by(`iniciou o fluxo ${str(d.flow)}${task ? ` em ${task}` : ''}`)
    case 'flow_run_end':
      return {
        text: `O fluxo ${str(d.flow)}${task ? ` de ${task}` : ''} terminou: ${state(d.state)}`,
        detail: null,
        byActor: false,
      }
    case 'flow_run_rerun':
      return by(`refez o passo ${str(d.node)} do fluxo ${str(d.flow)}${task ? ` em ${task}` : ''}`)
    case 'service_start':
      return by(`ligou o serviço ${str(d.jobType)} em ${str(d.machine)}`)
    case 'service_stop':
      return by(`desligou o serviço ${str(d.jobType)} em ${str(d.machine)}`)
    case 'service_restart': {
      const previous = (d.previous ?? {}) as Record<string, unknown>
      return {
        text: `O serviço ${str(d.jobType)} reiniciou em ${str(d.machine)}`,
        detail: str(previous.summary) || null,
        byActor: false,
      }
    }
    default:
      return by(`${e.kind.replace(/_/g, ' ')}${task ? ` · ${task}` : phase ? ` · ${phase}` : ''}`)
  }
}

/** Where a click on the event goes: its flow run, else its task, else its phase. */
export function hrefOf(e: Pick<EventView, 'kind' | 'data' | 'taskKey' | 'phaseKey'>): string | null {
  const d = (e.data ?? {}) as Record<string, unknown>
  if (typeof d.run === 'string' && e.kind.startsWith('flow_run')) return `#/runs/${d.run}`
  if (e.taskKey) return `#plano/quadro/${encodeURIComponent(e.taskKey)}`
  if (e.phaseKey) return `#plano/fases/${encodeURIComponent(e.phaseKey)}`
  return null
}

/** "Hoje", "Ontem" or "terça, 1 de dezembro", for the day headers. */
export function dayLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((start(now) - start(at)) / 86_400_000)
  if (days === 0) return 'Hoje'
  if (days === 1) return 'Ontem'
  return at.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' })
}

export const clock = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
