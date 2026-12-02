import { useTriggers, useTriggerToggle } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import {
  Badge,
  Button,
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
  useToast,
} from '../../ui/index.ts'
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
  const toast = useToast()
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
      <Text muted>A trigger starts a flow when the code host sends a matching event. {CLI_HINT}</Text>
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
          <EmptyState title={all.length === 0 ? 'No triggers yet.' : 'No triggers match.'} icon="hash">
            {all.length === 0 ? CLI_HINT : 'Clear a filter to see the others.'}
          </EmptyState>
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
                  trailing={
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={t.enabled ? 'pause' : 'play'}
                      disabled={action.pending}
                      onClick={() =>
                        action.toggle(t).then(
                          (saved) =>
                            toast({ text: `${saved.key} ${saved.enabled ? 'resumed' : 'paused'}.`, tone: 'ok' }),
                          () => {},
                        )
                      }
                    >
                      {t.enabled ? 'Pause' : 'Resume'}
                    </Button>
                  }
                />
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Stack>
  )
}
