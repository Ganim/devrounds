import { Fragment, useState } from 'react'
import type { ConventionsSummaryJson, ConventionsVersionJson } from '../../data/contract.ts'
import {
  useConventions,
  useConventionsDecision,
  useConventionsDiff,
  useConventionsVersion,
} from '../../data/resources.ts'
import { bySection, type DiffEntry, diffEntries } from '../../lib/conventions.ts'
import { EmptyState, ErrorBox, Loading, useToast } from '../../ui/index.ts'
import { ago } from '../../ui/v2/format.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import './conventions.css'

type Doc = ConventionsVersionJson['document']
type Rule = Doc['rules'][number]
type Fact = NonNullable<Doc['facts']>[number]
type Evidence = Rule['evidence'][number]

// conventions/file.ts severities: a `block` rule fails the gate, a `warn` rule only reports; a stored document keeps
// what was proposed, and an omitted severity is warn.
const severityOf = (r: Pick<Rule, 'severity'>) => (r.severity === 'block' ? 'block' : 'warn')
const SECTION: Record<string, string> = { Always: 'Sempre', Never: 'Nunca' }
const CHECK: Record<string, string> = {
  judgment: 'revisão do agente',
  pattern: 'padrão no código',
  path: 'caminho de arquivo',
  job_type: 'job dedicado',
}
const FILTERS = [
  { id: 'todas', label: 'Todas' },
  { id: 'bloqueiam', label: 'Bloqueiam' },
  { id: 'avisam', label: 'Avisam' },
  { id: 'fatos', label: 'Fatos' },
] as const
type Filter = (typeof FILTERS)[number]['id']
const VERB: Record<DiffEntry['verb'], { label: string; tone: string }> = {
  added: { label: 'Nova', tone: 'ok' },
  changed: { label: 'Alterada', tone: 'warn' },
  removed: { label: 'Removida', tone: 'bad' },
}
const FIELD: Record<string, string> = {
  title: 'título',
  why: 'motivo',
  severity: 'gravidade',
  check: 'verificação',
  section: 'seção',
  evidence: 'evidências',
  text: 'texto',
}

/** `code` spans in a rule's title or reason, as the document writes them in backticks. */
function Ticks({ text }: { text: string }) {
  // Odd pieces sit between backticks; each piece is keyed by where it starts in the text.
  let at = 0
  const pieces = text.split('`').map((part, n) => {
    const piece = { part, code: n % 2 === 1, start: at }
    at += part.length + 1
    return piece
  })
  return (
    <>
      {pieces.map((p) => (p.code ? <code key={p.start}>{p.part}</code> : <Fragment key={p.start}>{p.part}</Fragment>))}
    </>
  )
}

/**
 * Configurações › Projeto › Convenções (P5-T72): the rules agents follow in this project, as cards grouped by section,
 * and a proposed version on top with its diff and the two decisions. Approving is one click; rejecting asks for the
 * reason inline, since the server refuses a blank one (DR104). Deciding stays a human's: the server refuses an agent's
 * token (DR453), whatever the page shows. The filter lives in the hash (`?ver=bloqueiam`).
 */
export function ConventionsPage({ query = new URLSearchParams() }: { query?: URLSearchParams }) {
  const summary = useConventions()
  const s = summary.data
  return (
    <Loading data={s} error={summary.error}>
      {s && !s.active && !s.proposal ? (
        <EmptyState
          art="document"
          title="Nenhuma convenção neste projeto"
          text="Quando um agente lê o repositório e propõe as regras que todos devem seguir, a versão aparece aqui para você aprovar. Aprovada, ela vai para o AGENTS.md e vale para todo agente."
          action={{ label: 'Abrir o plano', icon: 'kanban', href: '#plano/quadro' }}
        />
      ) : (
        <div className="cv">
          {s?.proposal ? <Proposal proposal={s.proposal} active={s.active?.version ?? null} /> : null}
          {s?.active ? <Active query={query} /> : null}
        </div>
      )}
    </Loading>
  )
}

function Active({ query }: { query: URLSearchParams }) {
  const view = useConventionsVersion('active')
  const v = view.data
  const filter = (FILTERS.find((f) => f.id === query.get('ver'))?.id ?? 'todas') as Filter
  const pick = (id: Filter) => {
    const next = new URLSearchParams(query)
    if (id === 'todas') next.delete('ver')
    else next.set('ver', id)
    location.hash = settingsHref('convencoes', undefined, next)
  }
  return (
    <Loading data={v} error={view.error}>
      {v ? (
        <>
          <div className="cv-version">
            <span className="chip ok">
              <span className="dot" />
              Versão {v.version} em vigor
            </span>
            <span className="cv-meta">
              Aprovada por {v.decidedBy} há {ago(v.decidedAt ?? v.proposedAt)} · proposta por {v.proposedBy} em {v.task}{' '}
              · vale para {v.document.targets.map((t) => t.path).join(', ')}
            </span>
            {v.reason ? (
              <span className="cv-reason">
                <Ticks text={v.reason} />
              </span>
            ) : null}
          </div>
          <RuleList doc={v.document} filter={filter} onPick={pick} />
        </>
      ) : null}
    </Loading>
  )
}

