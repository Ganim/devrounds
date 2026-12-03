import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'

// Configurações › Orçamentos dos agentes (P5 IA spec §4, decision 8). P5-T71 moves the budgets out of the overview;
// until then they are drawn in Execução › Balanço, one click away.

export function BudgetsSection(_: SettingsSectionProps) {
  return (
    <EmptyState
      size="section"
      art="stack"
      title="Os orçamentos ainda estão em Execução"
      text="Por enquanto, quanto cada agente gastou e o que espera liberação aparece em Execução, na aba Balanço."
      action={{ label: 'Abrir Balanço', href: '#execucao/balanco' }}
    />
  )
}

export function BudgetsBadge() {
  return null
}
