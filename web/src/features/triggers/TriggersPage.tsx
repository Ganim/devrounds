import { useTriggers, useTriggerToggle } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import {
  Badge,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Segmented,
  Select,
  Stack,
  Text,
  Toolbar,
} from '../../ui/index.ts'
import { TriggerToggle } from './TriggerToggle.tsx'
import { eventOf, matchesFilters, matchText, outcomeLabel, outcomeTone, STATES, triggerStatus } from './triggers.ts'

export const CLI_HINT =
  '`devrounds trigger set <file.yaml>` creates or replaces one; `devrounds trigger list` lists them.'

/**
 * Webhook triggers (GET /triggers, parity row 38): which code host events start which flow, with their use in the last
 * day, the fires waiting for their debounce, and pause and resume. Creating and editing one stays with `devrounds
 * trigger set`, which takes the whole document (P5-T13). The filters live in the hash (#/triggers?state=paused), so the
 * list beside an open trigger (#/triggers/<key>) keeps them.
 */
export function TriggersPage({ filters, selected }: { filters: URLSearchParams; selected?: string }) {
  const triggers = useTriggers()
  const action = useTriggerToggle()
  const state = STATES.find((s) => s.value === filters.get('state'))?.value ?? 'all'
  const event = filters.get('event') ?? ''
  const q = filters.get('q') ?? ''
  const all = triggers.data?.triggers ?? []
  const rows = all.filter((t) => matchesFilters(t, state, event, q))
  const events = [...new Set([...all.map(eventOf), ...(event ? [event] : [])])].sort()
  const kept = filters.size > 0 ? `?${filters}` : ''
  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/triggers${next.size > 0 ? `?${next}` : ''}`
  }
  return (
    <Stack>
      {/* With no trigger yet the empty state below explains the screen; the CLI hint is for people who already use them. */}
      {all.length > 0 ? (
        <Text muted>A trigger starts a flow when the code host sends a matching event. {CLI_HINT}</Text>
      ) : null}
      <Toolbar label="Trigger filters">
        <Segmented
          label="State"
          options={[...STATES]}
          value={state}
          onChange={(next) => filter('state', next === 'all' ? '' : next)}
        />
        <Field label="Event">
          {({ id }) => (
            <Select
              id={id}
              value={event}
              onChange={(e) => filter('event', e.target.value)}
              options={[{ value: '', label: 'All events' }, ...events.map((e) => ({ value: e, label: e }))]}
            />
          )}
        </Field>
        <Field label="Find">
          {({ id }) => (
            <Input
              id={id}
              type="search"
              key={q}
              defaultValue={q}
              placeholder="key, flow, field"
              spellCheck={false}
              onKeyDown={(e) => e.key === 'Enter' && filter('q', e.currentTarget.value.trim())}
              onBlur={(e) => filter('q', e.currentTarget.value.trim())}
            />
          )}
        </Field>
      </Toolbar>
      <ErrorBox error={action.error} />
      <Loading data={triggers.data} error={triggers.error}>
        {rows.length === 0 ? (
          all.length === 0 ? (
            <EmptyState
              art="bolt"
              title="Nenhum gatilho ainda"
              text="Um gatilho começa um flow sozinho quando algo acontece no GitHub, como um pull request aberto ou um comentário."
              action={{ label: 'Ver flows', icon: 'workflow', href: '#/flows' }}
            />
          ) : (
            <EmptyState
              kind="filtered"
              title="Nenhum gatilho com esses filtros"
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/triggers' }}
            />
          )
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((t) => (
              <li key={t.key}>
                <ListCard
                  href={`#/triggers/${encodeURIComponent(t.key)}${kept}`}
                  selected={t.key === selected}
                  status={triggerStatus(t)}
                  title={
                    <>
                      {t.key} <Badge tone={t.enabled ? 'ok' : 'idle'}>{t.enabled ? 'active' : 'paused'}</Badge>
                      {t.pending > 0 ? (
                        <>
                          {' '}
                          <Badge tone="info">{t.pending} pending</Badge>
                        </>
                      ) : null}
                    </>
                  }
                  meta={
                    <>
                      <Mono muted>{matchText(t)}</Mono> · flow {t.flow}
                      {t.flowVersion === null ? '' : ` v${t.flowVersion}`}
                      {t.debounceS > 0 ? ` · debounce ${t.debounceS} s` : ''} · {t.fires24h}{' '}
                      {t.fires24h === 1 ? 'fire' : 'fires'} in 24 h
                      {t.lastFire ? (
                        <>
                          {` · last ${when(t.lastFire.at)} `}
                          <Badge tone={outcomeTone(t.lastFire.outcome)}>{outcomeLabel(t.lastFire.outcome)}</Badge>
                        </>
                      ) : (
                        <Text as="span" muted>
                          {' · never fired'}
                        </Text>
                      )}
                    </>
                  }
                  trailing={<TriggerToggle trigger={t} action={action} variant="ghost" />}
                />
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Stack>
  )
}
