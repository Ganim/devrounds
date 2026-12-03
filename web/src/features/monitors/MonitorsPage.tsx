import { useState } from 'react'
import type { PatrolMonitorJson } from '../../data/contract.ts'
import {
  type CompilerSettings,
  useMachines,
  useMemberPref,
  usePatrolActions,
  usePatrolCompile,
  usePatrolMonitor,
  usePatrolReview,
  useRun,
} from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, money, plural } from '../../ui/v2/format.ts'
import {
  armFlows,
  cadenceText,
  compileStatus,
  flowsChanged,
  hashWithCompile,
  LEVEL_LABEL,
  patrolHref,
  patrolState,
  sweepState,
} from './monitors.ts'
import { PatrolSheet } from './PatrolSheet.tsx'
import './monitors.css'

// The compiler's checkout follows the member to every device (a member pref), so a phone compiles like the desktop.
const COMPILER_PREF = 'monitors.compiler'
// The live patrol-compiler fixture runs on queue agents (roadmap/fixtures/job-types/patrol-compiler.yaml).
const COMPILER_DEFAULTS: CompilerSettings = { cwd: '', queue: 'agents', machine: '' }

/** The compiler's settings as saved for this member, shared by the request box and a patrol's change by text. */
export function useCompilerSettings() {
  return useMemberPref<CompilerSettings>(COMPILER_PREF, COMPILER_DEFAULTS)
}

/** The failure of a write in the section's words: the server's message, never a stack. */
export const failText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Não deu certo. Tente de novo.')

/**
 * Configurações › Patrulhas (P5-T70): patrols armed in natural language. A sentence goes to the patrol compiler (an
 * agent that stores a patrol version and never arms it); the version comes back as every field that drives a run, for
 * one confirmation by a person. Below, one card per patrol with its state, last run and findings; pausing is one
 * click, and turning one on opens it, because arming needs the version read first (P4-T22).
 */
export function MonitorsPage({ filters }: { filters: URLSearchParams; selected?: string }) {
  const compile = filters.get('compile')
  const monitor = usePatrolMonitor()
  const rows = monitor.data ?? []
  return (
    <div className="ptl">
      <RequestBox />
      {compile ? <CompileCard runId={compile} /> : null}
      {monitor.error ? (
        <EmptyState
          size="section"
          kind="error"
          title="Não deu para ler as patrulhas"
          text={failText(monitor.error)}
          action={{ label: 'Tentar de novo', icon: 'rotate-cw', onClick: () => location.reload() }}
        />
      ) : monitor.data === null ? (
        <div className="sl-empty glass">Lendo as patrulhas…</div>
      ) : rows.length === 0 ? (
        <EmptyState
          size="section"
          art="radar"
          title="Nenhuma patrulha ainda"
          text="Uma patrulha vigia algo por você no horário que você pedir e abre um achado para cada problema. Escreva no campo acima o que olhar e com que frequência; você confirma o que ela entendeu antes de ela rodar."
          action={{
            label: 'Escrever a primeira',
            icon: 'pencil',
            onClick: () => document.querySelector<HTMLTextAreaElement>('.ptl-ask textarea')?.focus(),
          }}
        />
      ) : (
        <div className="ptl-grid">
          {rows.map((p) => (
            <PatrolCard key={p.key} p={p} />
          ))}
        </div>
      )}
    </div>
  )
}

