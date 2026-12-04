import { useState } from 'react'
import type { PhaseView, PlanView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { ago } from '../../ui/v2/format.ts'
import { DepGraph, phaseGraph } from './DepGraph.tsx'
import { Criterion } from './PlanTaskDialog.tsx'
import {
  evidenceOf,
  InlineAdd,
  nextTaskKey,
  OPEN_STATES,
  openItem,
  PlanBar,
  PlanDialog,
  refusalText,
  STATE_COLOR,
  TASK_STATE,
} from './plan-kit.tsx'

const live = (p: PhaseView) => p.progress.total - p.progress.cancelled

/** Fases: one glass card per phase, in roadmap order, with its bar, open criteria and what it waits on. */
export function PlanPhases({ plan }: { plan: PlanView }) {
  if (plan.phases.length === 0)
    return (
      <EmptyState
        art="board"
        title="Nenhuma fase planejada"
        text="As fases organizam o roadmap do projeto. Quando o plano for importado ou criado, elas aparecem aqui com o progresso de cada uma."
      />
    )
  const delivered = new Set(plan.phases.filter((p) => p.state === 'delivered').map((p) => p.key))
  return (
    <div className="pl-phases">
      {plan.phases.map((p) => {
        const openCriteria = p.criteria.filter((c) => !c.checked).length
        const waiting = p.blockedBy.filter((k) => !delivered.has(k))
        const blocks = plan.phases.filter((o) => o.blockedBy.includes(p.key)).map((o) => o.key)
        const pct = live(p) > 0 ? Math.round((p.progress.done / live(p)) * 100) : 0
        return (
          <button
            key={p.key}
            type="button"
            className={`pl-phase glass${p.state === 'delivered' ? ' done' : ''}`}
            onClick={() => openItem('fases', p.key)}
          >
            <div className="pl-ph-top">
              <span className="pl-key">{p.key}</span>
              <span className="pl-ph-title">{p.title}</span>
              {p.state === 'delivered' ? (
                <span className="chip ok">Entregue{p.deliveredAt ? ` há ${ago(p.deliveredAt)}` : ''}</span>
              ) : waiting.length > 0 ? (
                <span className="chip">Aguardando {waiting.join(', ')}</span>
              ) : p.progress.inProgress > 0 ? (
                <span className="chip">
                  <span className="dot live" />
                  Em andamento
                </span>
              ) : null}
            </div>
            {p.goal ? <div className="pl-ph-goal">{p.goal}</div> : null}
            <PlanBar progress={p.progress} />
            <div className="pl-ph-meta">
              <b>
                {p.progress.done}/{live(p)}
              </b>{' '}
              tarefas · {pct}%{p.progress.inProgress > 0 ? ` · ${p.progress.inProgress} em andamento` : ''}
              {p.progress.blocked > 0
                ? ` · ${p.progress.blocked} ${p.progress.blocked === 1 ? 'bloqueada' : 'bloqueadas'}`
                : ''}
              {openCriteria > 0
                ? ` · ${openCriteria} ${openCriteria === 1 ? 'critério aberto' : 'critérios abertos'}`
                : ''}
              {blocks.length > 0 ? ` · segura ${blocks.join(', ')}` : ''}
            </div>
          </button>
        )
      })}
      {plan.unphased.length > 0 ? (
        <a className="pl-unphased" href="#plano/achados">
          {plan.unphased.length} {plan.unphased.length === 1 ? 'tarefa sem fase' : 'tarefas sem fase'} (achados e
          tarefas avulsas)
        </a>
      ) : null}
    </div>
  )
}

/**
 * A phase over Fases: its goal, its own criteria (checked here too), its tasks by state with "+ Tarefa" inline (the
 * next key of the phase, P5-T76 after P5-T75), and the phases it waits on.
 */
export function PhaseDialog({ plan, phaseKey, onClose }: { plan: PlanView; phaseKey: string; onClose: () => void }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [showClosed, setShowClosed] = useState(false)
  const phase = plan.phases.find((p) => p.key === phaseKey)
  if (!phase) return null
  const open = phase.tasks.filter((t) => OPEN_STATES.includes(t.state))
  const closed = phase.tasks.filter((t) => !OPEN_STATES.includes(t.state))
  const shown = showClosed ? [...open, ...closed] : open
  const graph = phaseGraph(shown, phase.tasks)

  // The key is computed from the plan; when another writer took it a moment ago (DR101), the next one is tried.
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
    <PlanDialog
      onClose={onClose}
      title={
        <>
          <span className="pl-key">{phase.key}</span> {phase.title}
        </>
      }
      sub={
        <>
          {phase.progress.done}/{live(phase)} tarefas feitas
          {phase.blockedBy.length > 0 ? ` · depende de ${phase.blockedBy.join(', ')}` : ''}
          {phase.state === 'delivered' && phase.deliveredBy ? ` · entregue por ${phase.deliveredBy}` : ''}
        </>
      }
    >
      <PlanBar progress={phase.progress} />
      {phase.goal ? <p className="pl-desc">{phase.goal}</p> : null}

      {phase.criteria.length > 0 ? (
        <section className="pl-sec" aria-label="Critérios da fase">
          <h4>
            Critérios da fase{' '}
            <span className="kb-n">
              {phase.criteria.filter((c) => c.checked).length}/{phase.criteria.length}
            </span>
          </h4>
          <ul className="pl-crit">
            {phase.criteria.map((c) => (
              <Criterion
                key={c.position}
                c={c}
                onCheck={(text) =>
                  writes.checkPhase.write({ phase: phase.key, position: c.position, evidence: evidenceOf(text) }).then(
                    () => toast({ text: `Critério ${c.position} da fase cumprido`, tone: 'ok' }),
                    (err) => {
                      toast({ text: refusalText(err), tone: 'danger' })
                      throw err
                    },
                  )
                }
              />
            ))}
          </ul>
        </section>
      ) : null}

      {graph.edges.length > 0 ? (
        <section className="pl-sec" aria-label="Dependências da fase">
          <h4>
            Dependências <span className="kb-n">{graph.edges.length}</span>
          </h4>
          <DepGraph {...graph} label={`Dependências entre as tarefas de ${phase.key}`} />
        </section>
      ) : null}

      <section className="pl-sec" aria-label="Tarefas da fase">
        <h4>
          Tarefas <span className="kb-n">{open.length} abertas</span>
          {closed.length > 0 ? (
            <button type="button" className="pl-linkbtn" onClick={() => setShowClosed(!showClosed)}>
              {showClosed ? 'Esconder feitas' : `Mostrar ${closed.length} feitas ou canceladas`}
            </button>
          ) : null}
        </h4>
        <InlineAdd label="Tarefa" placeholder={`Título da ${nextTaskKey(plan, phase.key)}`} onAdd={create} />
        {shown.length === 0 ? (
          <div className="pl-none">Nenhuma tarefa aberta nesta fase.</div>
        ) : (
          <div className="rows">
            {shown.map((t) => {
              const met = t.criteria.filter((c) => c.checked).length
              return (
                <a
                  key={t.key}
                  className="rtask click"
                  href={`#plano/quadro/${encodeURIComponent(t.key)}`}
                  ref={cssVar('--kc', STATE_COLOR[t.state])}
                >
                  <i className="kb-dot" />
                  <div className="rt-main">
                    <div className="rt-ttl">
                      <span className="mono">{t.key}</span> <span className="rt-name">{t.title}</span>
                    </div>
                    <div className="rt-sub">
                      {TASK_STATE[t.state]}
                      {t.criteria.length > 0 ? ` · ${met}/${t.criteria.length} critérios` : ''}
                      {t.blockedBy.length > 0 ? ` · depende de ${t.blockedBy.join(', ')}` : ''}
                    </div>
                  </div>
                </a>
              )
            })}
          </div>
        )}
      </section>
    </PlanDialog>
  )
}
