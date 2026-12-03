import type { TriggerFireJson } from '../../data/contract.ts'
import { useTrigger, useTriggerToggle } from '../../data/resources.ts'
import { shortId, when } from '../../lib/format.ts'
import {
  Badge,
  EmptyState,
  ErrorBox,
  KeyValues,
  ListCard,
  Loading,
  Mono,
  Section,
  Stack,
  Text,
  useNow,
} from '../../ui/index.ts'
import { CLI_HINT } from './TriggersPage.tsx'
import { TriggerToggle } from './TriggerToggle.tsx'
import {
  flowHref,
  flowRunTone,
  matchText,
  outcomeLabel,
  outcomeTone,
  pendingText,
  taskText,
  triggerStatus,
} from './triggers.ts'

/**
 * One trigger beside the list (GET /triggers/:trigger): what it matches, the flow and task it starts, throttle and
 * debounce, pause and resume, and its newest fires with their outcome, the flow run each started and the pending ones'
 * debounce state.
 */
export function TriggerPanel({ triggerKey }: { triggerKey: string }) {
  const detail = useTrigger(triggerKey)
  const action = useTriggerToggle()
  const now = useNow()
  const d = detail.data
  return (
    <Loading data={d} error={detail.error}>
      {d ? (
        <Stack>
          <Section
            title={
              <>
                {d.trigger.key}{' '}
                <Badge tone={triggerStatus(d.trigger).tone}>{d.trigger.enabled ? 'active' : 'paused'}</Badge>
              </>
            }
            meta={<Mono muted>{matchText(d.trigger)}</Mono>}
            actions={<TriggerToggle trigger={d.trigger} action={action} />}
          >
            <ErrorBox error={action.error} />
          </Section>
          <KeyValues
            label="Trigger"
            items={[
              {
                key: 'flow',
                label: 'Flow',
                value: (
                  <>
                    <a href={flowHref(d.trigger.flow)}>{d.trigger.flow}</a>
                    {d.trigger.flowVersion === null
                      ? ' (no version stored)'
                      : ` version ${d.trigger.flowVersion}, its latest`}
                  </>
                ),
              },
              { key: 'task', label: 'Task', value: taskText(d.trigger.task) },
              { key: 'throttle', label: 'Throttle', value: `${d.trigger.throttlePerH} fires per pull request an hour` },
              {
                key: 'debounce',
                label: 'Debounce',
                value: d.trigger.debounceS > 0 ? `${d.trigger.debounceS} s, the newest event wins` : 'none',
              },
              { key: 'pending', label: 'Pending', value: String(d.trigger.pending) },
              { key: 'fires', label: 'Fires in 24 h', value: String(d.trigger.fires24h) },
              { key: 'updated', label: 'Set by', value: `${d.trigger.updatedBy}, ${when(d.trigger.updatedAt)}` },
            ]}
          />
          <Text muted small>
            Its flow runs act as the member who set or resumed it last: pausing keeps that member, resuming makes it
            you. {CLI_HINT}
          </Text>
          <Section title="Recent fires" meta="Newest first; every match of an event, whatever came of it.">
            {d.fires.length === 0 ? (
              <EmptyState
                size="section"
                art="bolt"
                title="Este gatilho ainda não disparou"
                text="Cada evento do GitHub que bater com ele aparece aqui, com o que aconteceu depois."
              />
            ) : (
              <Stack gap="sm" as="ul">
                {d.fires.map((f) => (
                  <li key={f.id}>
                    <FireRow fire={f} flow={d.trigger.flow} now={now} />
                  </li>
                ))}
              </Stack>
            )}
          </Section>
        </Stack>
      ) : null}
    </Loading>
  )
}

function FireRow({ fire, flow, now }: { fire: TriggerFireJson; flow: string; now: number }) {
  const waiting = pendingText(fire, now)
  const event = fire.delivery.action ? `${fire.delivery.event}.${fire.delivery.action}` : fire.delivery.event
  return (
    <ListCard
      wrap
      status={{ tone: outcomeTone(fire.outcome), live: fire.outcome === 'pending', label: outcomeLabel(fire.outcome) }}
      title={
        <>
          <Mono>{fire.subject}</Mono> <Badge tone={outcomeTone(fire.outcome)}>{outcomeLabel(fire.outcome)}</Badge>
          {fire.errorCode ? (
            <Badge tone="danger" mono>
              {fire.errorCode}
            </Badge>
          ) : null}
        </>
      }
      meta={
        <>
          {when(fire.at)} · {event}
          {fire.task ? (
            <>
              {' · '}
              <a href={`#/board/${encodeURIComponent(fire.task)}`}>{fire.task}</a>
            </>
          ) : null}
          {fire.flowRun ? (
            <>
              {' · run '}
              <a href={flowHref(flow, fire.flowRun.id)}>
                <Mono>{shortId(fire.flowRun.id)}</Mono>
              </a>{' '}
              v{fire.flowRun.version} <Badge tone={flowRunTone(fire.flowRun.state)}>{fire.flowRun.state}</Badge>
            </>
          ) : null}
          {waiting ? ` · ${waiting}` : ''}
        </>
      }
    />
  )
}