function PatrolCard({ p }: { p: PatrolMonitorJson }) {
  const actions = usePatrolActions()
  const toast = useToast()
  const state = patrolState(p)
  const armed = p.armedVersion !== null
  const running = p.lastSweep?.state === 'running'
  const last = p.lastSweep
  const [lastTone, lastWord] = last ? sweepState(last.state, last.outcome) : ['idle', '']
  const fail = (e: unknown) => toast({ text: failText(e), tone: 'danger' })
  return (
    <article className="slcard glass">
      <div className="sl-head">
        <div className="sl-id">
          <a className="sl-name" href={patrolHref(p.key)}>
            {p.title}
          </a>
          <div className="sl-sub">
            {cadenceText(p.cadence)} · {LEVEL_LABEL[p.level as keyof typeof LEVEL_LABEL] ?? p.level}
          </div>
        </div>
        <span className="int-st">
          <span className={`dot ${running ? 'run' : state.tone}`} />
          {running ? 'Rodando agora' : state.label}
        </span>
      </div>
      <dl className="sl-kv">
        <dt>Último ciclo</dt>
        <dd>
          {last ? (
            <>
              há {ago(last.startedAt)} · <span className={`t-${lastTone === 'bad' ? 'bad' : 'ok'}`}>{lastWord}</span>
            </>
          ) : (
            'ainda não rodou'
          )}
        </dd>
        <dt>Achados</dt>
        <dd>
          {p.findings === 0 ? (
            'nenhum'
          ) : (
            <>
              <span className={p.openFindings > 0 ? 't-warn' : undefined}>
                {plural(p.openFindings, 'aberto', 'abertos')}
              </span>{' '}
              de {p.findings}
            </>
          )}
        </dd>
        {p.pullRequests.total > 0 ? (
          <>
            <dt>PRs</dt>
            <dd>
              {p.pullRequests.total}
              {p.pullRequests.merged > 0 ? ` · ${plural(p.pullRequests.merged, 'mergeada', 'mergeadas')}` : ''}
            </dd>
          </>
        ) : null}
        {p.spendUsd !== null ? (
          <>
            <dt>Gasto</dt>
            <dd>{money(p.spendUsd)}</dd>
          </>
        ) : null}
      </dl>
      {p.pending && armed ? (
        <div className="sl-note">
          A versão {p.version} espera você ler e ativar; até lá roda a versão {p.armedVersion}.
        </div>
      ) : null}
      <div className="sl-foot">
        <a className="btn sm" href={patrolHref(p.key)}>
          Abrir
        </a>
        {armed ? (
          <button
            type="button"
            className="btn sm"
            disabled={actions.pending || running}
            onClick={() =>
              actions.runNow(p.key).then(() => toast({ text: `Ciclo de ${p.title} começou.`, tone: 'ok' }), fail)
            }
          >
            Rodar agora
          </button>
        ) : null}
        <span className="ptl-switch">
          {armed ? 'Ativa' : 'Pausada'}
          <button
            type="button"
            className={`sw${actions.pending ? ' busy' : ''}`}
            role="switch"
            aria-checked={armed}
            aria-label={armed ? `Pausar ${p.title}` : `Ativar ${p.title}`}
            disabled={actions.pending}
            onClick={() => {
              if (armed) {
                actions.disarm(p.key).then(() => toast({ text: `${p.title} pausada.`, tone: 'ok' }), fail)
                return
              }
              // Turning on is arming, which pins the version a person read: the patrol opens on its confirmation.
              toast({ text: `Confira a versão ${p.version} e toque em Ativar.`, tone: 'info' })
              location.hash = patrolHref(p.key)
            }}
          />
        </span>
      </div>
    </article>
  )
}

/** The sentence box: one request becomes one compile run, followed below until its version is confirmed. */
function RequestBox() {
  const [text, setText] = useState('')
  const compiler = usePatrolCompile()
  const settings = useCompilerSettings()
  const toast = useToast()
  const ready = settings.value.cwd.trim() !== ''
  const submit = () =>
    compiler.compile({ request: text.trim(), settings: settings.value }).then(
      (run) => {
        setText('')
        toast({ text: 'Lendo o pedido. A patrulha aparece aqui para você confirmar.', tone: 'ok' })
        location.hash = hashWithCompile(location.hash, run.id)
      },
      (e: unknown) => toast({ text: failText(e), tone: 'danger' }),
    )
  return (
    <div className="ptl-ask glass">
      <textarea
        className="dlg-input"
        aria-label="Descreva o que vigiar"
        rows={2}
        value={text}
        placeholder="Descreva o que vigiar. Ex.: toda manhã olhe as métricas de ontem e corrija o que piorou"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // Ctrl/Cmd+Enter sends, Enter alone breaks the line (cx-env composer rule on touch keyboards).
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && ready && text.trim()) submit()
        }}
      />
      <div className="ptl-ask-foot">
        <CompilerWhere />
        <button
          type="button"
          className="btn primary sm"
          disabled={!ready || text.trim() === '' || compiler.pending}
          onClick={submit}
        >
          {compiler.pending ? 'Enviando…' : 'Criar patrulha'}
        </button>
      </div>
    </div>
  )
}

/**
 * Where the compiler reads the project, folded to one line once set. Unset, the fields show open in the box: it is
 * the one thing the compiler cannot guess. Each field saves on its own (blur or change), with a toast.
 */
