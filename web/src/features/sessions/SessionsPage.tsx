import { type ReactNode, useEffect, useState } from 'react'
import type { SessionJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useMemberPref, useSessionAction, useSessions } from '../../data/resources.ts'
import { formatUsd } from '../../lib/format.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  ListCard,
  Loading,
  Menu,
  type MenuItem,
  Mono,
  Section,
  Segmented,
  SortableList,
  Stack,
  Text,
  Time,
  Toggle,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { OpenSessionDialog } from './OpenSessionDialog.tsx'
import {
  EMPTY_LAYOUT,
  groupSessions,
  isOpen,
  lastReportText,
  moveToSection,
  renamed,
  reorderLayout,
  type SessionFilter,
  type SessionLayout,
  type SessionNames,
  type SessionSection,
  sessionRows,
  sessionTitle,
  stateOf,
} from './sessions.ts'
import './sessions.css'

const FILTERS: { value: SessionFilter; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'ended', label: 'Ended' },
  { value: 'all', label: 'All' },
]

const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}

type Naming = { kind: 'session'; id: string; current: string } | { kind: 'section'; section: SessionSection | null }

// The project's terminal sessions (GET /sessions, `devrounds session list`): cx-env's Terminais list. Each card shows
// the state the agent last reported through its hooks, what it last said, its task's stage and progress, what it
// spent and how many instructions wait for it; children sit under their parent. The member names sessions, drags them
// into order, groups them into sections (a routine section opens its sessions again together) and dismisses ended
// ones; that arrangement is the member's (prefs `sessions.names`, `sessions.layout`). The rows notify as `run`, so
// the list follows the agents live. `askTask` (the query's `ask`, the task panel's "Ask an agent", P5-T33) opens the
// dialog on that task. `intent` (`?new=section|terminal`) is the V2 title row's "Nova seção" / "Novo terminal".
export function SessionsPage({ selected, askTask, intent }: { selected?: string; askTask?: string; intent?: string }) {
  const sessions = useSessions()
  const names = useMemberPref<SessionNames>('sessions.names', {})
  const layout = useMemberPref<SessionLayout>('sessions.layout', EMPTY_LAYOUT)
  const action = useSessionAction()
  const toast = useToast()
  const [filter, setFilter] = useState<SessionFilter>('open')
  const [opening, setOpening] = useState(false)
  const [naming, setNaming] = useState<Naming | null>(null)
  // The session a new section from its card's menu takes with it.
  const [carrying, setCarrying] = useState<string | null>(null)
  // The button opens its dialog once; dropping the query lets the same button open it again later.
  useEffect(() => {
    if (intent !== 'section' && intent !== 'terminal') return
    if (intent === 'terminal') setOpening(true)
    else setNaming({ kind: 'section', section: null })
    location.hash = '#terminals'
  }, [intent])
  const all = sessions.data?.sessions ?? []
  const groups = groupSessions(sessionRows(all, filter), layout.value)
  const shown = groups.reduce((n, g) => n + g.rows.length, 0)
  const children = (id: string) => all.filter((s) => s.parent === id).length

  const saveLayout = async (next: SessionLayout) => {
    try {
      await layout.set(next)
    } catch (err) {
      toast({ text: `Not saved: ${errorText(err)}`, tone: 'danger' })
    }
  }
  const run = async (verb: 'again' | 'reopen', ids: string[]) => {
    let done = 0
    for (const id of ids) {
      try {
        await action.run({ id, verb })
        done++
      } catch (err) {
        toast({ text: errorText(err), tone: 'danger' })
      }
    }
    if (done > 0) {
      const what = verb === 'again' ? 'opened again' : 'reopened'
      toast({ text: `${done} ${done === 1 ? 'session' : 'sessions'} ${what}.`, tone: 'ok' })
    }
  }

  const menuFor = (s: SessionJson): MenuItem[] => [
    { key: 'rename', label: 'Rename', icon: 'pencil' },
    ...layout.value.sections.map((section) => ({
      key: `section:${section.id}`,
      label: `Move to ${section.name}`,
      icon: 'list-ordered' as const,
    })),
    ...(layout.value.sections.some((section) => section.sessions.includes(s.id))
      ? [{ key: 'section:', label: 'Out of its section', icon: 'undo-2' as const }]
      : []),
    { key: 'new-section', label: 'Move to a new section', icon: 'plus' },
    { key: 'again', label: 'Open again (same inputs)', icon: 'rotate-cw' },
    ...(isOpen(s)
      ? []
      : [
          { key: 'reopen', label: 'Reopen', icon: 'play' as const },
          { key: 'dismiss', label: 'Dismiss from the list', icon: 'x' as const },
        ]),
  ]
  const onMenu = (s: SessionJson, key: string) => {
    if (key === 'rename') setNaming({ kind: 'session', id: s.id, current: names.value[s.id] ?? '' })
    else if (key === 'new-section') setNaming({ kind: 'section', section: null })
    else if (key.startsWith('section:')) void saveLayout(moveToSection(layout.value, s.id, key.slice(8) || null))
    else if (key === 'again' || key === 'reopen') void run(key, [s.id])
    else if (key === 'dismiss')
      void saveLayout({ ...layout.value, dismissed: [...layout.value.dismissed.filter((x) => x !== s.id), s.id] })
  }

  const card = (s: SessionJson, child: boolean, grip: ReactNode) => {
    const state = stateOf(s.state)
    const report = lastReportText(s)
    const kids = children(s.id)
    return (
      <ListCard
        grip={child ? undefined : grip}
        href={`#/sessions/${s.id}`}
        selected={s.id === selected}
        status={{ tone: state.tone, live: s.state === 'working', label: state.label }}
        progress={s.progress ? { value: s.progress.done / s.progress.total } : undefined}
        title={
          <>
            {sessionTitle(s, names.value)}
            {s.task && names.value[s.id] === undefined ? <Text as="span" muted>{` ${s.jobType}`}</Text> : null}
          </>
        }
        meta={
          <>
            {state.label}
            {report ? ` · ${report}` : ''}
            {s.taskState ? ` · task ${s.taskState.replace('_', ' ')}` : ''}
            {s.progress ? ` · ${s.progress.done}/${s.progress.total}` : ''}
            {s.costUsd !== null ? ` · ${formatUsd(s.costUsd)}` : ''}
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
            <Menu
              label={`Actions for ${sessionTitle(s, names.value)}`}
              items={menuFor(s)}
              onSelect={(key) => {
                if (key === 'new-section') setCarrying(s.id)
                onMenu(s, key)
              }}
            />
          </>
        }
      />
    )
  }

  return (
    <Stack gap="lg">
      <Toolbar label="Sessions">
        <Segmented label="Show" options={FILTERS} value={filter} onChange={setFilter} />
        <Button icon="plus" onClick={() => setNaming({ kind: 'section', section: null })}>
          Section
        </Button>
        <Button variant="primary" icon="plus" onClick={() => setOpening(true)}>
          Open session
        </Button>
      </Toolbar>
      <Loading data={sessions.data} error={sessions.error}>
        {shown === 0 && groups.length === 0 ? (
          <EmptyState title={all.length === 0 ? 'No sessions yet.' : 'No session here.'} icon="square-terminal">
            A session is an agent running in a terminal on one of your machines. Open one here or with{' '}
            <Mono>devrounds session open &lt;jobType&gt; --cwd &lt;path&gt;</Mono>.
          </EmptyState>
        ) : (
          groups.map((group) => {
            const tops = group.rows.filter((r) => !r.child).map((r) => r.session)
            const kidsOf = (id: string) => group.rows.filter((r) => r.child && r.session.parent === id)
            const section = group.section
            return (
              <Section
                key={section?.id ?? 'rest'}
                title={
                  section ? (
                    <>
                      {section.name} {section.routine ? <Badge tone="info">routine</Badge> : null}
                    </>
                  ) : groups.length > 1 ? (
                    'Other sessions'
                  ) : (
                    `${group.rows.length} ${group.rows.length === 1 ? 'session' : 'sessions'}`
                  )
                }
                actions={
                  section ? (
                    <>
                      {section.routine ? (
                        <Button
                          size="sm"
                          icon="play"
                          disabled={section.sessions.length === 0 || action.pending}
                          title="Open a fresh session with each one's inputs"
                          onClick={() => void run('again', section.sessions)}
                        >
                          Open routine
                        </Button>
                      ) : null}
                      <Menu
                        label={`Section ${section.name}`}
                        items={[
                          { key: 'rename', label: 'Rename or change', icon: 'pencil' },
                          { key: 'remove', label: 'Remove the section', icon: 'trash-2', danger: true },
                        ]}
                        onSelect={(key) => {
                          if (key === 'rename') setNaming({ kind: 'section', section })
                          else
                            void saveLayout({
                              ...layout.value,
                              sections: layout.value.sections.filter((x) => x.id !== section.id),
                            })
                        }}
                      />
                    </>
                  ) : undefined
                }
              >
                {tops.length === 0 ? (
                  <Text muted small>
                    None of its sessions is in this view.
                  </Text>
                ) : (
                  <SortableList
                    items={tops}
                    keyOf={(s) => s.id}
                    label={section ? `Sessions in ${section.name}` : 'Sessions'}
                    onReorder={(next) =>
                      void saveLayout(
                        reorderLayout(
                          layout.value,
                          next.map((s) => s.id),
                        ),
                      )
                    }
                    renderItem={(s, grip) => (
                      <Stack gap="sm">
                        {card(s, false, grip)}
                        {kidsOf(s.id).map((k) => (
                          <div key={k.session.id} className="session-child">
                            {card(k.session, true, null)}
                          </div>
                        ))}
                      </Stack>
                    )}
                  />
                )}
              </Section>
            )
          })
        )}
        {layout.value.dismissed.length > 0 && filter !== 'open' ? (
          <Button size="sm" variant="ghost" onClick={() => void saveLayout({ ...layout.value, dismissed: [] })}>
            Bring back {layout.value.dismissed.length} dismissed
          </Button>
        ) : null}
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
      {naming ? (
        <NameDialog
          naming={naming}
          onClose={() => {
            setNaming(null)
            setCarrying(null)
          }}
          onSave={async (name, routine) => {
            if (naming.kind === 'session') {
              try {
                await names.set(renamed(names.value, naming.id, name))
              } catch (err) {
                toast({ text: `Not renamed: ${errorText(err)}`, tone: 'danger' })
              }
            } else if (naming.section) {
              const id = naming.section.id
              await saveLayout({
                ...layout.value,
                sections: layout.value.sections.map((x) => (x.id === id ? { ...x, name, routine } : x)),
              })
            } else {
              const section: SessionSection = { id: crypto.randomUUID(), name, sessions: [], routine }
              const added = { ...layout.value, sections: [...layout.value.sections, section] }
              await saveLayout(carrying ? moveToSection(added, carrying, section.id) : added)
            }
            setNaming(null)
            setCarrying(null)
          }}
        />
      ) : null}
    </Stack>
  )
}

// Names a session (blank: back to its default title) or a section, and marks a section as a routine.
function NameDialog({
  naming,
  onClose,
  onSave,
}: {
  naming: Naming
  onClose: () => void
  onSave: (name: string, routine: boolean) => Promise<void>
}) {
  const section = naming.kind === 'section'
  const [name, setName] = useState(naming.kind === 'session' ? naming.current : (naming.section?.name ?? ''))
  const [routine, setRoutine] = useState(naming.kind === 'section' ? (naming.section?.routine ?? false) : false)
  const blankSection = section && name.trim() === ''
  return (
    <Dialog
      open
      onClose={onClose}
      title={section ? (naming.section ? 'Change section' : 'New section') : 'Rename session'}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={blankSection} onClick={() => void onSave(name.trim(), routine)}>
            Save
          </Button>
        </>
      }
    >
      <Stack gap="md">
        <Field label="Name" hint={section ? undefined : 'Leave it blank to show the task or directory again.'}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
            />
          )}
        </Field>
        {section ? (
          <Toggle label="Routine: open its sessions again together" checked={routine} onChange={setRoutine} />
        ) : null}
      </Stack>
    </Dialog>
  )
}
