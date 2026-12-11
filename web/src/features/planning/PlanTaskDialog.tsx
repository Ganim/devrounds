import { useState } from 'react'
import type { CriterionView, PlanView, TaskView } from '../../data/contract.ts'
import { DEFAULT_FLOW, useStartDelivery } from '../../data/delivery.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { useEvents, useRuns, useTaskFlowRuns, useTaskSessions } from '../../data/resources.ts'
import { lastReportText } from '../../lib/sessions.ts'
import { useToast } from '../../ui/index.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { ago } from '../../ui/v2/format.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { DepGraph, taskGraph } from './DepGraph.tsx'
import {
  allTasks,
  evidenceOf,
  findTask,
  InlineAdd,
  PlanDialog,
  refusalText,
  STATE_COLOR,
  TASK_STATE,
  type TaskState,
} from './plan-kit.tsx'
import { TaskChanges } from './TaskChanges.tsx'

const STATES: TaskState[] = ['todo', 'in_progress', 'blocked', 'done', 'cancelled']
// A session's and a run's state as the V2 dot and words (cx-env's terminal card).
const SESSION_STATE: Record<string, { dot: string; label: string }> = {
  working: { dot: 'live', label: 'trabalhando' },
  waiting_input: { dot: 'warn', label: 'aguardando' },
  question: { dot: 'bad', label: 'com pergunta' },
  stalled: { dot: 'bad', label: 'travada' },
  parked: { dot: '', label: 'estacionada' },
  ended: { dot: '', label: 'encerrada' },
}
const RUN_DOT: Record<string, string> = { running: 'live', finished: 'ok', failed: 'bad', orphaned: 'bad' }
const RUN_WORD: Record<string, string> = {
  queued: 'na fila',
  offered: 'na fila',
  admitted: 'começando',
  running: 'rodando',
  finished: 'terminou',
  failed: 'falhou',
  stopped: 'parada',
  orphaned: 'perdida',
  skipped: 'pulada',
}

/**
 * A task (or finding) over the Plano screen: state in one click, title edited in place, criteria checked with evidence
 * typed inline, criteria and dependencies added inline, and what happened on it. The server keeps every rule (open
 * criteria block "Feita", blocking and cancelling need a reason); a refusal comes back as a toast in its own words.
 */
export function PlanTaskDialog({ plan, taskKey, onClose }: { plan: PlanView; taskKey: string; onClose: () => void }) {
  const found = findTask(plan, taskKey)
  if (!found)
    return (
      <PlanDialog title={taskKey} onClose={onClose}>
        <div className="pl-none">Esta tarefa não está no plano deste projeto.</div>
      </PlanDialog>
    )
  return <TaskBody plan={plan} task={found.task} phase={found.phase} onClose={onClose} />
}

