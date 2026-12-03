import { useState } from 'react'
import type { MeasurementJson } from '../../data/contract.ts'
import { useBalance, useImprovementReport, useIndicatorsNow, useMeasurements } from '../../data/resources.ts'
import { formatBytes, formatDuration } from '../../lib/format.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { Chips, Status, Wait } from './parts.tsx'
import { at, type Dot } from './words.ts'

const KIND: Record<string, [string, Dot]> = {
  step_growth: ['Passo mais lento', 'warn'],
  class_doubled: ['Falha dobrou', 'bad'],
  retries_doubled: ['Tentativas dobraram', 'warn'],
  unclassified_share: ['Falhas sem classe', ''],
}
const VERDICT: Record<string, [string, Dot]> = {
  improved: ['Melhorou', 'ok'],
  not_improved: ['Não melhorou', 'bad'],
  insufficient: ['Poucas amostras', ''],
}
const windowText = (w: MeasurementJson['before']) =>
  w.value === null ? 'sem amostras' : `${Number(w.value.toFixed(1))} (${w.samples})`

// Execução › Balanço: tasks done per day or week as bars, what got worse yesterday (runs/improvement.ts) and what the
// correction loop measured (flows/correction.ts), which the old Overview showed (P5 IA spec, decision 8), and the
// queues and machines as they stand.
export function ExecBalanco() {
  return (
    <div className="ex">
      <Bars />
      <Worse />
      <Measured />
      <Now />
    </div>
  )
}

function Bars() {
  const [period, setPeriod] = useState<'day' | 'week'>('day')
  const balance = useBalance(period)
  return (
    <article className="slcard glass" aria-label="Tarefas por período">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Tarefas concluídas</div>
          <div className="sl-sub">
            abertas, canceladas e o ciclo médio de cada {period === 'day' ? 'dia' : 'semana'}
          </div>
        </div>
        <Chips
          label="Período"
          options={[
            ['day', 'Por dia'],
            ['week', 'Por semana'],
          ]}
          value={period}
          onPick={setPeriod}
        />
      </div>
      <Wait remote={balance}>
        {(rows) => {
          if (rows.length === 0)
            return <EmptyState size="section" art="board" title="Nenhuma tarefa concluída neste período ainda" />
          const max = Math.max(1, ...rows.map((r) => r.done))
          return (
            <div className="ex-bars">
              {[...rows].reverse().map((r) => (
                <div
                  key={r.periodStart}
                  className="r"
                  title={`${r.opened} abertas · ${r.cancelled} canceladas · ${r.hoursInProgress} h em andamento`}
                >
                  <span className="when">{r.periodStart.slice(5).split('-').reverse().join('/')}</span>
                  <div className="ex-meter" role="img" aria-label={`${r.done} concluídas`}>
                    <span style={{ width: `${Math.round((r.done / max) * 100)}%` }} />
                  </div>
                  <span className="n">
                    {r.done} feitas{r.avgCycleHours === null ? '' : ` · ${r.avgCycleHours} h`}
                  </span>
                </div>
              ))}
            </div>
          )
        }}
      </Wait>
    </article>
  )
}

