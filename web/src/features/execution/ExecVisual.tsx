import { useEffect, useRef, useState } from 'react'
import type { BaselineJson, VisualTargetJson } from '../../data/contract.ts'
import { artifactSrc, useBaselineDecision, useVisual } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { plural } from '../../ui/v2/format.ts'
import { Chips, Status, Wait } from './parts.tsx'
import { at, type Dot } from './words.ts'

const OUTCOME: Record<string, [string, Dot]> = {
  pass: ['Igual', 'ok'],
  changed: ['Mudou', 'bad'],
  new: ['Novo', 'warn'],
}
const engineOf = (b: BaselineJson) => `${b.engine.binary} ${b.engine.revision}`

// Execução › Visual (P4-T06 gate): each target of a visual check as a V2 card, the picture a check proposed beside the
// approved one and their diff, approved in one click or rejected with the reason written right there. Approving is a
// person's (the server answers DR453 to an agent); `?target=<key>` (the dock's "Revisar") shows one target.
export function ExecVisual({ filters }: { filters: URLSearchParams }) {
  const visual = useVisual()
  const only = filters.get('target')
  const [show, setShow] = useState<'waiting' | 'all'>('waiting')
  return (
    <div className="ex">
      <div className="ex-bar">
        <Chips
          label="Alvos"
          options={[
            ['waiting', 'Aguardando decisão'],
            ['all', 'Todos'],
          ]}
          value={only ? 'all' : show}
          onPick={(v) => {
            setShow(v)
            if (only) location.hash = '#execucao/visual'
          }}
        />
        {only ? (
          <button
            type="button"
            className="chip on"
            title="Mostrar todos os alvos"
            onClick={() => {
              location.hash = '#execucao/visual'
            }}
          >
            {only} ✕
          </button>
        ) : null}
      </div>
      <Wait remote={visual}>
        {(data) => {
          const targets = data.targets.filter((t) => (only ? t.key === only : show === 'all' || t.proposed.length > 0))
          if (targets.length > 0)
            return (
              <div className="ex">
                {targets.map((t) => (
                  <Target key={t.key} target={t} />
                ))}
              </div>
            )
          if (data.targets.length === 0)
            return (
              <EmptyState
                art="browser"
                title="Nenhuma tela vigiada ainda"
                text="Uma checagem visual tira a foto de uma tela a cada mudança e compara com a aprovada. Quando algo muda, a foto nova espera sua decisão aqui."
                action={{ label: 'Ver gates', href: '#execucao/gates' }}
              />
            )
          return only ? (
            <EmptyState
              kind="filtered"
              title={`Nada de ${only} por aqui`}
              text="Esse alvo já foi decidido ou não existe mais."
              action={{ label: 'Ver todos os alvos', href: '#execucao/visual' }}
            />
          ) : (
            <EmptyState
              art="check"
              title="Nenhuma foto esperando decisão"
              text={`As ${data.targets.length} telas vigiadas batem com as fotos aprovadas.`}
              action={{ label: 'Ver todas', onClick: () => setShow('all') }}
            />
          )
        }}
      </Wait>
    </div>
  )
}

function Target({ target }: { target: VisualTargetJson }) {
  const spec = target.spec
  const [label, dot] = target.last ? (OUTCOME[target.last.outcome] ?? [target.last.outcome, '']) : ['Sem checagem', '']
  return (
    <article className="slcard glass" aria-label={target.key}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name mono">{target.key}</div>
          <div className="sl-sub">
            {spec.kind} <span className="mono">{spec.ref}</span> · {spec.width} × {spec.height} ·{' '}
            {spec.theme === 'dark' ? 'escuro' : spec.theme === 'light' ? 'claro' : spec.theme}
            {spec.fullPage ? ' · página inteira' : ''} · tolera {target.threshold} %
          </div>
        </div>
        <Status label={label} dot={dot as Dot} />
      </div>
      {target.proposed.map((p) => (
        <Proposal key={p.id} target={target} proposal={p} />
      ))}
      {target.proposed.length === 0 ? (
        target.approved.length > 0 ? (
          <div className="vb-compare">
            {target.approved.map((b) => (
              <Picture
                key={b.id}
                label={`Aprovada para ${engineOf(b)}`}
                id={b.artifact}
                note={b.decidedAt ? `em ${at(b.decidedAt)}` : undefined}
              />
            ))}
          </div>
        ) : (
          <div className="sl-note">Nenhuma foto aprovada ainda: a próxima checagem propõe a primeira.</div>
        )
      ) : null}
    </article>
  )
}