function TaskBody({
  plan,
  task,
  phase,
  onClose,
}: {
  plan: PlanView
  task: TaskView
  phase: string | null
  onClose: () => void
}) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [renaming, setRenaming] = useState(false)
  // A move the server refused for want of a reason (DR104): the reason field opens under the states.
  const [asking, setAsking] = useState<TaskState | null>(null)
  const met = task.criteria.filter((c) => c.checked).length

  const attempt = async (run: () => Promise<unknown>, ok?: string) => {
    try {
      await run()
      if (ok) toast({ text: ok, tone: 'ok' })
    } catch (err) {
      toast({ text: refusalText(err), tone: 'danger' })
      throw err
    }
  }
  const move = async (to: TaskState, reason?: string) => {
    if (to === task.state) return
    try {
      await writes.transition.write({ task: task.key, to, reason })
      setAsking(null)
      toast({ text: `${task.key}: ${TASK_STATE[to]}`, tone: 'ok' })
    } catch (err) {
      if ((err as ApiError).code === 'DR104' && reason === undefined) setAsking(to)
      else toast({ text: refusalText(err), tone: 'danger' })
    }
  }

  return (
    <PlanDialog
      onClose={onClose}
      title={
        <>
          <span className="pl-key">{task.key}</span>{' '}
          {renaming ? (
            <TitleField
              initial={task.title}
              onDone={(title) => {
                setRenaming(false)
                if (title && title !== task.title)
                  void attempt(
                    () => writes.rename.write({ task: task.key, title, reason: 'Renomeada no Plano' }),
                    'Título salvo',
                  ).catch(() => {})
              }}
            />
          ) : (
            <button
              type="button"
              className="pl-title-btn"
              title="Clique para renomear"
              onClick={() => setRenaming(true)}
            >
              {task.title}
              <V2Icon name="pencil" />
            </button>
          )}
        </>
      }
      sub={
        <>
          {phase ? (
            <a href={`#plano/fases/${encodeURIComponent(phase)}`}>{phase}</a>
          ) : task.sourceKey ? (
            'Achado'
          ) : (
            'Sem fase'
          )}
          {task.assignee ? ` · ${task.assignee}` : ''}
          {task.startedAt ? ` · começou há ${ago(task.startedAt)}` : ''}
          {task.finishedAt ? ` · terminou há ${ago(task.finishedAt)}` : ''}
        </>
      }
    >
      <fieldset className="pl-states pl-set" aria-label="Estado">
        {STATES.map((s) => (
          <button
            key={s}
            type="button"
            className={`pl-state${task.state === s ? ' on' : ''}`}
            aria-pressed={task.state === s}
            ref={cssVar('--kc', STATE_COLOR[s])}
            onClick={() => void move(s)}
          >
            <i className="kb-dot" />
            {TASK_STATE[s]}
          </button>
        ))}
      </fieldset>
      {task.state !== 'done' && task.state !== 'cancelled' ? <PlayTask taskKey={task.key} /> : null}
      {asking ? (
        <ReasonField
          to={asking}
          onCancel={() => setAsking(null)}
          onSave={(reason) => {
            void move(asking, reason)
          }}
        />
      ) : null}

      {task.description ? <p className="pl-desc">{task.description}</p> : null}
      {task.sourceKey ? (
        <div className="pl-src">
          Origem <span className="mono">{task.sourceKey}</span>
        </div>
      ) : null}

      <section className="pl-sec" aria-label="Critérios">
        <h4>
          Critérios <span className="kb-n">{task.criteria.length > 0 ? `${met}/${task.criteria.length}` : '0'}</span>
        </h4>
        <ul className="pl-crit">
          {task.criteria.map((c) => (
            <Criterion
              key={c.position}
              c={c}
              onCheck={(text) =>
                attempt(
                  () => writes.check.write({ task: task.key, position: c.position, evidence: evidenceOf(text) }),
                  `Critério ${c.position} cumprido`,
                )
              }
            />
          ))}
        </ul>
        <InlineAdd
          label="Critério"
          placeholder="O que precisa estar verdade para a tarefa estar feita"
          onAdd={(text) =>
            attempt(() => writes.addCriterion.write({ task: task.key, text }), 'Critério adicionado').catch(() => {})
          }
        />
      </section>

      <Dependencies plan={plan} task={task} attempt={attempt} />

      {task.links.length > 0 ? (
        <section className="pl-sec" aria-label="Links">
          <h4>Links</h4>
          <ul className="pl-links">
            {task.links.map((l) => (
              <li key={`${l.kind}:${l.ref}`}>
                <span className="chip">{l.kind}</span>{' '}
                {/^https?:\/\//.test(l.ref) ? (
                  <a href={l.ref} target="_blank" rel="noreferrer">
                    {l.title ?? l.ref}
                  </a>
                ) : (
                  <span className="mono">{l.title ?? l.ref}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <TaskChanges taskKey={task.key} />

      <Activity taskKey={task.key} />
    </PlanDialog>
  )
}

// ▶ of the Tarefas panel (cx-env linearPlayTask) on the Plano's task: shown while no run is live on it, so a task no
// run ever picked up can be started from where it was planned.
function PlayTask({ taskKey }: { taskKey: string }) {
  const runs = useTaskFlowRuns(taskKey)
  const delivery = useStartDelivery(taskKey)
  const toast = useToast()
  if (!runs.data || runs.data.some((r) => r.state === 'running')) return null
  return (
    <button
      type="button"
      className="btn sm cta"
      title={`Executar ${taskKey}: inicia o fluxo ${DEFAULT_FLOW} nesta task`}
      disabled={delivery.pending}
      onClick={() =>
        void delivery
          .start()
          .then(() => toast({ text: `${taskKey} em execução.`, tone: 'ok' }))
          .catch((err) => toast({ text: `Executar: ${refusalText(err)}`, tone: 'danger' }))
      }
    >
      <V2Icon name="play" />
      Executar
    </button>
  )
}

function TitleField({ initial, onDone }: { initial: string; onDone: (title: string) => void }) {
  const [value, setValue] = useState(initial)
  return (
    <form
      className="pl-title-form"
      onSubmit={(e) => {
        e.preventDefault()
        onDone(value.trim())
      }}
    >
      <input
        ref={(el) => el?.focus()}
        aria-label="Título"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => onDone(value.trim())}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            onDone(initial)
          }
        }}
      />
    </form>
  )
}

export function ReasonField(props: {
  to: TaskState
  subject?: string
  onCancel: () => void
  onSave: (r: string) => void
}) {
  const { to, onCancel, onSave } = props
  const [value, setValue] = useState('')
  return (
    <form
      className="pl-reason banner warn"
      onSubmit={(e) => {
        e.preventDefault()
        if (value.trim()) onSave(value.trim())
      }}
    >
      <label>
        Por que mover {props.subject ? `${props.subject} ` : ''}para {TASK_STATE[to].toLowerCase()}?
        <input
          ref={(el) => el?.focus()}
          value={value}
          placeholder="Fica registrado no histórico"
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onCancel()
            }
          }}
        />
      </label>
      <button type="submit" className="btn sm cta" disabled={value.trim() === ''}>
        Mover
      </button>
      <button type="button" className="btn sm" onClick={onCancel}>
        Cancelar
      </button>
    </form>
  )
}

