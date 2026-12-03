import { useProviders } from '../../data/resources.ts'
import { Badge, EmptyState, ListCard, Loading, Mono, Section, Stack, Text, Time } from '../../ui/index.ts'
import { providerState } from './integrations.ts'

// The tenant's hub providers (GET /api/providers, `devrounds provider list`) by engine: what each needs before its
// tools can run and how its calls went in the last 24 h. cx-env's integrations page, with the vault behind it.
export function IntegrationsPage({ selected }: { selected?: string }) {
  const providers = useProviders()
  const list = providers.data?.providers ?? []
  const engines = [...new Set(list.map((p) => p.engine))]
  return (
    <Loading data={providers.data} error={providers.error}>
      {list.length === 0 ? (
        <EmptyState
          art="plug"
          title="Nenhuma integração disponível"
          text="As integrações ligam o DevRounds ao GitHub, ao Linear, ao Slack e a outros serviços. Esta instalação não trouxe nenhuma."
        />
      ) : (
        <Stack gap="lg">
          {engines.map((engine) => (
            <Section key={engine} title={engine}>
              <Stack gap="sm" as="ul">
                {list
                  .filter((p) => p.engine === engine)
                  .map((p) => {
                    const state = providerState(p)
                    return (
                      <li key={p.provider}>
                        <ListCard
                          href={`#/integrations/${encodeURIComponent(p.provider)}`}
                          selected={p.provider === selected}
                          status={{ tone: state.tone, label: state.label }}
                          title={
                            <>
                              <Mono>{p.provider}</Mono>
                              <Text as="span" muted>{` v${p.version}`}</Text>
                            </>
                          }
                          meta={
                            <>
                              {p.tools.length} {p.tools.length === 1 ? 'tool' : 'tools'} · {p.calls24h} calls in 24 h
                              {p.errors24h > 0 ? ` · ${p.errors24h} not ok` : ''}
                              {p.lastCall ? (
                                <>
                                  {' '}
                                  · last <Time at={p.lastCall.at} />
                                </>
                              ) : null}
                            </>
                          }
                          trailing={
                            <Badge tone={state.tone} dot>
                              {state.label}
                            </Badge>
                          }
                        />
                      </li>
                    )
                  })}
              </Stack>
            </Section>
          ))}
        </Stack>
      )}
    </Loading>
  )
}
