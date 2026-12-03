import { useProviders } from '../../data/resources.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { dotOf, engineLabel, providerState } from './integrations.ts'
import './v2-integrations.css'

// Configurações › Provedores do hub (P5 IA spec §4): every provider the agents call through the hub, grouped by what it
// does, with what it still lacks and how its calls went in 24 h. The ones that need something come first in each
// group; a row opens the provider in place (`#configuracoes/provedores/<id>`).
// `selected` is what the old `#/integrations` route passed; the list opens a provider in place instead.
export function IntegrationsPage(_: { selected?: string } = {}) {
  const providers = useProviders()
  const list = providers.data?.providers ?? []
  if (providers.error)
    return (
      <EmptyState
        size="section"
        kind="error"
        title="Não deu para ler os provedores"
        text="O servidor não respondeu. Tente de novo em instantes."
        action={{ label: 'Tentar de novo', icon: 'rotate-cw', onClick: () => location.reload() }}
      />
    )
  if (!providers.data) return <div className="cxn-loading">Lendo os provedores…</div>
  if (list.length === 0)
    return (
      <EmptyState
        size="section"
        art="plug"
        title="Nenhum provedor instalado"
        text="Os provedores ligam os agentes ao GitHub, ao Linear, ao Sentry e a outros serviços. Esta instalação não trouxe nenhum."
        action={{ label: 'Ver integrações', href: settingsHref('integracoes') }}
      />
    )
  const pending = list.filter((p) => providerState(p).tone !== 'ok').length
  const engines = [...new Set(list.map((p) => p.engine))].sort((a, b) =>
    engineLabel(a).localeCompare(engineLabel(b), 'pt-BR'),
  )
  return (
    <div className="cxn">
      <div className="cxn-bar">
        <span className="cxn-count">
          {plural(list.length, 'provedor', 'provedores')}
          {pending > 0 ? ` · ${pending} precisa${pending === 1 ? '' : 'm'} de atenção` : ' · todos prontos'}
        </span>
      </div>
      {engines.map((engine) => (
        <section key={engine} className="cxn-sec">
          <div className="cxn-k">{engineLabel(engine)}</div>
          <ul className="cxn-list">
            {list
              .filter((p) => p.engine === engine)
              .sort((a, b) => Number(providerState(a).tone === 'ok') - Number(providerState(b).tone === 'ok'))
              .map((p) => {
                const state = providerState(p)
                return (
                  <li key={p.provider}>
                    <a className="cxn-row glass" href={settingsHref('provedores', p.provider)}>
                      <span className="cxn-ico">
                        <V2Icon name="tool" />
                      </span>
                      <span className="cxn-main">
                        <span className="cxn-name">{p.provider}</span>
                        <span className="cxn-meta">
                          {plural(p.tools.length, 'ferramenta', 'ferramentas')} ·{' '}
                          {plural(p.calls24h, 'chamada', 'chamadas')} em 24 h
                          {p.errors24h > 0 ? ` · ${p.errors24h} sem sucesso` : ''}
                          {p.lastCall ? ` · última há ${ago(p.lastCall.at)}` : ''}
                        </span>
                      </span>
                      <span className="cxn-side">
                        <span className="int-st">
                          <span className={`dot ${dotOf(state.tone)}`} />
                          {state.label}
                        </span>
                        <V2Icon name="chevron" />
                      </span>
                    </a>
                  </li>
                )
              })}
          </ul>
        </section>
      ))}
    </div>
  )
}