function Worse() {
  const report = useImprovementReport()
  return (
    <article className="slcard glass" aria-label="O que piorou ontem">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">O que piorou ontem</div>
          <div className="sl-sub">
            {report.data
              ? `${report.data.day} contra os 7 dias antes (${report.data.timeZone})`
              : 'ontem contra os 7 dias antes'}
          </div>
        </div>
      </div>
      <Wait remote={report}>
        {(r) => (
          <>
            {r.findings.length === 0 ? (
              <EmptyState
                size="section"
                art="check"
                title="Nada piorou"
                text="Nenhum passo ficou mais lento e nenhuma falha cresceu ontem."
              />
            ) : (
              <ul className="ex-rows">
                {r.findings.map((f) => {
                  const [label, dot] = KIND[f.kind] ?? [f.kind, '']
                  return (
                    <li key={f.sourceKey} className="ex-row">
                      <Status label={label} dot={dot} />
                      <span className="grow">
                        {f.title}
                        <span className="dim"> · {f.evidence}</span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
            {r.slowestSteps.length > 0 ? (
              <>
                <div className="ex-k">Passos mais lentos (mediana)</div>
                <ul className="ex-rows">
                  {r.slowestSteps.map((s) => (
                    <li key={`${s.jobType} ${s.step}`} className="ex-row">
                      <span className="grow">
                        {s.jobType} <span className="mono">{s.step}</span>
                      </span>
                      <span className="dim">
                        {formatDuration(s.p50Ms)} · {s.runs} runs
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        )}
      </Wait>
    </article>
  )
}

function Measured() {
  const measured = useMeasurements()
  return (
    <article className="slcard glass" aria-label="Correções medidas">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Correções medidas</div>
          <div className="sl-sub">o indicador antes e depois de cada correção que entrou, as 10 mais novas</div>
        </div>
      </div>
      <Wait remote={measured}>
        {(data) =>
          data.measurements.length === 0 ? (
            <EmptyState
              size="section"
              art="radar"
              title="Nenhuma correção medida ainda"
              text="Quando uma correção de um achado entra, o DevRounds mede o indicador dela antes e depois e mostra aqui se melhorou."
            />
          ) : (
            <ul className="ex-rows">
              {data.measurements.map((m) => {
                const [label, dot] = VERDICT[m.verdict] ?? [m.verdict, '']
                return (
                  <li key={m.id} className="ex-row">
                    <Status label={label} dot={dot} />
                    <span className="grow">
                      <a href={`#plano/quadro/${encodeURIComponent(m.task)}`}>{m.task}</a>{' '}
                      <span className="mono">{m.indicator}</span>
                      <span className="dim">
                        {' '}
                        · antes {windowText(m.before)} · depois {windowText(m.after)}
                      </span>
                      {m.revertTask ? (
                        <>
                          {' · reverter em '}
                          <a href={`#plano/quadro/${encodeURIComponent(m.revertTask)}`}>{m.revertTask}</a>
                        </>
                      ) : null}
                    </span>
                    {m.pullRequest.url ? (
                      <a
                        href={m.pullRequest.url}
                        target="_blank"
                        rel="noreferrer"
                        title={`Entrou em ${at(m.mergedAt)}`}
                      >
                        #{m.pullRequest.number}
                      </a>
                    ) : (
                      <span className="dim">#{m.pullRequest.number}</span>
                    )}
                  </li>
                )
              })}
            </ul>
          )
        }
      </Wait>
    </article>
  )
}

function Now() {
  const now = useIndicatorsNow()
  return (
    <Wait remote={now}>
      {(n) => (
        <div className="slg">
          <article className="slcard glass" aria-label="Filas agora">
            <div className="sl-name">Filas agora</div>
            {n.queues.length === 0 ? (
              <div className="sl-note">Nenhuma fila.</div>
            ) : (
              <dl className="sl-kv">
                {n.queues.map((q) => (
                  <Pair
                    key={q.key}
                    k={q.key}
                    v={`${q.depth} na fila${q.oldestWaitMs ? ` · a mais antiga há ${formatDuration(q.oldestWaitMs)}` : ''}`}
                  />
                ))}
              </dl>
            )}
          </article>
          <article className="slcard glass" aria-label="Computadores agora">
            <div className="sl-name">Memória dos computadores</div>
            {n.machines.length === 0 ? (
              <div className="sl-note">Nenhum computador ligado.</div>
            ) : (
              <dl className="sl-kv">
                {n.machines.map((m) => (
                  <Pair
                    key={m.name}
                    k={m.name}
                    v={`${formatBytes(m.freeBytes)} livres · ${formatBytes(m.reservedBytes)} reservados · guarda ${formatBytes(m.reserveBytes)}`}
                  />
                ))}
              </dl>
            )}
            {n.learnedNeeds.length > 0 ? (
              <>
                <div className="ex-k">O que cada tipo de job costuma usar</div>
                <dl className="sl-kv">
                  {n.learnedNeeds.map((l) => (
                    <Pair
                      key={`${l.jobType} ${l.machine}`}
                      k={`${l.jobType} em ${l.machine}`}
                      v={`${formatBytes(l.needBytes)} (${l.samples} amostras)`}
                    />
                  ))}
                </dl>
              </>
            ) : null}
          </article>
        </div>
      )}
    </Wait>
  )
}

function Pair({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  )
}
