import { useState } from 'react'
import { usePatrolActions, usePatrolCompile, usePatrolLevel, usePatrolReview } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, dur } from '../../ui/v2/format.ts'
import { failText, useCompilerSettings } from './MonitorsPage.tsx'
import {
  armFlows,
  cadenceText,
  changeRequest,
  flowsChanged,
  hashWithCompile,
  LEVEL_LABEL,
  LEVEL_TEXT,
  LEVELS,
  patrolHref,
  sweepCounts,
  sweepState,
  TASK_STATE,
} from './monitors.ts'
import { PatrolSheet } from './PatrolSheet.tsx'
import './monitors.css'

const CHIP: Record<string, string> = { ok: 'ok', warn: 'warn', bad: 'bad', idle: '' }

/**
 * One patrol open in place (`#configuracoes/patrulhas/<key>`): its state with Rodar agora and the on/off switch, the
 * version to confirm when one waits, the level in one click, a change in words, and its last runs, findings with
 * their pull requests, and versions. Arming stays a person's click on the version shown (P4-T22).
 */
export function MonitorPanel({ patrol }: { patrol: string }) {
  const review = usePatrolReview(patrol)
  const actions = usePatrolActions()
  const level = usePatrolLevel()
  const toast = useToast()
  const r = review.data
  if (review.error)
    return (
      <EmptyState
        size="section"
        kind="error"
        title="Não deu para abrir esta patrulha"
        text={failText(review.error)}
        action={{ label: 'Voltar às patrulhas', icon: 'arrow-left', href: patrolHref() }}
      />
    )
  if (!r) return <div className="sl-empty glass">Lendo a patrulha…</div>
  const fail = (e: unknown) => toast({ text: failText(e), tone: 'danger' })
  const armed = r.armedVersion !== null
  // The latest version is not the one that runs: it waits for a person to read and arm it.
  const pending = r.armedVersion !== r.version
  // A flow set after the arm: the pinned versions no longer run (DR330) until a person arms the latest ones.
  const changed = flowsChanged(r)
  const flows = armFlows(r.flows)
  const arm = () => {
    if (!flows) return
    actions
      .arm({ patrol: r.key, version: r.version, sha: r.sha, ...flows })
      .then(() => toast({ text: `${r.document.title} ativa na versão ${r.version}.`, tone: 'ok' }), fail)
  }
  const running = r.sweeps[0]?.state === 'running'
  return (
    <div className="ptl">
      <div className="slcard glass">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">{r.document.title}</div>
            <div className="sl-sub">
              {cadenceText(r.document.cadence)}
              {armed && r.schedule?.enabled
                ? ` · próximo ciclo em ${dur(Date.parse(r.schedule.nextDueAt) - Date.now())}`
                : ''}
            </div>
          </div>
          <span className="int-st">
            <span className={`dot ${running ? 'run' : armed ? (pending || changed ? 'warn' : 'ok') : 'idle'}`} />
            {running ? 'Rodando agora' : armed ? `Ativa · v${r.armedVersion}` : 'Pausada'}
          </span>
        </div>
        <div className="sl-foot">
          {armed ? (
            <button
              type="button"
              className="btn sm"
              disabled={actions.pending || running}
              onClick={() => actions.runNow(r.key).then(() => toast({ text: 'O ciclo começou.', tone: 'ok' }), fail)}
            >
              Rodar agora
            </button>
          ) : null}
          {r.task ? (
            <a className="btn sm" href={`#plano/quadro/${encodeURIComponent(r.task)}`}>
              Ver a tarefa
            </a>
          ) : null}
          <span className="ptl-switch">
            {armed ? 'Ativa' : 'Pausada'}
            <button
              type="button"
              className={`sw${actions.pending ? ' busy' : ''}`}
              role="switch"
              aria-checked={armed}
              aria-label={armed ? 'Pausar' : `Ativar a versão ${r.version}`}
              disabled={actions.pending || (!armed && flows === null)}
              onClick={() =>
                armed
                  ? actions.disarm(r.key).then(() => toast({ text: `${r.document.title} pausada.`, tone: 'ok' }), fail)
                  : arm()
              }
            />
          </span>
        </div>
      </div>

      {armed && (pending || changed) ? (
        <div className="sl-note">
          {pending
            ? `Roda a versão ${r.armedVersion}. A versão ${r.version} está abaixo; ela passa a rodar quando você a ativar.`
            : `Um fluxo mudou desde que a versão ${r.armedVersion} foi ativada, então os ciclos estão recusados. Confira as versões dos fluxos abaixo e ative de novo.`}
          <div className="ptl-acts">
            <button type="button" className="btn primary sm" disabled={actions.pending || flows === null} onClick={arm}>
              Ativar versão {r.version}
            </button>
          </div>
        </div>
      ) : null}
      {flows === null ? (
        <div className="sl-err">Um fluxo desta patrulha não existe, então ela não pode ser ativada.</div>
      ) : null}

      <section className="ptl-block">
        <h3>Até onde ela vai</h3>
        <div className="seg ptl-levels">
          {LEVELS.map((l) => (
            <button
              key={l}
              type="button"
              aria-pressed={l === r.document.level}
              className={l === r.document.level ? 'on' : undefined}
              disabled={level.pending}
              onClick={() => {
                if (l === r.document.level) return
                // Re-armed at once only when the version and flows on screen are the ones running; otherwise the new
                // version joins what already waits for a person.
                const rearm = armed && !pending && !changed ? flows : null
                level.setLevel({ document: r.document, level: l, rearm }).then(
                  (stored) =>
                    toast({
                      text: rearm
                        ? `Agora em ${LEVEL_LABEL[l]} (versão ${stored.version}).`
                        : `A versão ${stored.version} em ${LEVEL_LABEL[l]} espera você ativar.`,
                      tone: 'ok',
                    }),
                  fail,
                )
              }}
            >
              {LEVEL_LABEL[l]}
            </button>
          ))}
        </div>
        <p>{LEVEL_TEXT[r.document.level]}</p>
      </section>

      <section className="ptl-block">
        <h3>Achados</h3>
        {r.findings.length === 0 ? (
          <EmptyState
            size="section"
            art="check"
            title="Nenhum achado"
            text="Quando um ciclo encontrar algo, o achado aparece aqui com o estado e a PR da correção."
          />
        ) : (
          <ul className="ptl-rows glass">
            {r.findings.map((f) => {
              const [tone, word] = TASK_STATE[f.state] ?? ['idle', f.state]
              return (
                <li key={f.task}>
                  <span className={`chip ${CHIP[tone]}`}>{word}</span>
                  <a className="ptl-t" href={`#plano/quadro/${encodeURIComponent(f.task)}`}>
                    {f.title}
                  </a>
                  {f.pullRequests.map((p) => (
                    <span
                      key={`${p.repo}#${p.number}`}
                      className={`chip mono ${p.state === 'merged' ? 'ok' : p.state === 'open' ? 'info' : ''}`}
                    >
                      #{p.number} {p.state === 'merged' ? 'mergeada' : p.state === 'open' ? 'aberta' : 'fechada'}
                    </span>
                  ))}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="ptl-block">
        <h3>Últimos ciclos</h3>
        {r.sweeps.length === 0 ? (
          <EmptyState
            size="section"
            art="clock"
            title="Ainda não rodou"
            text={armed ? 'O primeiro ciclo roda no próximo horário.' : 'Ative a patrulha para ela rodar no horário.'}
            action={
              armed
                ? {
                    label: 'Rodar agora',
                    icon: 'play',
                    disabled: actions.pending,
                    onClick: () =>
                      void actions.runNow(r.key).then(() => toast({ text: 'O ciclo começou.', tone: 'ok' }), fail),
                  }
                : undefined
            }
          />
        ) : (
          <ul className="ptl-rows glass">
            {r.sweeps.map((s) => {
              const [tone, word] = sweepState(s.state, s.outcome)
              return (
                <li key={s.flowRun}>
                  <span className={`chip ${CHIP[tone]}`}>{word}</span>
                  <span className="ptl-t">{sweepCounts(s.data)}</span>
                  <a
                    className="ptl-sub"
                    href={`#/flows?${new URLSearchParams({ flow: r.resolved.flow, mode: 'observe', run: s.flowRun })}`}
                  >
                    há {ago(s.startedAt)}
                  </a>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <ChangeByText patrol={r.key} />

      <section className="ptl-block">
        <h3>O que ela faz (versão {r.version})</h3>
        <div className="slcard glass">
          <PatrolSheet review={r} />
        </div>
      </section>

      <section className="ptl-block">
        <h3>Versões</h3>
        <ul className="ptl-rows glass">
          {r.versions.map((v) => (
            <li key={v.version}>
              <span className={`chip mono ${v.version === r.armedVersion ? 'ok' : ''}`}>
                v{v.version}
                {v.version === r.armedVersion ? ' ativa' : ''}
              </span>
              <span className="ptl-t">{v.request ?? 'de um arquivo'}</span>
              <span className="ptl-sub">há {ago(v.createdAt)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}

/** A change in words: the compiler stores a new version of this patrol, which comes back here for confirmation. */
function ChangeByText({ patrol }: { patrol: string }) {
  const [text, setText] = useState('')
  const compiler = usePatrolCompile()
  const settings = useCompilerSettings()
  const toast = useToast()
  const ready = settings.value.cwd.trim() !== ''
  const submit = () =>
    compiler.compile({ request: changeRequest(patrol, text), settings: settings.value }).then(
      (run) => {
        setText('')
        toast({ text: 'Lendo a mudança. A nova versão aparece na lista para você confirmar.', tone: 'ok' })
        location.hash = hashWithCompile(patrolHref(), run.id)
      },
      (e: unknown) => toast({ text: failText(e), tone: 'danger' }),
    )
  return (
    <section className="ptl-block">
      <h3>Mudar com suas palavras</h3>
      <div className="ptl-ask glass">
        <textarea
          className="dlg-input"
          aria-label="O que mudar"
          rows={2}
          value={text}
          placeholder="Ex.: rode às 8h e olhe só as tentativas repetidas"
          onChange={(event) => setText(event.target.value)}
        />
        <div className="ptl-ask-foot">
          {ready ? null : (
            <span className="ptl-where">
              Antes, diga na <a href={patrolHref()}>lista de patrulhas</a> onde fica a pasta do projeto.
            </span>
          )}
          <button
            type="button"
            className="btn sm"
            disabled={!ready || text.trim() === '' || compiler.pending}
            onClick={submit}
          >
            Pedir mudança
          </button>
        </div>
      </div>
    </section>
  )
}
