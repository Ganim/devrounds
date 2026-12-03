import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'

// Configurações › Slots de trabalho (P5 IA spec §4): the V2's prepared slots, built by P5-T63. Until then the
// worktrees DevRounds already knows are one click away in Slots.

export function SlotsSection(_: SettingsSectionProps) {
  return (
    <EmptyState
      size="section"
      art="branch"
      title="Nenhum slot preparado ainda"
      text="Um slot é uma worktree já instalada, pronta para uma tarefa começar sem esperar. As worktrees de hoje estão em Slots."
      action={{ label: 'Ver as worktrees', href: '#slots' }}
    />
  )
}

export function SlotsBadge() {
  return null
}