function CompilerWhere() {
  const saved = useCompilerSettings()
  const machines = useMachines()
  const toast = useToast()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<CompilerSettings | null>(null)
  const value = draft ?? saved.value
  const save = (next: CompilerSettings) => {
    setDraft(null)
    if (JSON.stringify(next) === JSON.stringify(saved.value)) return
    saved.set(next).then(
      () => toast({ text: 'Local de leitura salvo.', tone: 'ok' }),
      (e: unknown) => toast({ text: failText(e), tone: 'danger' }),
    )
  }
  if (saved.value.cwd !== '' && !open) {
    return (
      <span className="ptl-where">
        Lê o projeto em <span className="mono">{saved.value.cwd}</span>
        {saved.value.machine ? ` · ${saved.value.machine}` : ''} ·{' '}
        <button type="button" onClick={() => setOpen(true)}>
          Alterar
        </button>
      </span>
    )
  }
  return (
    <div className="ptl-where-fields">
      <label>
        Pasta do projeto
        <input
          className="dlg-input"
          value={value.cwd}
          spellCheck={false}
          placeholder="C:\work\devrounds"
          onChange={(event) => setDraft({ ...value, cwd: event.target.value })}
          onBlur={() => save(value)}
        />
      </label>
      <label>
        Fila
        <input
          className="dlg-input"
          value={value.queue}
          spellCheck={false}
          onChange={(event) => setDraft({ ...value, queue: event.target.value })}
          onBlur={() => save(value)}
        />
      </label>
      <label>
        Máquina
        <select
          className="dlg-input"
          value={value.machine}
          onChange={(event) => save({ ...value, machine: event.target.value })}
        >
          <option value="">Qualquer uma com espaço</option>
          {(machines.data ?? []).map((m) => (
            <option key={m.name} value={m.name}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

/** The compile run of `?compile=`: waiting, the version it stored for confirmation, or why it made none. */
function CompileCard({ runId }: { runId: string }) {
  const run = useRun(runId)
  const close = () => {
    location.hash = hashWithCompile(location.hash, null)
  }
  const status = run.data ? compileStatus(run.data) : null
  if (run.error) return <div className="sl-err">{failText(run.error)}</div>
  if (status === null) return null
  if (status.kind === 'compiled')
    return <ConfirmVersion patrol={status.patrol} version={status.version} onClose={close} />
  return (
    <div className="slcard glass">
      {status.kind === 'waiting' ? (
        <div className="sl-note">
          Lendo o seu pedido… A versão aparece aqui para você confirmar. <a href={`#/runs/${runId}`}>Ver a execução</a>
        </div>
      ) : (
        <div className="sl-err">
          {status.kind === 'unclear'
            ? `O pedido não virou patrulha: ${status.reason}`
            : `A leitura falhou: ${status.summary}`}{' '}
          <a href={`#/runs/${runId}`}>Ver a execução</a>
        </div>
      )}
      <div className="sl-foot">
        <button type="button" className="btn sm" onClick={close}>
          Fechar
        </button>
      </div>
    </div>
  )
}

/**
 * The one confirmation: what the compiler understood, every field a run uses, and Ativar with this version, its sha
 * and the sweep and act flow versions shown. A version stored after it makes the arm fail with DR329, and the card
 * says so instead of arming something else; a flow set after the sheet loaded fails it with DR330.
 */
function ConfirmVersion({ patrol, version, onClose }: { patrol: string; version: number; onClose: () => void }) {
  const review = usePatrolReview(patrol, version)
  const actions = usePatrolActions()
  const toast = useToast()
  const r = review.data
  if (review.error) return <div className="sl-err">{failText(review.error)}</div>
  if (!r) return <div className="sl-empty glass">Lendo a versão {version}…</div>
  const latest = r.versions[0]?.version ?? version
  const flows = armFlows(r.flows)
  if (r.armedVersion === version && !flowsChanged(r)) {
    return (
      <div className="slcard glass">
        <div className="sl-note">
          {r.document.title} está ativa na versão {r.version}. <a href={patrolHref(r.key)}>Abrir</a>
        </div>
        <div className="sl-foot">
          <button type="button" className="btn sm" onClick={onClose}>
            Fechar
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="slcard glass">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Confirme: {r.document.title}</div>
          <div className="sl-sub">
            Versão {r.version}, guardada há {ago(r.createdAt)}. É isto que foi entendido.
          </div>
        </div>
      </div>
      {latest > r.version ? (
        <div className="sl-err">
          A versão {latest} chegou depois desta, então esta não pode mais ser ativada.{' '}
          <a href={patrolHref(r.key)}>Ler a versão {latest}</a>
        </div>
      ) : null}
      {flows === null ? (
        <div className="sl-err">Um fluxo desta patrulha não existe, então ela não pode ser ativada.</div>
      ) : null}
      <PatrolSheet review={r} />
      <div className="sl-foot">
        <button type="button" className="btn sm" onClick={onClose}>
          Agora não
        </button>
        <button
          type="button"
          className="btn primary sm"
          disabled={latest > r.version || flows === null || actions.pending}
          onClick={() =>
            flows &&
            actions.arm({ patrol: r.key, version: r.version, sha: r.sha, ...flows }).then(
              () => {
                toast({ text: `${r.document.title} ativa na versão ${r.version}.`, tone: 'ok' })
                location.hash = patrolHref(r.key)
              },
              (e: unknown) => toast({ text: failText(e), tone: 'danger' }),
            )
          }
        >
          Ativar versão {r.version}
        </button>
      </div>
    </div>
  )
}
