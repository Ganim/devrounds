import type { V2IconName } from '../ui/v2/icons.ts'

/**
 * The Configurações modal's sections (P5 IA spec §4), in list order. A section is opened by `#configuracoes/<id>`, and
 * an item inside it (a secret, a provider, a patrol) by `#configuracoes/<id>/<item>`: the frame draws the drill-in's
 * "‹ <label>" back link, the section draws the item.
 *
 * This file is plain data so routes.test.ts can read it under node. The body of each section is bound once in
 * SettingsModal.tsx (`BODIES`) to a fixed export of a fixed file in its feature, so the task that builds a section
 * edits only that file and never this registry or the modal:
 *
 * ```tsx
 * // features/integrations/SettingsConnections.tsx (P5-T69)
 * export function SecretsSection({ item, query }: SettingsSectionProps) {
 *   if (item) return <SecretDetail id={item} />              // #configuracoes/segredos/<id>
 *   return <div className="slg">…cards…</div>                // the frame already drew the h2 and the description
 * }
 * export function SecretsBadge() {
 *   const n = useVault().data?.missing ?? 0
 *   return n > 0 ? <SettingsBadge tone="bad">{`${n} faltando`}</SettingsBadge> : null
 * }
 * ```
 *
 * A section gets `SettingsSectionProps` (ui/v2/settings.tsx) and renders inside the right column, which is the only
 * thing that scrolls. Bodies load eagerly: esbuild keeps CSS to one file per entry, so a lazy chunk could not bring a
 * feature's stylesheet (web/build.ts).
 */
export type SettingsGroup = 'Projeto' | 'Conexões' | 'Automação' | 'Você' | 'Registros'

export type SettingsSectionId =
  | 'projeto'
  | 'slots'
  | 'convencoes'
  | 'integracoes'
  | 'provedores'
  | 'segredos'
  | 'patrulhas'
  | 'agendamentos'
  | 'filas'
  | 'orcamentos'
  | 'notificacoes'
  | 'conta'
  | 'eventos'
  | 'chamadas'

export type SettingsSectionSpec = {
  id: SettingsSectionId
  label: string
  group: SettingsGroup
  icon: V2IconName
  /** One sentence under the section's title: what a person changes here, in plain Portuguese. */
  description: string
  /** The header's project picker applies to it (P5 IA spec §4). */
  perProject?: boolean
}

export const SETTINGS_SECTIONS: SettingsSectionSpec[] = [
  {
    id: 'projeto',
    label: 'Projeto',
    group: 'Projeto',
    icon: 'terminal',
    perProject: true,
    description: 'O que o botão Novo terminal abre num clique neste projeto.',
  },
  {
    id: 'slots',
    label: 'Slots de trabalho',
    group: 'Projeto',
    icon: 'slots',
    perProject: true,
    // cx-env V2's own sentence for the section (page-v2.html @7d69dd2 settingsScreen).
    description:
      'Worktrees já preparadas (install, build, migrations e banco modelo) para começar uma task sem esperar. Cada slot tem a própria lane do devlanes: escolha o perfil e as unidades, suba quando quiser e entregue para uma task quando o trabalho começar.',
  },
  {
    id: 'convencoes',
    label: 'Convenções',
    group: 'Projeto',
    icon: 'list',
    perProject: true,
    description: 'As regras que os agentes seguem neste projeto e as versões esperando aprovação.',
  },
  {
    id: 'integracoes',
    label: 'Integrações',
    group: 'Conexões',
    icon: 'integrations',
    description: 'As contas que o DevRounds usa por você: Slack, Google, GitHub, Linear e as outras.',
  },
  {
    id: 'provedores',
    label: 'Provedores do hub',
    group: 'Conexões',
    icon: 'globe',
    description: 'O que cada máquina alcança pelo hub, o que falta configurar e as chamadas do último dia.',
  },
  {
    id: 'segredos',
    label: 'Segredos',
    group: 'Conexões',
    icon: 'pin',
    description: 'Chaves e tokens guardados no cofre. Nenhum valor aparece aqui, só quem pode usar e quando foi usado.',
  },
  {
    id: 'patrulhas',
    label: 'Patrulhas',
    group: 'Automação',
    icon: 'monitor',
    perProject: true,
    description: 'O que vigiar, descrito em português; cada patrulha roda sozinha e abre achados.',
  },
  {
    id: 'agendamentos',
    label: 'Agendamentos',
    group: 'Automação',
    icon: 'steps',
    perProject: true,
    description: 'Trabalhos que se repetem: quando rodam, pausar e rodar agora.',
  },
  {
    id: 'filas',
    label: 'Filas e capacidade',
    group: 'Automação',
    icon: 'queue',
    description: 'Quantos trabalhos rodam ao mesmo tempo em cada fila e qual vem primeiro.',
  },
  {
    id: 'orcamentos',
    label: 'Orçamentos',
    group: 'Automação',
    icon: 'metrics',
    description: 'Quanto cada agente pode gastar e o que está parado esperando liberação.',
  },
  {
    id: 'notificacoes',
    label: 'Notificações',
    group: 'Você',
    icon: 'alert',
    description: 'O que chega como notificação neste navegador.',
  },
  {
    id: 'conta',
    label: 'Conta e acesso',
    group: 'Você',
    icon: 'star',
    description: 'Quem você é aqui, seus tokens e quem mais tem acesso.',
  },
  {
    id: 'eventos',
    label: 'Eventos',
    group: 'Registros',
    icon: 'trace',
    perProject: true,
    description: 'O que mudou neste projeto, de quem fez e quando: os 200 eventos mais recentes.',
  },
  {
    id: 'chamadas',
    label: 'Chamadas do hub',
    group: 'Registros',
    icon: 'send',
    description: 'Cada chamada que um agente fez pelo hub, com as recusadas e as que falharam.',
  },
]

export const SETTINGS_GROUPS: SettingsGroup[] = ['Projeto', 'Conexões', 'Automação', 'Você', 'Registros']

export const sectionOf = (id: string | null): SettingsSectionSpec | undefined =>
  SETTINGS_SECTIONS.find((s) => s.id === id)

/** The section a bare `#configuracoes` opens on a wide screen: the last one seen on this device. */
const LAST_KEY = 'devrounds.settings-section'
export function lastSection(): SettingsSectionId {
  try {
    const saved = localStorage.getItem(LAST_KEY)
    return sectionOf(saved)?.id ?? 'projeto'
  } catch {
    return 'projeto'
  }
}
export function rememberSection(id: SettingsSectionId): void {
  try {
    localStorage.setItem(LAST_KEY, id)
  } catch {
    // Private mode: the modal opens on Projeto next time.
  }
}
