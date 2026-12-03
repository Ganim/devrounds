import { useState } from 'react'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { LaunchSettings } from './LaunchSettings.tsx'

// Configurações › Projeto (P5 IA spec §4): what "Novo terminal" opens in one click. P5-T68 turns it into fields that
// save on change; for now the button opens the defaults dialog.

export function ProjectSection(_: SettingsSectionProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <EmptyState
        size="section"
        art="terminal"
        title="Novo terminal num clique"
        text="O primeiro terminal deste projeto define o padrão: agente, modelo, máquina e pasta. Ajuste quando quiser outro."
        action={{ label: 'Ajustar o padrão', onClick: () => setOpen(true) }}
      />
      <LaunchSettings open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function ProjectBadge() {
  return null
}