export function Criterion({ c, onCheck }: { c: CriterionView; onCheck: (evidence: string) => Promise<unknown> }) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  return (
    <li className={`pl-cr${c.checked ? ' ok' : ''}`}>
      <span className={`dot ${c.checked ? 'ok' : ''}`} />
      <div className="pl-cr-main">
        <div className="pl-cr-text">{c.text}</div>
        {c.checked ? (
          <div className="pl-cr-ev">
            <span className="mono">{c.evidence}</span>
            {c.checkedBy ? ` · ${c.checkedBy}` : ''}
            {c.checkedAt ? ` · há ${ago(c.checkedAt)}` : ''}
          </div>
        ) : open ? (
          <form
            className="pl-addform"
            onSubmit={(e) => {
              e.preventDefault()
              if (!value.trim()) return
              void onCheck(value).then(
                () => setOpen(false),
                () => {},
              )
            }}
          >
            <input
              ref={(el) => el?.focus()}
              value={value}
              aria-label={`Evidência do critério ${c.position}`}
              placeholder="Evidência: commit, link do gate ou PR, ou uma nota"
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setOpen(false)
                }
              }}
            />
            <button type="submit" className="btn sm cta" disabled={value.trim() === ''}>
              Cumprir
            </button>
          </form>
        ) : null}
      </div>
      {!c.checked && !open ? (
        <button type="button" className="btn sm" onClick={() => setOpen(true)}>
          <V2Icon name="tick" />
          Cumprir
        </button>
      ) : null}
    </li>
  )
}

