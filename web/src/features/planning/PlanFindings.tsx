import { useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { ago } from '../../ui/v2/format.ts'
import { ReasonField } from './PlanTaskDialog.tsx'
import { InlineAdd, isFinding, OPEN_STATES, openItem, refusalText, STATE_COLOR, TASK_STATE } from './plan-kit.tsx'

type Filter = 'open' | 'closed' | 'all'
const FILTERS: [Filter, string][] = [
  ['open', 'Abertos'],
  ['closed', 'Resolvidos'],
  ['all', 'Todos'],
]

// Where a finding came from, in words: a patrol, a gate, a run, a hub issue or a person on this screen.
function sourceOf(key: string): string {
  const kind = key.split(':', 1)[0]
  const words: Record<string, string> = {
    manual: 'aberto no Plano',
    monitor: 'patrulha',
    patrol: 'patrulha',
    gate: 'gate',
    run: 'execução',
    sentry: 'Sentry',
    github: 'GitHub',
    linear: 'Linear',
  }
  return words[kind] ?? key
}

/**
 * Achados: what the patrols, gates and agents found (planning/findings.ts, F- tasks with a source key), open first.
 * "+ Achado" opens one by hand in one line; a card starts the work or discards it (with the reason inline) in one
 * click, and opens the finding in the task modal.
 */
export function PlanFindings({ plan }: { plan: PlanView }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [filter, setFilter] = useState<Filter>('open')
  const [discarding, setDiscarding] = useState<string | null>(null)
  const findings = plan.unphased.filter(isFinding)
  const shown = findings
    .filter((t) => filter === 'all' || OPEN_STATES.includes(t.state) === (filter === 'open'))
    .sort(
      (a, b) =>
        Number(OPEN_STATES.includes(b.state)) - Number(OPEN_STATES.includes(a.state)) || b.key.localeCompare(a.key),
    )
  const openCount = findings.filter((t) => OPEN_STATES.includes(t.state)).length

  const move = async (t: TaskView, to: TaskView['state'], reason?: string) => {
    try {
      await writes.transition.write({ task: t.key, to, reason })
      setDiscarding(null)
      toast({ text: `${t.key}: ${TASK_STATE[to]}`, tone: 'ok' })
    } catch (err) {
      if ((err as ApiError).code === 'DR104' && reason === undefined) setDiscarding(t.key)
      else toast({ text: refusalText(err), tone: 'danger' })
    }
  }
  const open = async (title: string) => {
    try {
      await writes.openFinding.write({ sourceKey: `manual:${Date.now().toString(36)}`, title })
      toast({ text: 'Achado aberto', tone: 'ok' })
      setFilter('open')
    } catch (err) {
      toast({ text: refusalText(err), tone: 'danger' })
    }
  }

  return (
    <div className="pl-findings">
      <div className="pl-bar-row">
        <fieldset className="seg pl-set" aria-label="Achados">
          {FILTERS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={filter === id ? 'on' : ''}
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {label}
              {id === 'open' && openCount > 0 ? ` ${openCount}` : ''}
            </button>
          ))}
        </fieldset>
        <InlineAdd label="Achado" placeholder="O que foi encontrado, numa linha" onAdd={open} />
      </div>
      {shown.length === 0 ? (
        findings.length === 0 ? (
          <EmptyState
            art="radar"
            title="Nenhum achado ainda"
            text="O que as patrulhas, os gates e os agentes encontram pelo caminho vira um achado aqui, pronto para virar trabalho."
            action={{ label: 'Ver patrulhas', icon: 'search', href: '#configuracoes/patrulhas' }}
          />
        ) : filter === 'open' ? (
          <EmptyState
            art="check"
            title="Nenhum achado em aberto"
            text="Tudo o que foi encontrado já foi resolvido ou descartado."
            secondary={{ label: 'Ver todos', onClick: () => setFilter('all') }}
          />
        ) : (
          <EmptyState
            kind="filtered"
            title="Nenhum achado neste filtro"
            action={{ label: 'Ver todos', onClick: () => setFilter('all') }}
          />
        )
      ) : (
        <ul className="pl-flist">
          {shown.map((t) => {
            const met = t.criteria.filter((c) => c.checked).length
            const isOpen = OPEN_STATES.includes(t.state)
            return (
              <li key={t.key} className="pl-find glass" ref={cssVar('--kc', STATE_COLOR[t.state])}>
                <button type="button" className="pl-find-main" onClick={() => openItem('achados', t.key)}>
                  <span className="pl-find-top">
                    <i className="kb-dot" />
                    <span className="pl-key">{t.key}</span>
                    <span className="pl-find-title">{t.title}</span>
                  </span>
                  <span className="pl-find-meta">
                    {TASK_STATE[t.state]} · {sourceOf(t.sourceKey ?? '')}
                    {t.startedAt ? ` · começou há ${ago(t.startedAt)}` : ''}
                    {t.criteria.length > 0 ? ` · ${met}/${t.criteria.length} critérios` : ''}
                    {t.description ? ` · ${t.description.split('\n')[0]}` : ''}
                  </span>
                </button>
                {isOpen ? (
                  <span className="pl-find-act">
                    {t.state !== 'in_progress' ? (
                      <button type="button" className="btn sm" onClick={() => void move(t, 'in_progress')}>
                        Começar
                      </button>
                    ) : null}
                    <button type="button" className="btn sm" onClick={() => void move(t, 'cancelled')}>
                      Descartar
                    </button>
                  </span>
                ) : null}
                {discarding === t.key ? (
                  <ReasonField
                    to="cancelled"
                    subject={t.key}
                    onCancel={() => setDiscarding(null)}
                    onSave={(reason) => void move(t, 'cancelled', reason)}
                  />
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
