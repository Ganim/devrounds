import { signOut } from '../../data/resources.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'

// Configurações › Conta e acesso (P5 IA spec §4). P5-T68 adds who you are, your tokens and the members; for now the
// section signs out, in one click.

export function AccountSection(_: SettingsSectionProps) {
  return (
    <EmptyState
      size="section"
      art="shield"
      title="Sua conta"
      text="Seus tokens e quem mais tem acesso vão aparecer aqui."
      action={{ label: 'Sair', onClick: () => void signOut().finally(() => location.reload()) }}
    />
  )
}

export function AccountBadge() {
  return null
}