function RuleList({ doc, filter, onPick }: { doc: Doc; filter: Filter; onPick: (id: Filter) => void }) {
  const facts = doc.facts ?? []
  const counts: Record<Filter, number> = {
    todas: doc.rules.length,
    bloqueiam: doc.rules.filter((r) => severityOf(r) === 'block').length,
    avisam: doc.rules.filter((r) => severityOf(r) === 'warn').length,
    fatos: facts.length,
  }
  const rules =
    filter === 'fatos'
      ? []
      : doc.rules.filter((r) => filter === 'todas' || severityOf(r) === (filter === 'bloqueiam' ? 'block' : 'warn'))
  const shownFacts = filter === 'todas' || filter === 'fatos' ? facts : []
  return (
    <>
      <div className="seg cv-seg" role="tablist" aria-label="Filtrar regras">
        {FILTERS.filter((f) => f.id !== 'fatos' || facts.length > 0).map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={filter === f.id}
            className={filter === f.id ? 'on' : undefined}
            onClick={() => onPick(f.id)}
          >
            {f.label} <span className="cv-n">{counts[f.id]}</span>
          </button>
        ))}
      </div>
      {rules.length === 0 && shownFacts.length === 0 ? (
        <EmptyState
          kind="filtered"
          size="section"
          title="Nenhuma regra com este filtro"
          action={{ label: 'Ver todas', onClick: () => onPick('todas') }}
        />
      ) : null}
      {bySection(rules).map(([section, list]) => (
        <section key={section} className="cv-group" aria-label={SECTION[section] ?? section}>
          <h3 className="cv-k">{SECTION[section] ?? section}</h3>
          <div className="cv-cards">
            {list.map((r) => (
              <RuleCard key={r.key} rule={r} />
            ))}
          </div>
        </section>
      ))}
      {bySection(shownFacts).map(([section, list]) => (
        <section key={`fact ${section}`} className="cv-group" aria-label={`Fatos · ${section}`}>
          <h3 className="cv-k">Fatos · {SECTION[section] ?? section}</h3>
          <div className="cv-cards">
            {list.map((f) => (
              <FactCard key={f.key} fact={f} />
            ))}
          </div>
        </section>
      ))}
    </>
  )
}

function RuleCard({ rule: r }: { rule: Rule }) {
  const severity = severityOf(r)
  return (
    <article className={`cv-card${severity === 'block' ? ' block' : ''}`}>
      <header className="cv-card-head">
        <h4>
          <Ticks text={r.title} />
        </h4>
        <span className={`chip ${severity === 'block' ? 'bad' : 'warn'}`}>
          {severity === 'block' ? 'Bloqueia o gate' : 'Avisa'}
        </span>
      </header>
      <p className="cv-why">
        <Ticks text={r.why} />
      </p>
      <div className="cv-foot">
        <span className="cv-check">
          {CHECK[r.check.kind] ?? r.check.kind}
          {r.check.kind === 'job_type' ? ` · ${r.check.enforced_by}` : ''}
        </span>
        <EvidenceList evidence={r.evidence} />
      </div>
    </article>
  )
}

function FactCard({ fact: f }: { fact: Fact }) {
  return (
    <article className="cv-card">
      <p className="cv-why cv-fact">
        <Ticks text={f.text} />
      </p>
      <div className="cv-foot">
        <EvidenceList evidence={f.evidence} />
      </div>
    </article>
  )
}

