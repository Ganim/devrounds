import { type ComponentType, useEffect, useRef, useState } from 'react'
import { setProject, useDevicePref } from '../data/prefs.ts'
import { AccountBadge, AccountSection } from '../features/account/SettingsAccount.tsx'
import { ConventionsBadge, ConventionsSection } from '../features/conventions/SettingsConventions.tsx'
import { EventsBadge, EventsSection } from '../features/history/SettingsEvents.tsx'
import { HubCallsBadge, HubCallsSection } from '../features/integrations/HubCallsPage.tsx'
import {
  IntegrationsBadge,
  IntegrationsSection,
  ProvidersBadge,
  ProvidersSection,
  SecretsBadge,
  SecretsSection,
} from '../features/integrations/SettingsConnections.tsx'
import { PatrolsBadge, PatrolsSection } from '../features/monitors/SettingsPatrols.tsx'
import { NotificationsBadge, NotificationsSection } from '../features/notifications/SettingsNotifications.tsx'
import { BudgetsBadge, BudgetsSection } from '../features/overview/SettingsBudgets.tsx'
import { ProjectSwitcher } from '../features/projects/ProjectSwitcher.tsx'
import { ProjectBadge, ProjectSection } from '../features/projects/SettingsProject.tsx'
import { QueuesBadge, QueuesSection } from '../features/queues/SettingsQueues.tsx'
import { SchedulesBadge, SchedulesSection } from '../features/schedules/SettingsSchedules.tsx'
import { SlotsBadge, SlotsSection } from '../features/slots/SettingsSlots.tsx'
import { useToast } from '../ui/index.ts'
import { type SettingsSectionProps, settingsHref } from '../ui/v2/settings.tsx'
import { V2Icon } from '../ui/v2/svg.tsx'
import '../ui/v2/settings.css'
import {
  lastSection,
  rememberSection,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
  type SettingsSectionSpec,
  sectionOf,
} from './settings-sections.ts'

// The Configurações modal (P5 IA spec §4, decisions 4-6): a native <dialog class="dlg cfg-modal"> over the screen the
// person was on. Desktop: the section list on the left, fixed, and the section on the right, the one thing that
// scrolls. Phone: a full-height sheet showing the list, a tap opens the section, "‹ Configurações" goes back. An item
// inside a section opens in place under a "‹ <section>" link, never as a second modal.

/** Each section's body and list badge: a fixed export of a fixed file, so a section's task never edits this file. */
const BODIES: Record<
  SettingsSectionId,
  { Section: ComponentType<SettingsSectionProps>; Badge: ComponentType<Record<string, never>> }
> = {
  projeto: { Section: ProjectSection, Badge: ProjectBadge },
  slots: { Section: SlotsSection, Badge: SlotsBadge },
  convencoes: { Section: ConventionsSection, Badge: ConventionsBadge },
  integracoes: { Section: IntegrationsSection, Badge: IntegrationsBadge },
  provedores: { Section: ProvidersSection, Badge: ProvidersBadge },
  segredos: { Section: SecretsSection, Badge: SecretsBadge },
  patrulhas: { Section: PatrolsSection, Badge: PatrolsBadge },
  agendamentos: { Section: SchedulesSection, Badge: SchedulesBadge },
  filas: { Section: QueuesSection, Badge: QueuesBadge },
  orcamentos: { Section: BudgetsSection, Badge: BudgetsBadge },
  notificacoes: { Section: NotificationsSection, Badge: NotificationsBadge },
  conta: { Section: AccountSection, Badge: AccountBadge },
  eventos: { Section: EventsSection, Badge: EventsBadge },
  chamadas: { Section: HubCallsSection, Badge: HubCallsBadge },
}

