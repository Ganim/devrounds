import type { ReactNode } from 'react'

// Execução (P5 IA spec §5): what runs in the system and what needs a person's eye, in five tabs (Gates, Visual, Lotes,
// Jobs, Balanço). The shell routes `#execucao/<tab>[/<item>]` and hands the tabs in (app/routes.ts EXECUTION_TABS).
// Until P5-T74 redraws it as V2 cards with the detail in a modal, the body is the old page of the tab, with the item
// beside it; Balanço draws the old overview above the balance (decision 8).

export function ExecutionTitle({ tab, tabs }: { tab: string; tabs: [id: string, label: string][] }) {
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
    </>
  )
}

export function ExecutionScreen({ children }: { tab: string; children: ReactNode }) {
  return <>{children}</>
}
