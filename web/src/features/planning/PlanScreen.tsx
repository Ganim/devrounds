import type { ReactNode } from 'react'
import { usePlan } from '../../data/resources.ts'
import { EmptyState } from '../../ui/index.ts'
import { PlanBoard } from './PlanBoard.tsx'
import { PlanFindings } from './PlanFindings.tsx'
import { PhaseDialog, PlanPhases } from './PlanPhases.tsx'
import { PlanTaskDialog } from './PlanTaskDialog.tsx'
import { closeItem, currentPhase, usePlanItem } from './plan-kit.tsx'
import './plan.css'

// Plano (P5-T73, P5 IA spec §5): what is planned and how far along it is, in three tabs. Fases lists the phases with
// their progress; Quadro is the kanban of a phase's tasks; Achados lists what the patrols and agents found. An item
// (`#plano/<tab>/<key>`) opens over the tab in the V2 modal, a sheet on a phone. Every write is one click and inline,
// through the same routes the CLI calls, so the server keeps the rules.

export function PlanTitle({ tab, tabs }: { tab: string; tabs: [id: string, label: string][] }) {
  const plan = usePlan()
  const phase = plan.data ? currentPhase(plan.data) : null
  return (
    <>
      <h1>Plano</h1>
      {phase ? (
        <span className="count">
          {phase.key} · {phase.progress.done}/{phase.progress.total - phase.progress.cancelled} tarefas
        </span>
      ) : null}
      <nav className="seg own-tabs" aria-label="Plano">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'on' : ''}
            aria-pressed={tab === id}
            onClick={() => {
              location.hash = `#plano/${id}`
            }}
          >
            {label}
          </button>
        ))}
      </nav>
    </>
  )
}

/** The shell still hands in the old page of the tab (`children`); the Plano screen draws its own. */
export function PlanScreen({ tab }: { tab: string; children?: ReactNode }) {
  const plan = usePlan()
  const item = usePlanItem()
  if (!plan.data)
    return plan.error ? (
      <EmptyState
        kind="error"
        title="Não consegui ler o plano"
        text="O servidor não respondeu agora."
        action={{ label: 'Tentar de novo', icon: 'rotate-cw', onClick: () => location.reload() }}
      />
    ) : (
      <div className="pl-loading" aria-busy="true">
        Lendo o plano…
      </div>
    )
  const data = plan.data
  const isPhase = tab === 'fases' && item !== null && data.phases.some((p) => p.key === item)
  return (
    <div className="pl">
      {tab === 'quadro' ? <PlanBoard plan={data} /> : tab === 'achados' ? <PlanFindings plan={data} /> : null}
      {tab === 'fases' || (tab !== 'quadro' && tab !== 'achados') ? <PlanPhases plan={data} /> : null}
      {item && isPhase ? <PhaseDialog plan={data} phaseKey={item} onClose={() => closeItem(tab)} /> : null}
      {item && !isPhase ? <PlanTaskDialog plan={data} taskKey={item} onClose={() => closeItem(tab)} /> : null}
    </div>
  )
}