const WIDE = '(min-width: 900px)'
function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches)
  useEffect(() => {
    const query = matchMedia(WIDE)
    const onChange = () => setWide(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return wide
}

export type SettingsModalProps = {
  section: string | null
  item: string | null
  query: URLSearchParams
  /** The selected project's name, for the picker; sections get its key. */
  project: string
  onClose: () => void
}

export function SettingsModal({ section, item, query, project, onClose }: SettingsModalProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const wide = useWide()
  const projectKey = useDevicePref('project')
  // A bare #configuracoes (or an unknown section) opens the last section seen on a wide screen, the list on a phone.
  const shown: SettingsSectionSpec | undefined = sectionOf(section) ?? (wide ? sectionOf(lastSection()) : undefined)
  useEffect(() => {
    if (shown) rememberSection(shown.id)
  }, [shown])
  useEffect(() => {
    const dlg = ref.current
    if (dlg && !dlg.open) dlg.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className={`dlg cfg-modal${shown ? ' has-sec' : ''}`}
      aria-label="Configurações"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        // The dialog's own cancel closes it; an Esc layer under it (an open detail) stays as it is.
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <div className="cfgm">
        <div className="dlg-head cfgm-head">
          <h3>Configurações</h3>
          {shown?.perProject ? <ProjectPick project={project} /> : null}
          <button type="button" className="iconbtn" title="Fechar (Esc)" aria-label="Fechar" onClick={onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        <div className="cfgm-cols">
          <nav className="cfgm-nav" aria-label="Seções">
            {SETTINGS_GROUPS.map((group) => (
              <div key={group} className="cfgm-group">
                <div className="cfgm-k">{group}</div>
                {SETTINGS_SECTIONS.filter((s) => s.group === group).map((s) => {
                  const { Badge } = BODIES[s.id]
                  return (
                    <a
                      key={s.id}
                      href={settingsHref(s.id)}
                      className={`cfgm-item${s.id === shown?.id ? ' on' : ''}`}
                      aria-current={s.id === shown?.id ? 'page' : undefined}
                    >
                      <V2Icon name={s.icon} />
                      <span className="cfgm-label">{s.label}</span>
                      <Badge />
                      <V2Icon name="chevron" />
                    </a>
                  )
                })}
              </div>
            ))}
          </nav>
          {/* Keyed by section and item, so a new one starts at its top with its own state. */}
          {shown ? (
            <SectionColumn key={`${shown.id}/${item}`} spec={shown} item={item} query={query} project={projectKey} />
          ) : null}
        </div>
      </div>
    </dialog>
  )
}

function SectionColumn(props: {
  spec: SettingsSectionSpec
  item: string | null
  query: URLSearchParams
  project: string
}) {
  const { spec, item } = props
  const { Section } = BODIES[spec.id]
  return (
    <section className="cfgm-sec" aria-label={spec.label}>
      <div className="cfgm-scroll scroll">
        {item ? (
          <a className="cfgm-back" href={settingsHref(spec.id)}>
            <V2Icon name="back" />
            {spec.label}
          </a>
        ) : (
          <a className="cfgm-back phone-only" href="#configuracoes">
            <V2Icon name="back" />
            Configurações
          </a>
        )}
        {item ? null : (
          <header className="cfgm-sec-head">
            <h2>{spec.label}</h2>
            <p>{spec.description}</p>
          </header>
        )}
        <Section item={item} query={props.query} project={props.project} />
      </div>
    </section>
  )
}

/** The project a per-project section reads, switched in place (the same picker as the header's). */
function ProjectPick({ project }: { project: string }) {
  const toast = useToast()
  const current = useDevicePref('project')
  return (
    <ProjectSwitcher
      name={project}
      onSwitch={(to) => {
        if (to.key === current) return
        setProject(to.key)
        toast({ text: `Projeto: ${to.name}.`, tone: 'ok' })
      }}
      trigger={(open, toggle) => (
        <button type="button" className="pick" title="Trocar de projeto" aria-expanded={open} onClick={toggle}>
          {project}
          <V2Icon name="chevronDown" />
        </button>
      )}
    />
  )
}
