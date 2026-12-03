import type { ReactNode } from 'react'
import { useGates, useVisual } from '../../data/resources.ts'
import { plural } from '../../ui/v2/format.ts'
import { SettingsBadge } from '../../ui/v2/settings.tsx'
import { ExecBalanco } from './ExecBalanco.tsx'
import { ExecGates } from './ExecGates.tsx'
import { ExecJobs } from './ExecJobs.tsx'
import { ExecLotes } from './ExecLotes.tsx'
import { ExecVisual } from './ExecVisual.tsx'
import './execution.css'

// Execução (P5 IA spec §5): what runs in the system and what needs a person's eye, in tabs (Gates, Visual, Lotes, Jobs,
// Balanço, Indicadores). The shell routes `#execucao/<tab>[/<item>]` (app/routes.ts EXECUTION_TABS); an item is the
// modal of a gate or a lote over its tab's cards.

const DAY_MS = 24 * 60 * 60_000

/**
 * What in Execução waits for a person: pictures to approve or reject, and gates that failed in the last 24 hours. The
 * ⋯ menu's badge on Execução counts it (app/V2Shell.tsx), and the title spells it out.
 */
export function useExecutionAttention() {
  const visual = useVisual()
  const failed = useGates(new URLSearchParams({ state: 'failed' }))
  const running = useGates(new URLSearchParams({ state: 'running' }))
  const pictures = (visual.data?.targets ?? []).reduce((n, t) => n + t.proposed.length, 0)
  const since = Date.now() - DAY_MS
  const red = (failed.data?.gates ?? []).filter((g) => Date.parse(g.finishedAt ?? g.createdAt) >= since).length
  return { pictures, red, running: running.data?.gates.length ?? 0, total: pictures + red }
}

export function ExecutionTitle({ tab, tabs }: { tab: string; tabs: [id: string, label: string][] }) {
  const a = useExecutionAttention()
  const parts = [
    a.running > 0 ? plural(a.running, 'gate rodando', 'gates rodando') : null,
    a.red > 0 ? plural(a.red, 'gate falhou em 24 h', 'gates falharam em 24 h') : null,
    a.pictures > 0 ? plural(a.pictures, 'foto aguardando', 'fotos aguardando') : null,
  ].filter(Boolean)
  return (
    <>
      <h1>Execução</h1>
      <nav className="seg own-tabs" aria-label="Execução">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={tab === id ? 'on' : ''}
            aria-pressed={tab === id}
            onClick={() => {
              location.hash = `#execucao/${id}`
            }}
          >
            {label}
          </button>
        ))}
      </nav>
      {parts.length > 0 ? <span className="ex-sum">{parts.join(' · ')}</span> : null}
    </>
  )
}

/** `children` is the Indicadores page, which lives in features/metrics (the app hands it in: a feature never imports another). */
export function ExecutionScreen(props: {
  tab: string
  item: string | null
  query: URLSearchParams
  children: ReactNode
}) {
  const { tab, item, query } = props
  switch (tab) {
    case 'visual':
      return <ExecVisual filters={query} />
    case 'lotes':
      return <ExecLotes open={item} />
    case 'jobs':
      return <ExecJobs filters={query} />
    case 'balanco':
      return <ExecBalanco />
    case 'indicadores':
      return <div className="ex">{props.children}</div>
    default:
      return <ExecGates filters={query} open={item} />
  }
}

/** The ⋯ menu's count on Execução (drawn only while the menu is open, so its reads run only then). */
export function ExecutionBadge() {
  const a = useExecutionAttention()
  if (a.total === 0) return null
  return (
    <SettingsBadge tone="bad">
      <span
        title={`${plural(a.pictures, 'foto aguardando', 'fotos aguardando')} · ${plural(a.red, 'gate falhou', 'gates falharam')} em 24 h`}
      >
        {a.total}
      </span>
    </SettingsBadge>
  )
}
