import { type DragEvent, useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { ReasonField } from './PlanTaskDialog.tsx'
import {
  currentPhase,
  InlineAdd,
  nextTaskKey,
  openItem,
  refusalText,
  STATE_COLOR,
  TASK_STATE,
  type TaskState,
} from './plan-kit.tsx'

const COLUMNS: TaskState[] = ['todo', 'in_progress', 'blocked', 'done']

/**
 * Quadro: the kanban of one phase's tasks, in the Tarefas board's markup (`.kb`, `.kb-col`, `.kb-card`). A card is
 * dragged to another column to move it; a move the server wants a reason for opens the task with the reason field. "+
 * Tarefa" on top of "A fazer" makes the next key of the phase. On a phone the columns stack into a list by state.
 */
export function PlanBoard({ plan }: { plan: PlanView }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [phaseKey, setPhaseKey] = useState(() => currentPhase(plan)?.key ?? '')
  const [cancelled, setCancelled] = useState(false)
  const [over, setOver] = useState<TaskState | null>(null)
  // A drop the server refused for want of a reason (DR104): the reason field opens above the board.
  const [asking, setAsking] = useState<{ key: string; to: TaskState } | null>(null)
  const phase = plan.phases.find((p) => p.key === phaseKey) ?? currentPhase(plan)
  if (!phase)
    return (
      <EmptyState
        art="board"
        title="Nenhuma fase para mostrar no quadro"
        text="O quadro mostra as tarefas de uma fase por estado. Crie ou importe o plano e as fases aparecem aqui."
      />
    )
  const tasks = phase.tasks
  const byState = (s: TaskState) => tasks.filter((t) => t.state === s)
  const gone = byState('cancelled')

  const move = async (key: string, to: TaskState, reason?: string) => {
    try {
      await writes.transition.write({ task: key, to, reason })
      setAsking(null)
      toast({ text: `${key}: ${TASK_STATE[to]}`, tone: 'ok' })
    } catch (err) {
      if ((err as ApiError).code === 'DR104' && reason === undefined) setAsking({ key, to })
      else toast({ text: refusalText(err), tone: 'danger' })
    }
  }
  const drop = (e: DragEvent, to: TaskState) => {
    e.preventDefault()
    setOver(null)
    const key = e.dataTransfer.getData('text/plain')
    const task = tasks.find((t) => t.key === key)
    if (task && task.state !== to) void move(key, to)
  }
  const create = async (title: string) => {
    for (let skip = 0; skip < 3; skip++) {
      const key = nextTaskKey(plan, phase.key, skip)
      try {
        await writes.create.write({ key, title, phaseKey: phase.key })
        toast({ text: `${key} criada`, tone: 'ok', action: { label: 'Abrir', run: () => openItem('quadro', key) } })
        return
      } catch (err) {
        if ((err as ApiError).code !== 'DR101' || skip === 2) {
          toast({ text: refusalText(err), tone: 'danger' })
          return
        }
      }
    }
  }

  return (
    <>
      <div className="pl-bar-row">
        <fieldset className="pl-chips pl-set" aria-label="Fase">
          {plan.phases.map((p) => (
            <button
              key={p.key}
              type="button"
              className={`chip pl-chip${p.key === phase.key ? ' on' : ''}`}
              aria-pressed={p.key === phase.key}
              title={p.title}
              onClick={() => setPhaseKey(p.key)}
            >
              {p.key}
              {p.state === 'delivered' ? <span className="dot ok" /> : null}
            </button>
          ))}
        </fieldset>
        {gone.length > 0 ? (
          <button
            type="button"
            className={`chip pl-chip${cancelled ? ' on' : ''}`}
            aria-pressed={cancelled}
            onClick={() => setCancelled(!cancelled)}
          >
            Canceladas {gone.length}
          </button>
        ) : null}
      </div>
      {asking ? (
        <ReasonField
          to={asking.to}
          subject={asking.key}
          onCancel={() => setAsking(null)}
          onSave={(reason) => void move(asking.key, asking.to, reason)}
        />
      ) : null}
      <div className="kb pl-kb">
        {[...COLUMNS, ...(cancelled ? (['cancelled'] as const) : [])].map((s) => {
          const list = byState(s)
          return (
            <section
              key={s}
              className={`kb-col${over === s ? ' pl-over' : ''}`}
              aria-label={TASK_STATE[s]}
              ref={cssVar('--kc', STATE_COLOR[s])}
              onDragOver={(e) => {
                e.preventDefault()
                setOver(s)
              }}
              onDragLeave={() => setOver((o) => (o === s ? null : o))}
              onDrop={(e) => drop(e, s)}
            >
              <header className="kb-head">
                <i className="kb-dot" />
                {TASK_STATE[s]}
                <span className="kb-n">{list.length}</span>
              </header>
              <div className="kb-list">
                {s === 'todo' ? <InlineAdd label="Tarefa" placeholder="Título da nova tarefa" onAdd={create} /> : null}
                {list.length > 0 ? (
                  list.map((t) => <Card key={t.key} task={t} />)
                ) : s === 'todo' ? null : (
                  <div className="kb-empty">{s === 'blocked' ? 'Nada travado.' : 'Nada aqui agora.'}</div>
                )}
              </div>
            </section>
          )
        })}
      </div>
    </>
  )
}

function Card({ task: t }: { task: TaskView }) {
  const met = t.criteria.filter((c) => c.checked).length
  return (
    <button
      type="button"
      className="kb-card click pl-card"
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', t.key)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onClick={() => openItem('quadro', t.key)}
    >
      <span className="kb-tag">{t.key}</span>
      <span className="kb-title">{t.title}</span>
      {t.criteria.length > 0 || t.blockedBy.length > 0 || t.assignee ? (
        <span className="kb-meta">
          {[
            t.criteria.length > 0 ? `${met}/${t.criteria.length} critérios` : '',
            t.blockedBy.length > 0 ? `depende de ${t.blockedBy.join(', ')}` : '',
            t.assignee ?? '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      ) : null}
    </button>
  )
}
