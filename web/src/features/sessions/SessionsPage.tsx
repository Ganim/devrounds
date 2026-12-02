import { useState } from 'react'
import { useSessions } from '../../data/resources.ts'
import {
  Badge,
  Button,
  EmptyState,
  ListCard,
  Loading,
  Mono,
  Section,
  Segmented,
  Stack,
  Text,
  Time,
  Toolbar,
} from '../../ui/index.ts'
import { OpenSessionDialog } from './OpenSessionDialog.tsx'
import { lastReportText, type SessionFilter, sessionRows, sessionTitle, stateOf } from './sessions.ts'
import './sessions.css'

const FILTERS: { value: SessionFilter; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'ended', label: 'Ended' },
  { value: 'all', label: 'All' },
]

// The project's terminal sessions (GET /sessions, `devrounds session list`): cx-env's Terminais list. Each card shows
// the state the agent last reported through its hooks, what it last said and how many instructions wait for it;
// children sit under their parent. The rows notify as `run`, so the list follows the agents live. `askTask` (the
// query's `ask`, the task panel's "Ask an agent", P5-T33) opens the dialog on that task.
export function SessionsPage({ selected, askTask }: { selected?: string; askTask?: string }) {
  const sessions = useSessions()
  const [filter, setFilter] = useState<SessionFilter>('open')
  const [opening, setOpening] = useState(false)
  const all = sessions.data?.sessions ?? []
  const rows = sessionRows(all, filter)
  const children = (id: string) => all.filter((s) => s.parent === id).length
  return (
    <Stack gap="lg">
      <Toolbar label="Sessions">
        <Segmented label="Show" options={FILTERS} value={filter} onChange={setFilter} />
        <Button variant="primary" icon="plus" onClick={() => setOpening(true)}>
          Open session
        </Button>
      </Toolbar>
      <Loading data={sessions.data} error={sessions.error}>
        {rows.length === 0 ? (
          <EmptyState title={all.length === 0 ? 'No sessions yet.' : 'No session here.'} icon="square-terminal">
            A session is an agent running in a terminal on one of your machines. Open one here or with{' '}
            <Mono>devrounds session open &lt;jobType&gt; --cwd &lt;path&gt;</Mono>.
          </EmptyState>
        ) : (
          <Section title={`${rows.length} ${rows.length === 1 ? 'session' : 'sessions'}`}>
            <Stack gap="sm" as="ul">
              {rows.map(({ session: s, child }) => {
                const state = stateOf(s.state)
                const report = lastReportText(s)
                const kids = children(s.id)
                return (
                  <li key={s.id} className={child ? 'session-child' : undefined}>
                    <ListCard
                      href={`#/sessions/${s.id}`}
                      selected={s.id === selected}
                      status={{ tone: state.tone, live: s.state === 'working', label: state.label }}
                      title={
                        <>
                          {sessionTitle(s)}
                          {s.task ? <Text as="span" muted>{` ${s.jobType}`}</Text> : null}
                        </>
                      }
                      meta={
                        <>
                          {state.label}
                          {report ? ` · ${report}` : ''}
                          {s.run.machine ? ` · ${s.run.machine}` : ''} · <Time at={s.stateAt} />
                        </>
                      }
                      trailing={
                        <>
                          {s.pending > 0 ? (
                            <Badge tone="info" title="Instructions not delivered yet">
                              {s.pending} waiting
                            </Badge>
                          ) : null}
                          {kids > 0 ? <Badge>{`${kids} ${kids === 1 ? 'child' : 'children'}`}</Badge> : null}
                        </>
                      }
                    />
                  </li>
                )
              })}
            </Stack>
          </Section>
        )}
      </Loading>
      {/* Keyed by the task asked for, so a second "Ask an agent" from another task starts with that task. */}
      <OpenSessionDialog
        key={askTask ?? ''}
        open={opening || askTask !== undefined}
        task={askTask}
        onClose={() => {
          setOpening(false)
          if (askTask !== undefined) location.hash = '#/sessions'
        }}
      />
    </Stack>
  )
}
