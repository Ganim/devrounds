import { useProjects, useSecrets, useSessionDefaults } from '../../data/resources.ts'
import { plural } from '../../ui/v2/format.ts'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { SettingsStack } from '../../ui/v2/settings-rows.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { type AgentLogin, agentLoginOf } from './agent-login.ts'
import { LaunchFields, useForgetLaunch } from './LaunchSettings.tsx'

const LOGIN_LABEL: Record<AgentLogin, string> = {
  'api-key': 'chave de API',
  account: 'conta pessoal',
  machine: 'máquina',
  conflict: 'conflito: dois logins no mesmo escopo',
}

// Configurações › Projeto (P5 IA spec §4, P5-T68): what "Novo terminal" opens in one click in the project the header
// points at, as fields that save on change, and what the project is. The modal's header switches the project.

export function ProjectSection({ project }: SettingsSectionProps) {
  const defaults = useSessionDefaults()
  const projects = useProjects().data?.projects ?? []
  const forget = useForgetLaunch()
  const saved = defaults.data?.defaults ?? null
  const last = defaults.data?.launch ?? null
  const shown = projects.find((p) => p.key === project)
  const login = agentLoginOf(useSecrets().data ?? [], project)
  const state = saved ? 'Definido' : last ? 'Repete o último' : 'Sem terminal ainda'
  return (
    <SettingsStack>
      <article className="slcard glass" aria-label="Novo terminal">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">Novo terminal</div>
            <div className="sl-sub">O que abre num clique, sem perguntar nada antes.</div>
          </div>
          <span className="int-st">
            <span className={`dot ${saved ? 'live' : ''}`} />
            {state}
          </span>
        </div>
        {!saved && last ? (
          <div className="sl-note">
            Ainda sem padrão salvo: o Novo terminal repete o terminal mais recente deste projeto, mostrado abaixo. Mudar
            qualquer campo salva o padrão.
          </div>
        ) : null}
        {!saved && !last ? (
          <div className="sl-note">
            Este projeto ainda não abriu nenhum terminal. Escolha o agente e a pasta e o Novo terminal já abre assim.
          </div>
        ) : null}
        <LaunchFields />
        <div className="sl-foot">
          <a className="btn ink sm" href="#terminals">
            <V2Icon name="terminal" />
            Ir para Terminais
          </a>
          {saved ? (
            <button type="button" className="btn sm" disabled={forget.pending} onClick={() => void forget.forget()}>
              Voltar a repetir o último
            </button>
          ) : null}
        </div>
      </article>
      <article className="slcard glass" aria-label="Este projeto">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">{shown?.name ?? project}</div>
            <div className="sl-sub">
              Chave <span className="mono">{project}</span>
            </div>
          </div>
          <span className="int-st">
            <span className={`dot ${shown && shown.online > 0 ? 'live' : ''}`} />
            {shown && shown.online > 0
              ? plural(shown.online, 'terminal no ar', 'terminais no ar')
              : 'Nenhum terminal no ar'}
          </span>
        </div>
        {shown ? (
          <dl className="sl-kv">
            <dt>Esperando você</dt>
            <dd className={shown.waiting > 0 ? 't-warn' : undefined}>
              {shown.waiting > 0 ? plural(shown.waiting, 'terminal', 'terminais') : 'nenhum'}
            </dd>
            <dt>Execuções rodando</dt>
            <dd>{shown.running > 0 ? shown.running : 'nenhuma'}</dd>
            <dt>Login do agente</dt>
            <dd className={login === 'conflict' ? 't-warn' : undefined}>{LOGIN_LABEL[login]}</dd>
          </dl>
        ) : null}
      </article>
    </SettingsStack>
  )
}

/** "padrão" until the project has a saved setting, so the list shows which projects still repeat the last terminal. */
export function ProjectBadge() {
  const defaults = useSessionDefaults()
  if (!defaults.data || defaults.data.defaults) return null
  return <SettingsBadge tone="warn">sem padrão</SettingsBadge>
}