function Picture({ label, id, note }: { label: string; id: string | null; note?: string }) {
  return (
    <figure className="vb-picture">
      <figcaption>
        {label}
        {note ? ` · ${note}` : ''}
      </figcaption>
      {id ? (
        <a className="vb-frame" href={artifactSrc(id)} target="_blank" rel="noreferrer" title={`Abrir: ${label}`}>
          <img src={artifactSrc(id)} alt={label} loading="lazy" decoding="async" />
        </a>
      ) : (
        <div className="vb-frame none">Nenhuma: é a primeira foto desta tela.</div>
      )}
    </figure>
  )
}

function Proposal({ target, proposal }: { target: VisualTargetJson; proposal: BaselineJson }) {
  const toast = useToast()
  const { decide, pending } = useBaselineDecision()
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  // The reason box opens from the Rejeitar click, so the focus follows it.
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (rejecting) box.current?.focus()
  }, [rejecting])
  // The baseline the check compared with, while it is still the approved one.
  const before = target.approved.find((b) => b.id === proposal.comparedTo) ?? null
  const failed = (err: { code?: string; message: string }) =>
    toast({
      text:
        err.code === 'DR453'
          ? 'Só uma pessoa aprova uma foto: entre com a sua conta.'
          : `Não deu: ${`${err.code ?? ''} ${err.message}`.trim()}`,
      tone: 'danger',
    })
  const approve = () =>
    decide({ id: proposal.id, decision: 'approve' }).then(
      () => toast({ text: `${target.key}: foto aprovada para ${engineOf(proposal)}.`, tone: 'ok' }),
      failed,
    )
  const reject = () =>
    decide({ id: proposal.id, decision: 'reject', reason: reason.trim() }).then(() => {
      toast({ text: `${target.key}: foto rejeitada. A checagem segue vermelha até uma nova ser aprovada.`, tone: 'ok' })
      setRejecting(false)
      setReason('')
    }, failed)
  return (
    <>
      <div className="sl-sub">
        {proposal.comparedTo === null
          ? 'Primeira foto desta tela'
          : proposal.diffRatio === null
            ? 'Sem foto aprovada para comparar'
            : `${proposal.diffRatio} % dos pixels mudaram`}
        {' · '}
        {engineOf(proposal)} · run{' '}
        <a className="mono" href={`#/runs/${proposal.run}`}>
          {shortId(proposal.run)}
        </a>{' '}
        · {at(proposal.createdAt)}
      </div>
      <div className="vb-compare">
        <Picture label="Proposta" id={proposal.artifact} />
        <Picture label="Aprovada" id={before?.artifact ?? null} note={before ? engineOf(before) : undefined} />
        {proposal.diff ? <Picture label="Diferença" id={proposal.diff} note="pixels mudados em vermelho" /> : null}
      </div>
      {rejecting ? (
        <div className="ex-reason">
          <textarea
            aria-label="Por que rejeitar"
            placeholder="Por que esta foto está errada? Ex.: o botão sumiu no tema escuro."
            value={reason}
            ref={box}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      ) : null}
      <div className="sl-foot">
        {rejecting ? (
          <>
            <button type="button" className="btn sm" onClick={() => setRejecting(false)}>
              Cancelar
            </button>
            <button type="button" className="btn ink sm" disabled={pending || reason.trim() === ''} onClick={reject}>
              Rejeitar com este motivo
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn sm" disabled={pending} onClick={() => setRejecting(true)}>
              Rejeitar
            </button>
            <button type="button" className="btn ink sm" disabled={pending} onClick={approve}>
              Aprovar
            </button>
          </>
        )}
        <span className="dim">{plural(target.proposed.length, 'foto aguardando', 'fotos aguardando')}</span>
      </div>
    </>
  )
}
