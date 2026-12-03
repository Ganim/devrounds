import { type FormEvent, useEffect, useState } from 'react'
import type { AgentBudgetJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { type BudgetInput, useAgentBudgets, useSetAgentBudget } from '../../data/resources.ts'
import { formatTokens } from '../../lib/format.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { money } from '../../ui/v2/format.ts'
import { InlineNumber, parseInlineNumber } from '../../ui/v2/InlineNumber.tsx'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import '../../ui/v2/settings-cards.css'

// Configurações › Orçamentos dos agentes (P5 IA spec §4, decision 8; moved out of the overview by P5-T71). One V2 slot
// card per job type or member with a budget: today's spend against the daily cap as a bar, the three caps edited in
// place (blank is no cap), and "Segurar"/"Liberar" in one click. A spent or held budget keeps queued runs waiting and
// lets running ones finish (a budget delays a run, it never kills one); the day is the team's time zone. Setting a
// budget is a human's only (DR453), and PUT /agent-budgets replaces the whole budget, so every write sends the three
// caps back with only the edited one changed. A new budget needs who it is for and one cap: the dashed card at the end.

type Subject = Pick<BudgetInput, 'jobType' | 'member'>
const subjectOf = (b: AgentBudgetJson): Subject =>
  b.subject.kind === 'job_type' ? { jobType: b.subject.key } : { member: b.subject.key }
const capsOf = (b: AgentBudgetJson) => ({
  usdPerDay: b.usdPerDay,
  tokensPerDay: b.tokensPerDay,
  usdPerRun: b.usdPerRun,
})

/** The share of the daily cap spent today (0 to 1), by dollars when capped, else by tokens; null without a daily cap. */
export function spentShare(b: AgentBudgetJson): number | null {
  if (b.usdPerDay !== null && b.usdPerDay > 0) return Math.min(1, b.today.usd / b.usdPerDay)
  if (b.tokensPerDay !== null && b.tokensPerDay > 0) return Math.min(1, b.today.tokens / b.tokensPerDay)
  return null
}

export function BudgetsSection(_: SettingsSectionProps) {
  const budgets = useAgentBudgets()
  const [adding, setAdding] = useState(false)
  const rows = budgets.data ?? []
  if (budgets.error && !budgets.data)
    return <div className="sl-err">Não consegui ler os orçamentos: {budgets.error.message}</div>
  if (!budgets.data) return <div className="sl-empty glass">Lendo os orçamentos…</div>
  if (rows.length === 0 && !adding)
    return (
      <EmptyState
        size="section"
        art="stack"
        title="Nenhum orçamento: os agentes gastam sem limite"
        text="Um orçamento limita quanto um tipo de trabalho ou uma pessoa pode gastar por dia. Quando acaba, o que está na fila espera o dia seguinte; o que já roda termina."
        action={{ label: 'Criar o primeiro orçamento', icon: 'plus', onClick: () => setAdding(true) }}
      />
    )
  return (
    <div className="slg cfgc-g">
      {rows.map((b) => (
        <BudgetCard key={`${b.subject.kind} ${b.subject.key}`} budget={b} />
      ))}
      <NewBudgetCard
        open={adding || rows.length === 0}
        onOpen={() => setAdding(true)}
        onDone={() => setAdding(false)}
      />
    </div>
  )
}

function stateOf(b: AgentBudgetJson): [dot: string, label: string] {
  if (b.held) return ['warn', 'Segurado']
  if (b.overBudget) return ['down', 'Gasto hoje']
  return ['ok', 'Liberado']
}

function BudgetCard({ budget: b }: { budget: AgentBudgetJson }) {
  const { set, pending } = useSetAgentBudget()
  const toast = useToast()
  const [arming, setArming] = useState(false)
  useEffect(() => {
    if (!arming) return
    const t = setTimeout(() => setArming(false), 4000)
    return () => clearTimeout(t)
  }, [arming])
  const who = b.subject.key
  const failure = (err: ApiError) => {
    toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' })
    throw err
  }
  const saveCap = (field: 'usdPerDay' | 'tokensPerDay' | 'usdPerRun') => (next: number | null) =>
    set({ ...subjectOf(b), ...capsOf(b), [field]: next }).then(
      (answer) =>
        toast({
          text: answer.budget ? `Orçamento de ${who} salvo.` : `Sem nenhum limite, o orçamento de ${who} saiu.`,
          tone: 'ok',
        }),
      failure,
    )
  const hold = () =>
    set({ ...subjectOf(b), ...capsOf(b), held: !b.held }).then(
      () =>
        toast({
          text: b.held
            ? `${who} liberado: a fila volta a andar.`
            : `${who} segurado: nada novo começa, o que já roda termina.`,
          tone: 'ok',
        }),
      (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' }),
    )
  const remove = () => {
    if (!arming) {
      setArming(true)
      return
    }
    setArming(false)
    set({ ...subjectOf(b), usdPerDay: null, tokensPerDay: null, usdPerRun: null, held: false }).then(
      () => toast({ text: `Orçamento de ${who} removido.`, tone: 'ok' }),
      (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' }),
    )
  }
  const [dot, label] = stateOf(b)
  const share = spentShare(b)
  const cap = b.usdPerDay !== null ? money(b.usdPerDay) : b.tokensPerDay !== null ? formatTokens(b.tokensPerDay) : null
  const spent = b.usdPerDay !== null || b.tokensPerDay === null ? money(b.today.usd) : formatTokens(b.today.tokens)
  return (
    <article className="slcard glass" aria-label={`Orçamento de ${who}: ${label.toLowerCase()}`}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">{who}</div>
          <div className="sl-sub">
            {b.subject.kind === 'job_type' ? 'Tipo de trabalho' : 'Pessoa que cria os trabalhos'}
          </div>
        </div>
        <span className="int-st">
          <span className={`dot ${dot}`} />
          {label}
        </span>
      </div>
      <div className="sl-steps">
        <div className="cfgc-spent">
          <span>
            Hoje <b>{spent}</b>
            {cap ? ` de ${cap}` : ''}
          </span>
          <span>{formatTokens(b.today.tokens)} tokens</span>
        </div>
        {share !== null ? (
          <div className={`cfgc-bar${b.overBudget ? ' bad' : share >= 0.8 ? ' warn' : ''}`} aria-hidden="true">
            <span style={{ width: `${Math.round(share * 100)}%` }} />
          </div>
        ) : null}
      </div>
      <dl className="sl-kv">
        <dt>Por dia</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Dólares por dia de ${who}`}
            value={b.usdPerDay}
            optional
            min={0}
            placeholder="sem limite"
            disabled={pending}
            onSave={saveCap('usdPerDay')}
          />
          US$
        </dd>
        <dt>Tokens por dia</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Tokens por dia de ${who}`}
            value={b.tokensPerDay}
            optional
            integer
            min={0}
            placeholder="sem limite"
            disabled={pending}
            onSave={saveCap('tokensPerDay')}
          />
        </dd>
        <dt>Por execução</dt>
        <dd className="cfgc-field">
          <InlineNumber
            label={`Dólares por execução de ${who}`}
            value={b.usdPerRun}
            optional
            min={0}
            placeholder="sem limite"
            disabled={pending}
            onSave={saveCap('usdPerRun')}
          />
          US$
        </dd>
      </dl>
      {b.held ? (
        <div className="sl-note">Segurado: o que está na fila espera até você liberar. O que já roda termina.</div>
      ) : b.overBudget ? (
        <div className="sl-err">O limite de hoje acabou: a fila espera até amanhã, ou aumente o limite aqui.</div>
      ) : null}
      <div className="sl-foot">
        <button type="button" className={b.held ? 'btn ink sm' : 'btn sm'} disabled={pending} onClick={hold}>
          <V2Icon name={b.held ? 'play' : 'stop'} />
          {b.held ? 'Liberar' : 'Segurar'}
        </button>
        <button type="button" className={`btn sm danger${arming ? ' armed' : ''}`} disabled={pending} onClick={remove}>
          <V2Icon name="trash" />
          {arming ? 'Remover? Clique de novo' : 'Remover'}
        </button>
      </div>
    </article>
  )
}

/** The dashed card that adds a budget: who it is for and its daily dollars, then the card above edits the rest. */
function NewBudgetCard({ open, onOpen, onDone }: { open: boolean; onOpen: () => void; onDone: () => void }) {
  const { set, pending } = useSetAgentBudget()
  const toast = useToast()
  const [kind, setKind] = useState<'jobType' | 'member'>('jobType')
  const [key, setKey] = useState('')
  const [usd, setUsd] = useState('')
  if (!open)
    return (
      <button type="button" className="slcard cfgc-add cfgc-addbtn" onClick={onOpen}>
        <V2Icon name="plus" />
        Novo orçamento
      </button>
    )
  const perDay = parseInlineNumber(usd, { min: 0 })
  const ready = key.trim() !== '' && perDay !== 'bad' && perDay !== null
  const create = (e: FormEvent) => {
    e.preventDefault()
    if (!ready) return
    const who = key.trim()
    set({
      ...(kind === 'jobType' ? { jobType: who } : { member: who }),
      usdPerDay: perDay,
      tokensPerDay: null,
      usdPerRun: null,
    }).then(
      () => {
        toast({ text: `Orçamento de ${who} criado: ${money(perDay)} por dia.`, tone: 'ok' })
        setKey('')
        setUsd('')
        onDone()
      },
      (err: ApiError) => toast({ text: `Não deu certo: ${err.message}`, tone: 'danger' }),
    )
  }
  return (
    <form className="slcard cfgc-add" aria-label="Novo orçamento" onSubmit={create}>
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Novo orçamento</div>
          <div className="sl-sub">Os outros limites você ajusta no cartão depois de criar.</div>
        </div>
      </div>
      <dl className="sl-kv">
        <dt>Para</dt>
        <dd className="cfgc-field">
          <select
            aria-label="Para quem é o orçamento"
            value={kind}
            onChange={(e) => setKind(e.target.value as 'jobType' | 'member')}
          >
            <option value="jobType">um tipo de trabalho</option>
            <option value="member">uma pessoa</option>
          </select>
        </dd>
        <dt>{kind === 'jobType' ? 'Tipo' : 'Pessoa'}</dt>
        <dd className="cfgc-field">
          <input
            className="cfgc-num cfgc-key"
            aria-label={kind === 'jobType' ? 'Tipo de trabalho' : 'Nome da pessoa'}
            placeholder={kind === 'jobType' ? 'claude-code' : 'guilherme'}
            spellCheck={false}
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </dd>
        <dt>Por dia</dt>
        <dd className="cfgc-field">
          <input
            className="cfgc-num"
            inputMode="decimal"
            aria-label="Dólares por dia"
            aria-invalid={perDay === 'bad'}
            placeholder="20"
            value={usd}
            onChange={(e) => setUsd(e.target.value)}
          />
          US$
        </dd>
      </dl>
      <div className="sl-foot">
        <button type="submit" className="btn ink sm" disabled={!ready || pending}>
          <V2Icon name="plus" />
          Criar orçamento
        </button>
        <button type="button" className="btn sm" onClick={onDone}>
          Cancelar
        </button>
      </div>
    </form>
  )
}

/** "1 gasto" in red, or "1 segurado" in amber, at the right of Orçamentos in the section list. */
export function BudgetsBadge() {
  const rows = useAgentBudgets().data ?? []
  const spent = rows.filter((b) => b.overBudget && !b.held).length
  const held = rows.filter((b) => b.held).length
  if (spent > 0) return <SettingsBadge tone="bad">{spent === 1 ? '1 gasto' : `${spent} gastos`}</SettingsBadge>
  if (held > 0) return <SettingsBadge tone="warn">{held === 1 ? '1 segurado' : `${held} segurados`}</SettingsBadge>
  return null
}
