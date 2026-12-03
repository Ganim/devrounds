import { useEffect, useState } from 'react'
import type { QueueJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useQueueAction, useQueueSettings, useQueues } from '../../data/resources.ts'
import { useNow, useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { dur, plural } from '../../ui/v2/format.ts'
import { InlineNumber } from '../../ui/v2/InlineNumber.tsx'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import '../../ui/v2/settings-cards.css'

// Configurações › Filas e capacidade (P5 IA spec §4): one V2 slot card per queue. The pause switch sits in the head
// (a paused queue places none of its runs; those in flight finish), priority and the two caps are numbers edited in
// place that save on blur (PUT /queues/:queue; an empty cap is no cap), and "Esvaziar" stops every queued run after a
// second click on the same button, since it cannot be undone. Which job types a queue takes is read only here: the
// list is replaced whole, and an empty one means every type.

export function QueuesSection(_: SettingsSectionProps) {
  const queues = useQueues()
  const rows = queues.data ?? []
  if (queues.error && !queues.data)
    return <div className="sl-err">Não consegui ler as filas: {queues.error.message}</div>
  if (!queues.data) return <div className="sl-empty glass">Lendo as filas…</div>
  if (rows.length === 0)
    return (
      <EmptyState
        size="section"
        art="stack"
        title="Nenhuma fila ainda"
        text="As filas decidem a ordem e quantos trabalhos rodam ao mesmo tempo nas máquinas. A primeira aparece sozinha com o primeiro trabalho."
        action={{ label: 'Ver a atividade', icon: 'activity', href: '#trace' }}
      />
    )
  return (
    <div className="slg cfgc-g">
      {rows.map((q) => (
        <QueueCard key={q.key} queue={q} />
      ))}
    </div>
  )
}

function QueueCard({ queue: q }: { queue: QueueJson }) {
  const ops = useQueueAction()
  const settings = useQueueSettings()
  const toast = useToast()
  const now = useNow()
  const [arming, setArming] = useState(false)
  // The second click of "Esvaziar" must come soon after the first, or the button goes back to asking.
  useEffect(() => {
    if (!arming) return
    const t = setTimeout(() => setArming(false), 4000)
    return () => clearTimeout(t)
  }, [arming])
  const failure = (err: ApiError) => {
    toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' })
    throw err
  }
  const flip = () =>
    ops.run({ key: q.key, verb: q.paused ? 'resume' : 'pause' }).then(
      () =>
        toast({
          text: q.paused ? `Fila ${q.key} voltou a rodar.` : `Fila ${q.key} pausada: o que já roda termina.`,
          tone: 'ok',
        }),
      (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' }),
    )
  const drain = () => {
    if (!arming) {
      setArming(true)
      return
    }
    setArming(false)
    ops.run({ key: q.key, verb: 'drain' }).then(
      (answer) => {
        const stopped = 'stopped' in answer ? answer.stopped.length : 0
        toast({ text: `Fila ${q.key}: ${plural(stopped, 'trabalho parado', 'trabalhos parados')}.`, tone: 'ok' })
      },
      (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' }),
    )
  }
  const save = (field: 'priority' | 'concurrency' | 'machineConcurrency', label: string) => (next: number | null) =>
    settings
      .save({ key: q.key, settings: { [field]: next ?? (field === 'priority' ? 0 : null) } })
      .then(() => toast({ text: `${label} da fila ${q.key} salvo.`, tone: 'ok' }), failure)
  const oldest = q.oldestQueuedAt ? now - Date.parse(q.oldestQueuedAt) : null
  return (
    <article className="slcard glass" aria-label={`Fila ${q.key}: ${q.paused ? 'pausada' : 'rodando'}`}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">{q.key}</div>
          <div className="sl-sub">
            {q.jobTypes.length > 0 ? `Só ${q.jobTypes.join(', ')}` : 'Todos os tipos de trabalho do projeto'}
          </div>
        </div>
        <button
          type="button"
          className="sw"
          role="switch"
          aria-checked={!q.paused}
          aria-label={q.paused ? `Retomar a fila ${q.key}` : `Pausar a fila ${q.key}`}
          title={q.paused ? 'Retomar' : 'Pausar'}
          disabled={ops.pending}
          onClick={flip}
        />
      </div>
      <dl className="sl-kv">
        <dt>Na fila</dt>
        <dd>
          {q.depth === 0 ? (
            <span className="cfgc-dim">vazia</span>
          ) : (
            <>
              {plural(q.depth, 'esperando', 'esperando')}
              {oldest !== null ? (
                <span className={oldest > 10 * 60_000 ? 't-warn' : ''}> · a mais antiga há {dur(oldest)}</span>
              ) : null}
            </>
          )}
        </dd>
        <dt>Rodando agora</dt>
        <dd>{q.inFlight}</dd>
        <dt>Prioridade</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Prioridade da fila ${q.key}`}
            value={q.priority}
            integer
            onSave={save('priority', 'Prioridade')}
          />
          maior roda antes
        </dd>
        <dt>Ao mesmo tempo</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Quantos rodam ao mesmo tempo na fila ${q.key}`}
            value={q.concurrency}
            optional
            integer
            min={1}
            placeholder="sem limite"
            onSave={save('concurrency', 'Limite')}
          />
          no total
        </dd>
        <dt>Por máquina</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Quantos rodam ao mesmo tempo por máquina na fila ${q.key}`}
            value={q.machineConcurrency}
            optional
            integer
            min={1}
            placeholder="sem limite"
            onSave={save('machineConcurrency', 'Limite por máquina')}
          />
          em cada máquina
        </dd>
      </dl>
      {q.paused ? (
        <div className="sl-note">Pausada: nada novo desta fila começa. O que já estava rodando termina.</div>
      ) : null}
      <div className="sl-foot">
        <a className="btn sm" href={`#/runs?queue=${encodeURIComponent(q.key)}`}>
          <V2Icon name="trace" />
          Ver execuções
        </a>
        <button
          type="button"
          className={`btn sm danger${arming ? ' armed' : ''}`}
          disabled={q.depth === 0 || ops.pending}
          title={q.depth === 0 ? 'Nada esperando nesta fila' : 'Para tudo o que está esperando nesta fila'}
          onClick={drain}
        >
          <V2Icon name="stop" />
          {arming ? `Parar ${plural(q.depth, 'trabalho', 'trabalhos')}? Clique de novo` : 'Esvaziar'}
        </button>
      </div>
    </article>
  )
}

/** "1 pausada" in amber at the right of Filas in the section list. */
export function QueuesBadge() {
  const paused = (useQueues().data ?? []).filter((q) => q.paused).length
  return paused > 0 ? (
    <SettingsBadge tone="warn">{paused === 1 ? '1 pausada' : `${paused} pausadas`}</SettingsBadge>
  ) : null
}
