import { useEnvironments } from '../../data/resources.ts'
import { formatBytes } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import { Badge, EmptyState, ListCard, Loading, Mono, Section, Stack, Text, Time } from '../../ui/index.ts'
import { byMachine, laneTone } from './worktrees.ts'

// The worktrees a project's runs and gates used, per machine (GET /environments): cx-env's slots grid and worktrees
// tab in one list, since a DevRounds lane is the environment of one worktree. Live ones first, then by last activity.
export function EnvironmentsPage({ selected }: { selected?: string }) {
  const environments = useEnvironments()
  const groups = byMachine(environments.data?.worktrees ?? [])
  return (
    <Loading data={environments.data} error={environments.error}>
      {groups.length === 0 ? (
        <EmptyState
          art="branch"
          title="Nenhum ambiente ainda"
          text="Cada worktree em que um terminal, uma execução ou um gate do projeto roda aparece aqui, com o que está no ar nela."
          action={{ label: 'Ir para Terminais', icon: 'square-terminal', href: '#/sessions' }}
          secondary={{ label: 'Ver worktrees das máquinas', href: '#/system' }}
        />
      ) : (
        <Stack gap="lg">
          {groups.map((g) => (
            <Section
              key={g.machine}
              title={g.machine}
              meta={`${g.worktrees.length} ${g.worktrees.length === 1 ? 'worktree' : 'worktrees'}`}
            >
              <Stack gap="sm" as="ul">
                {g.worktrees.map((w) => {
                  const lane = w.environment?.lane ?? null
                  const live = w.live.length > 0
                  return (
                    <li key={w.id}>
                      <ListCard
                        href={`#/environments/${encodeURIComponent(w.id)}`}
                        selected={w.id === selected}
                        status={
                          live
                            ? { tone: 'info', live: true, label: `${w.live.length} running` }
                            : { tone: w.lastRun ? runTone(w.lastRun.state) : 'idle', label: w.lastRun?.state ?? 'idle' }
                        }
                        title={
                          <>
                            <Mono>{w.cwd}</Mono>
                            {lane?.branch ? <Text as="span" muted>{` ${lane.branch}`}</Text> : null}
                          </>
                        }
                        meta={
                          <>
                            {live ? `${w.live.length} running · ` : ''}
                            {w.runs} {w.runs === 1 ? 'run' : 'runs'}
                            {w.disk ? ` · ${formatBytes(w.disk.bytes)}${w.disk.complete ? '' : '+'}` : ''}
                            {w.lastRun ? ` · last ${w.lastRun.jobType} ${w.lastRun.state}` : ''}
                            {w.lastGate ? ` · gate ${w.lastGate.key} ${w.lastGate.state}` : ''} ·{' '}
                            <Time at={w.lastActivity} />
                          </>
                        }
                        trailing={
                          lane ? (
                            <Badge tone={laneTone(lane.state)} dot>
                              lane {lane.state}
                            </Badge>
                          ) : w.environment?.error ? (
                            <Badge tone="warn">no lane</Badge>
                          ) : null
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
