import type { ApiError } from '../../data/http.ts'
import { useFireSchedule, useSchedules, useScheduleToggle } from '../../data/resources.ts'
import { shortId, when } from '../../lib/format.ts'
import { timingText } from '../../lib/ops.ts'
import { runTone } from '../../lib/tones.ts'
import { Badge, Button, EmptyState, ErrorBox, ListCard, Loading, Mono, Stack, Text, useToast } from '../../ui/index.ts'

// Recurring jobs (GET /schedules), with pause and resume. Pausing keeps the definition; resuming restarts its clock
// from now (scheduler/schedules.ts putSchedule), so a paused schedule never fires a backlog. Creating and editing one
// stays with `devrounds schedule set`, which takes the whole definition. Fire now (`schedule fire`, P5-T34) makes what
// the schedule makes once, as the member, paused or not, and leaves its clock alone.
export function SchedulesPage() {
  const schedules = useSchedules()
  const action = useScheduleToggle()
  const fire = useFireSchedule()
  const toast = useToast()
  const rows = schedules.data ?? []
  return (
    <Stack>
      <ErrorBox error={action.error} />
      <Loading data={schedules.data} error={schedules.error}>
        {rows.length === 0 ? (
          <EmptyState
            art="calendar"
            title="Nenhum agendamento ainda"
            text="Um agendamento roda um job sozinho de tempos em tempos. Para vigiar algo com uma frase, crie uma ronda."
            action={{ label: 'Criar ronda', icon: 'plus', href: '#/monitors' }}
          />
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((s) => (
              <li key={s.key}>
                <ListCard
                  status={{ tone: s.enabled ? 'ok' : 'idle', label: s.enabled ? 'active' : 'paused' }}
                  title={
                    <>
                      {s.key} <Badge tone={s.enabled ? 'ok' : 'idle'}>{s.enabled ? 'active' : 'paused'}</Badge>
                    </>
                  }
                  meta={
                    <>
                      {s.flow === null ? s.jobType : `flow ${s.flow} version ${s.flowVersion} on ${s.task}`} ·{' '}
                      {timingText(s.every, s.dailyAt)}
                      {s.dailyAt ? ` (${s.timeZone})` : ''}
                      {s.flow === null ? ` · queue ${s.queue} · ${s.machine ?? 'any machine'}` : ''}
                      {s.enabled ? ` · next ${when(s.nextDueAt)}` : ''}
                      {s.lastJob ? (
                        <>
                          {' · last job '}
                          <Mono>{shortId(s.lastJob.id)}</Mono>{' '}
                          <Badge tone={runTone(s.lastJob.state)}>{s.lastJob.state}</Badge>
                        </>
                      ) : (
                        <Text as="span" muted>
                          {' · never fired'}
                        </Text>
                      )}
                    </>
                  }
                  trailing={
                    // A patrol's schedule changes only by arming or disarming the patrol (the API refuses a put).
                    s.key.startsWith('patrol:') ? undefined : (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="forward"
                          disabled={fire.pending}
                          onClick={() =>
                            fire.fire(s.key).then(
                              (fired) =>
                                toast({
                                  text: fired.job
                                    ? `${s.key} fired: run ${shortId(fired.job.runId)} queued.`
                                    : `${s.key} fired: flow run ${shortId(fired.flowRun ?? '')} started.`,
                                  tone: 'ok',
                                }),
                              (err: ApiError) =>
                                toast({
                                  text: `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`,
                                  tone: 'danger',
                                }),
                            )
                          }
                        >
                          Fire now
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={s.enabled ? 'pause' : 'play'}
                          disabled={action.pending}
                          onClick={() =>
                            action.toggle(s).then(
                              (saved) =>
                                toast({ text: `${saved.key} ${saved.enabled ? 'resumed' : 'paused'}.`, tone: 'ok' }),
                              () => {},
                            )
                          }
                        >
                          {s.enabled ? 'Pause' : 'Resume'}
                        </Button>
                      </>
                    )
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