function Dependencies({
  plan,
  task,
  attempt,
}: {
  plan: PlanView
  task: TaskView
  attempt: (run: () => Promise<unknown>, ok?: string) => Promise<void>
}) {
  const writes = usePlanWrites()
  const byKey = new Map(allTasks(plan).map((t) => [t.task.key, t.task]))
  const blocks = allTasks(plan).filter((t) => t.task.blockedBy.includes(task.key))
  const graph = taskGraph(
    task,
    byKey,
    blocks.map((b) => b.task),
  )
  return (
    <section className="pl-sec" aria-label="Dependências">
      <DepGraph {...graph} label={`O que ${task.key} espera e o que segura`} />
      <h4>Depende de</h4>
      {task.blockedBy.length > 0 ? (
        <ul className="pl-deps">
          {task.blockedBy.map((k) => {
            const b = byKey.get(k)
            return (
              <li key={k} className="chip" ref={cssVar('--kc', STATE_COLOR[b?.state ?? 'todo'])}>
                <i className="kb-dot" />
                <a href={`#plano/quadro/${encodeURIComponent(k)}`} title={b?.title}>
                  {k}
                </a>
                <button
                  type="button"
                  className="pl-x"
                  aria-label={`Tirar a dependência de ${k}`}
                  onClick={() =>
                    void attempt(
                      () => writes.removeDependency.write({ task: task.key, blockedByKey: k }),
                      `Não depende mais de ${k}`,
                    ).catch(() => {})
                  }
                >
                  <V2Icon name="close" />
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      <InlineAdd
        label="Dependência"
        placeholder="Chave da tarefa que precisa terminar antes (ex.: P5-T67)"
        onAdd={(key) =>
          attempt(
            () => writes.addDependency.write({ task: task.key, blockedByKey: key.toUpperCase() }),
            `Agora depende de ${key.toUpperCase()}`,
          ).catch(() => {})
        }
      />
      {blocks.length > 0 ? (
        <div className="pl-blocks">
          Segura{' '}
          {blocks.map((b, i) => (
            <span key={b.task.key}>
              {i > 0 ? ', ' : ''}
              <a href={`#plano/quadro/${encodeURIComponent(b.task.key)}`}>{b.task.key}</a>
            </span>
          ))}
        </div>
      ) : null}
    </section>
  )
}

// What happened on the task: the agents' sessions, its runs and its events, newest first, in one list.
function Activity({ taskKey }: { taskKey: string }) {
  const sessions = useTaskSessions(taskKey)
  const runs = useRuns(new URLSearchParams({ task: taskKey, limit: '10' }))
  const events = useEvents(new URLSearchParams({ taskKey, order: 'desc', limit: '30' }))
  const rows = [
    ...(sessions.data?.sessions ?? []).map((s) => {
      const st = SESSION_STATE[s.state] ?? { dot: '', label: s.state }
      const report = lastReportText(s)
      return {
        id: `s${s.id}`,
        at: s.stateAt,
        dot: st.dot,
        title: `Sessão ${s.jobType}`,
        sub: [st.label, s.run.machine, report].filter(Boolean).join(' · '),
        href: `#terminal/${s.id}`,
      }
    }),
    ...(runs.data?.runs ?? []).map((r) => ({
      id: `r${r.id}`,
      at: r.queuedAt,
      dot: RUN_DOT[r.state] ?? '',
      title: `Execução ${r.jobType}`,
      sub: RUN_WORD[r.state] ?? r.state,
      href: `#/runs/${r.id}`,
    })),
    ...(events.data ?? []).map((e) => ({
      id: `e${e.id}`,
      at: e.at,
      dot: '',
      title: e.kind,
      sub: [e.actor, e.reason].filter(Boolean).join(' · '),
      href: null,
    })),
  ].sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? ''))
  return (
    <section className="pl-sec" aria-label="Histórico">
      <h4>Histórico</h4>
      {rows.length === 0 ? (
        <div className="pl-none">Nada aconteceu nesta tarefa ainda.</div>
      ) : (
        <div className="rows">
          {rows.slice(0, 40).map((r) => {
            const body = (
              <>
                <span className={`dot ${r.dot}`} />
                <div className="rt-main">
                  <div className="rt-ttl">{r.title}</div>
                  <div className="rt-sub">{r.sub}</div>
                </div>
                <span className="pl-when">{r.at ? `há ${ago(r.at)}` : ''}</span>
              </>
            )
            return r.href ? (
              <a key={r.id} className="rtask click" href={r.href}>
                {body}
              </a>
            ) : (
              <div key={r.id} className="rtask">
                {body}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
