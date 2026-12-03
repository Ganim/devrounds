import type { ScheduleJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useFireSchedule, useSchedules, useScheduleToggle } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { SettingsBadge, type SettingsSectionProps, settingsHref } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { lastRunText, nextRunText, scheduleTarget, timingWords } from './schedules.ts'
import '../../ui/v2/settings-cards.css'

// Configurações › Agendamentos (P5 IA spec §4): one V2 slot card (`.slcard`) per recurring job or flow, with the
// pause switch in its head and "Rodar agora" in its foot. Pausing keeps the definition and resuming restarts the clock
// from now (scheduler/schedules.ts putSchedule), so a paused schedule never fires a backlog; firing makes what the
// schedule makes once, as the member, and leaves the clock alone. A patrol's schedule changes only by arming or pausing
// the patrol (the API refuses a put), so its card points there instead. Creating a schedule needs its whole
// definition, which a patrol request ("Descreva o que vigiar") already writes in plain Portuguese.

export function SchedulesSection(_: SettingsSectionProps) {
  const schedules = useSchedules()
  const rows = schedules.data ?? []
  if (schedules.error && !schedules.data)
    return <div className="sl-err">Não consegui ler os agendamentos: {schedules.error.message}</div>
  if (!schedules.data) return <div className="sl-empty glass">Lendo os agendamentos…</div>
  if (rows.length === 0)
    return (
      <EmptyState
        size="section"
        art="calendar"
        title="Nenhum agendamento ainda"
        text="Um agendamento roda um trabalho sozinho de tempos em tempos. O jeito mais rápido de ter um é pedir uma patrulha: descreva o que vigiar e ela agenda a própria ronda."
        action={{ label: 'Pedir uma patrulha', icon: 'plus', href: settingsHref('patrulhas') }}
      />
    )
  return (
    <div className="slg cfgc-g">
      {rows.map((s) => (
        <ScheduleCard key={s.key} schedule={s} />
      ))}
    </div>
  )
}

function ScheduleCard({ schedule: s }: { schedule: ScheduleJson }) {
  const toggle = useScheduleToggle()
  const fire = useFireSchedule()
  const toast = useToast()
  const patrol = s.key.startsWith('patrol:')
  const failure = (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' })
  const flip = () =>
    toggle.toggle(s).then(
      (saved) =>
        toast({
          text: saved.enabled ? `${s.key} voltou a rodar.` : `${s.key} pausado. Nada roda até você retomar.`,
          tone: 'ok',
        }),
      failure,
    )
  const fireNow = () =>
    fire.fire(s.key).then(
      (fired) =>
        toast({
          text: fired.job
            ? `${s.key} rodando agora (execução ${shortId(fired.job.runId)}).`
            : `${s.key} rodando agora (fluxo ${shortId(fired.flowRun ?? '')}).`,
          tone: 'ok',
        }),
      failure,
    )
  const busy = toggle.pending || fire.pending
  const last = lastRunText(s)
  return (
    <article className="slcard glass" aria-label={`Agendamento ${s.key}: ${s.enabled ? 'ativo' : 'pausado'}`}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">{s.key}</div>
          <div className="sl-sub">{scheduleTarget(s)}</div>
        </div>
        {patrol ? (
          <span className="int-st">
            <span className={`dot${s.enabled ? ' ok' : ''}`} />
            {s.enabled ? 'Ativo' : 'Pausado'}
          </span>
        ) : (
          <button
            type="button"
            className="sw"
            role="switch"
            aria-checked={s.enabled}
            aria-label={s.enabled ? `Pausar ${s.key}` : `Retomar ${s.key}`}
            title={s.enabled ? 'Pausar' : 'Retomar'}
            disabled={busy}
            onClick={flip}
          />
        )}
      </div>
      <dl className="sl-kv">
        <dt>Quando</dt>
        <dd>{timingWords(s)}</dd>
        <dt>Próxima vez</dt>
        <dd>{s.enabled ? nextRunText(s.nextDueAt) : <span className="t-warn">pausado</span>}</dd>
        <dt>Última vez</dt>
        <dd>
          {last ? (
            <span className={`t-${last.tone}`}>{last.text}</span>
          ) : (
            <span className="cfgc-dim">ainda não rodou</span>
          )}
        </dd>
      </dl>
      {patrol ? (
        <div className="sl-note">
          Este agendamento é a ronda de uma patrulha: pause ou mude o horário pela patrulha.
        </div>
      ) : null}
      <div className="sl-foot">
        {patrol ? (
          <a className="btn sm" href={settingsHref('patrulhas', s.key.slice('patrol:'.length))}>
            <V2Icon name="monitor" />
            Abrir a patrulha
          </a>
        ) : (
          <button type="button" className="btn ink sm" disabled={busy} onClick={fireNow}>
            <V2Icon name="play" />
            Rodar agora
          </button>
        )}
      </div>
    </article>
  )
}

/** "1 pausado" in amber at the right of Agendamentos in the section list, so a forgotten pause shows. */
export function SchedulesBadge() {
  const paused = (useSchedules().data ?? []).filter((s) => !s.enabled).length
  return paused > 0 ? (
    <SettingsBadge tone="warn">{paused === 1 ? '1 pausado' : `${paused} pausados`}</SettingsBadge>
  ) : null
}
