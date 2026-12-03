import type { ReactNode } from 'react'

// Plano (P5 IA spec §5): what is planned and how far along it is, in three tabs (Fases, Quadro, Achados). The shell
// routes `#plano/<tab>[/<item>]` and hands the tabs in (app/routes.ts PLAN_TABS). Until P5-T73 redraws it as V2 cards
// with the detail in a modal, the body is the old page of the tab, with the item beside it.

export function PlanTitle({ tab, tabs }: { tab: string; tabs: [id: string, label: string][] }) {
  return (
    <>
      <h1>Plano</h1>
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

export function PlanScreen({ children }: { tab: string; children: ReactNode }) {
  return <>{children}</>
}
