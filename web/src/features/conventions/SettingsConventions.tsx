import { useConventions } from '../../data/resources.ts'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { ConventionsPage } from './ConventionsPage.tsx'

// Configurações › Projeto › Convenções (P5 IA spec §4, P5-T72): the project's rules, the filter in the hash's query.

export function ConventionsSection({ query }: SettingsSectionProps) {
  return <ConventionsPage query={query} />
}

/** "1 proposta" while a version waits for a person's decision; nothing otherwise. */
export function ConventionsBadge() {
  const summary = useConventions()
  return summary.data?.proposal ? <SettingsBadge tone="warn">1 proposta</SettingsBadge> : null
}