/** "3 evidências" that opens, in place, each file and the excerpt that backs the rule. */
function EvidenceList({ evidence }: { evidence: Evidence[] }) {
  const [open, setOpen] = useState(false)
  if (evidence.length === 0) return null
  return (
    <div className={`cv-ev${open ? ' open' : ''}`}>
      <button type="button" className="cv-ev-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {evidence.length === 1 ? '1 evidência' : `${evidence.length} evidências`}
        <V2Icon name="chevronDown" />
      </button>
      {open ? (
        <ul>
          {evidence.map((e) => (
            <li key={`${e.path} ${e.excerpt ?? ''}`}>
              <code>{e.path}</code>
              {e.excerpt ? <q>{e.excerpt}</q> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function Proposal({
  proposal,
  active,
}: {
  proposal: NonNullable<ConventionsSummaryJson['proposal']>
  active: number | null
}) {
  const diff = useConventionsDiff(proposal.version)
  const proposed = useConventionsVersion(proposal.version)
  const current = useConventionsVersion('active')
  const d = diff.data
  const entries = d ? diffEntries(d) : []
  // A removed item is only in the active version, the rest in the proposed one; the proposed wording wins.
  const titles = new Map<string, string>(
    [current.data?.document, proposed.data?.document].flatMap((doc) =>
      [...(doc?.rules ?? []), ...(doc?.facts ?? [])].map((x): [string, string] => [
        x.key,
        'title' in x ? x.title : x.text,
      ]),
    ),
  )
  const toast = useToast()
  const { decide, pending, error } = useConventionsDecision()
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  // The server answers DR310 for it (conventions/service.ts decide); the button says so before the click.
  const stale = proposal.basedOn !== active
  const from = (n: number | null) => (n === null ? 'nenhuma versão' : `a versão ${n}`)
  const approve = () =>
    decide({ version: proposal.version, decision: 'approve' }).then(
      () => toast({ text: `Versão ${proposal.version} das convenções em vigor.`, tone: 'ok' }),
      () => undefined,
    )
  const reject = () =>
    decide({ version: proposal.version, decision: 'reject', reason }).then(
      () => {
        toast({ text: `Proposta ${proposal.version} rejeitada; a versão em vigor continua.`, tone: 'ok' })
        setRejecting(false)
        setReason('')
      },
      () => undefined,
    )
  const counts = d
    ? [
        d.added.length ? `${d.added.length} ${d.added.length === 1 ? 'nova' : 'novas'}` : '',
        d.changed.length ? `${d.changed.length} ${d.changed.length === 1 ? 'alterada' : 'alteradas'}` : '',
        d.removed.length ? `${d.removed.length} ${d.removed.length === 1 ? 'removida' : 'removidas'}` : '',
      ].filter(Boolean)
    : []
  return (
    <section className="cv-prop" aria-label={`Proposta ${proposal.version}`}>
      <header className="cv-prop-head">
        <div>
          <h3>Versão {proposal.version} esperando sua decisão</h3>
          <p className="cv-meta">
            Proposta por {proposal.proposedBy} em {proposal.task} há {ago(proposal.proposedAt)}, a partir de{' '}
            {from(proposal.basedOn)}.
          </p>
        </div>
        {counts.length > 0 ? (
          <div className="chips">
            {counts.map((c) => (
              <span key={c} className="chip">
                {c}
              </span>
            ))}
          </div>
        ) : null}
      </header>
      {stale ? (
        <p className="cv-stale">
          Ela parte de {from(proposal.basedOn)}, mas {active === null ? 'nenhuma está' : `a versão ${active} está`} em
          vigor, então não dá para aprovar. Rejeite esta e peça uma nova proposta a partir da versão em vigor.
        </p>
      ) : null}
      <Loading data={d} error={diff.error}>
        {d ? (
          <ul className="cv-diff">
            {entries.map((e) => (
              <li key={`${e.verb} ${e.key}`}>
                <span className={`chip ${VERB[e.verb].tone}`}>{VERB[e.verb].label}</span>
                <span className="cv-diff-text">
                  <Ticks text={titles.get(e.key) ?? e.key} />
                  {e.fields.length > 0 ? (
                    <span className="cv-diff-fields"> · mudou {e.fields.map((f) => FIELD[f] ?? f).join(', ')}</span>
                  ) : null}
                </span>
                {e.item === 'rule' && e.severity === 'block' ? <span className="chip bad">Bloqueia</span> : null}
              </li>
            ))}
            {d.targets.added.map((path) => (
              <li key={`+${path}`}>
                <span className="chip ok">Novo arquivo</span>
                <code>{path}</code>
              </li>
            ))}
            {d.targets.removed.map((path) => (
              <li key={`-${path}`}>
                <span className="chip bad">Arquivo removido</span>
                <code>{path}</code>
              </li>
            ))}
            {entries.length + d.targets.added.length + d.targets.removed.length === 0 ? (
              <li className="cv-meta">Só a ordem mudou.</li>
            ) : null}
          </ul>
        ) : null}
      </Loading>
      {rejecting ? (
        <div className="cv-reject">
          <label htmlFor="cv-reason">Por que rejeitar? Fica guardado com a proposta.</label>
          <textarea
            id="cv-reason"
            rows={2}
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      ) : null}
      <ErrorBox error={error} />
      <footer className="cv-actions">
        {rejecting ? (
          <>
            <button type="button" className="btn" disabled={pending} onClick={() => setRejecting(false)}>
              Cancelar
            </button>
            <button type="button" className="btn danger" disabled={pending || reason.trim() === ''} onClick={reject}>
              Rejeitar versão {proposal.version}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn" disabled={pending} onClick={() => setRejecting(true)}>
              Rejeitar
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={pending || stale}
              title={stale ? 'Não parte da versão em vigor' : undefined}
              onClick={approve}
            >
              Aprovar versão {proposal.version}
            </button>
          </>
        )}
      </footer>
    </section>
  )
}
