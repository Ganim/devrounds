import { useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import type { Remote } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import { taskTone } from '../../lib/tones.ts'
import { EmptyState, ListCard, Loading, Mono, Segmented, Stack, Text } from '../../ui/index.ts'

const OPEN = ['todo', 'in_progress', 'blocked']
const FILTERS = [
  { value: 'open' as const, label: 'open' },
  { value: 'closed' as const, label: 'done or cancelled' },
  { value: 'all' as const, label: 'all' },
]

// Findings are the tasks `task open-finding` makes (planning/findings.ts): unphased, keyed F-NNNN, carrying the source
// key of what found them. A T- work task of an issue has a source key too, so the key prefix tells them apart. They
// come with the plan, so this page needs no route of its own. Open ones first, then by key.
export function FindingsPage({ plan }: { plan: Remote<PlanView> }) {
  const [filter, setFilter] = useState<'open' | 'closed' | 'all'>('open')
  const findings = (plan.data?.unphased ?? []).filter((t) => t.sourceKey !== null && t.key.startsWith('F-'))
  const shown = findings
    .filter((t) => filter === 'all' || OPEN.includes(t.state) === (filter === 'open'))
    .sort((a, b) => Number(OPEN.includes(b.state)) - Number(OPEN.includes(a.state)) || a.key.localeCompare(b.key))
  return (
    <Stack>
      <div>
        <Segmented label="Findings" options={FILTERS} value={filter} onChange={setFilter} />
      </div>
      <Loading data={plan.data} error={plan.error}>
        {shown.length === 0 ? (
          findings.length === 0 ? (
            <EmptyState
              art="radar"
              title="Nenhum achado ainda"
              text="O que as rondas e os agentes encontram pelo caminho vira um achado aqui, pronto para virar tarefa."
              action={{ label: 'Ver rondas', icon: 'search', href: '#/monitors' }}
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
          <Stack gap="sm" as="ul">
            {shown.map((t) => (
              <li key={t.key}>
                <FindingCard task={t} />
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Stack>
  )
}

function FindingCard({ task: t }: { task: TaskView }) {
  const done = t.criteria.filter((c) => c.checked).length
  return (
    <ListCard
      status={{ tone: taskTone(t.state), live: t.state === 'in_progress', label: t.state }}
      title={
        <>
          <Mono>{t.key}</Mono> {t.title}
        </>
      }
      meta={
        <>
          {t.state.replace('_', ' ')} · source <Mono muted>{t.sourceKey}</Mono>
          {t.assignee ? ` · ${t.assignee}` : ''}
          {t.startedAt ? ` · started ${when(t.startedAt)}` : ''}
          {t.criteria.length > 0 ? ` · ${done}/${t.criteria.length} criteria` : ''}
          {t.description ? (
            <Text as="span" muted>
              {` · ${t.description.split('\n')[0]}`}
            </Text>
          ) : null}
        </>
      }
      progress={t.criteria.length > 0 ? { value: done / t.criteria.length } : undefined}
    />
  )
}
