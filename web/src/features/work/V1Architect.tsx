import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type BoardItemJson, endpoints } from '../../data/contract.ts'
import { type ApiError, urlOf } from '../../data/http.ts'
import { useArchitectBoard } from '../../data/resources.ts'
import { useArchitectWrites, useTriageWrites } from '../../data/work.ts'
import {
  useV1Toast,
  V1FoldBody,
  V1Grow,
  V1Icon,
  V1ListEmpty,
  type V1Panel,
  V1PanelNote,
  V1PanelTitle,
} from '../../ui/v1/kit.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { md } from '../../ui/v2/md.ts'
import { answersOf } from './work.ts'

// The Agentes screen (P5-T53): cx-env page.html @7d69dd2 `architectScreen`, `boardSectionsHtml`, `boardItemHtml`,
// `boardComposerPanel` as the same DOM, classes and words, over DevRounds' triage (control-plane planning/architect.ts):
// an item is a task with a kind, the triager is the project's `triage` flow, and "Executar rota" / "Virar tarefa"
// promote the task to its delivery flow. Every rule is the server's; a refusal is a toast, as in the panel.

const STATUS: Record<string, string> = {
  new: 'Novo',
  triaged: 'Triado',
  planning: 'Planejando',
  plan_ready: 'Plano pronto',
  answering: 'Investigando',
  answered: 'Respondido',
  needs_input: 'Aguardando você',
  in_terminal: 'No terminal',
  pr_open: 'PR aberta',
  done: 'Concluído',
  discarded: 'Descartado',
}
// cx-env's kinds, and DevRounds' two of its own (planning/triage.ts ITEM_KINDS).
const KIND: Record<string, string> = {
  bug: 'Bug',
  visual: 'Visual',
  feature: 'Feature',
  question: 'Pergunta',
  other: 'Outro',
  idea: 'Ideia',
  chore: 'Manutenção',
}
const DOT: Record<string, string> = {
  planning: 'warn',
  triaged: 'info',
  plan_ready: 'ok',
  answering: 'info',
  answered: 'ok',
  needs_input: 'warn',
  in_terminal: 'info',
  pr_open: 'ok',
}
const SECTIONS = [
  { id: 'waiting', label: 'Aguardando triagem', statuses: ['new', 'planning'], open: true },
  { id: 'ready', label: 'Pronto para rodar', statuses: ['triaged', 'plan_ready'], open: true },
  { id: 'answered', label: 'Respondidos', statuses: ['needs_input', 'answered'], open: true },
  { id: 'running', label: 'Em andamento', statuses: ['answering', 'in_terminal'], open: true },
  { id: 'pr', label: 'PR aberta', statuses: ['pr_open'], open: true },
  { id: 'finished', label: 'Encerrados', statuses: ['done', 'discarded'], open: false },
]
const BLOCK: Record<string, string> = {
  QUEUED: 'Na fila para executar',
  RUN_PARKED: 'O fluxo parou; abra a execução para ver o motivo',
  FLOW_ERROR: 'Não foi possível iniciar o fluxo',
}
const RUN_WORD: Record<string, string> = { running: 'rodando', done: 'concluído', parked: 'parou', cancelled: 'parou' }
const PR_STATE: Record<string, string> = { open: 'aberta', merged: 'mergeada', closed: 'fechada' }
// DevRounds' CI words to cx-env's chip classes and labels.
const CI_CLASS: Record<string, string> = { success: 'pass', failure: 'fail', pending: 'pending' }
const CI_LABEL: Record<string, string> = { pass: 'CI verde', fail: 'CI vermelho', pending: 'CI rodando' }
const THREAD_STATUSES = ['answering', 'answered', 'needs_input']
const AUTO_ON =
  'Executar automaticamente. Ligado: a rota proposta roda sozinha, respeitando RAM, limites e a trava de terminais'
const AUTO_OFF = 'Executar automaticamente. Desligado: use «Executar rota» em cada item'

// Kept outside the render, as cx-env keeps its Sets: a live redraw leaves open cards and folds as they were.
const sectionOpen = new Map<string, boolean>()
const textOpen = new Set<string>()
const replyDrafts = new Map<string, string>()

const errorText = (e: unknown) => (e as ApiError)?.message ?? String(e)

function Md({ text, className }: { text: string; className: string }) {
  return <div className={className}>{htmlOf(md(text))}</div>
}

/** cx-env's "● TAG → ● #PR" chip (`tagPrChip` + `prChip`), with the flow run and nothing for the terminal. */
function Links({ item }: { item: BoardItemJson }) {
  if (item.kind === 'question' && THREAD_STATUSES.includes(item.status)) return null
  const pr = item.pr
  const ci = pr ? (pr.state === 'merged' ? 'merged' : (CI_CLASS[pr.ci ?? ''] ?? '')) : ''
  const prChip = pr ? (
    <span className="prs">
      <a
        className={pr.state}
        href={pr.url ?? undefined}
        target={pr.url ? '_blank' : undefined}
        rel={pr.url ? 'noreferrer' : undefined}
        title={[
          `PR #${pr.number}`,
          PR_STATE[pr.state] ?? pr.state,
          pr.ci ? CI_LABEL[CI_CLASS[pr.ci]] : 'CI sem leitura',
          pr.title,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <span className={`ci ${ci}`} />#{pr.number}
      </a>
    </span>
  ) : null
  const chip = item.tag ? (
    <span className="tchip cur" title="Card e PR deste item">
      {item.tag}
      {prChip ? (
        <>
          <span className="arrow">→</span>
          {prChip}
        </>
      ) : null}
    </span>
  ) : (
    prChip
  )
  const run = item.run
  return (
    <>
      {chip}
      {run ? (
        <button
          type="button"
          className="btn sm"
          title="Execução do fluxo de entrega"
          onClick={() => {
            location.hash = `#/flows?run=${encodeURIComponent(run.id)}`
          }}
        >
          {`Fluxo #${run.id.slice(0, 4)}${RUN_WORD[run.status] ? ` · ${RUN_WORD[run.status]}` : ''}`}
        </button>
      ) : null}
    </>
  )
}

function RoutePill({ item }: { item: BoardItemJson }) {
  if (item.status === 'answered')
    return (
      <span className="bpill ok" title="Já tem resposta: abra o card para ler">
        Resposta
      </span>
    )
  if (item.status === 'needs_input')
    return (
      <span className="bpill" title="O triador fez uma pergunta: abra o card para responder">
        Pergunta para você
      </span>
    )
  const route = item.proposedRoute
  if (!route) return null
  const label =
    route.kind === 'group'
      ? `Grupo ${route.groupId}`
      : route.kind === 'attach'
        ? `Anexar a ${route.task}`
        : 'Terminal novo'
  return (
    <span className="bpill" title={route.reason}>
      {label}
    </span>
  )
}

function ItemBody({ item, closed }: { item: BoardItemJson; closed: boolean }) {
  const toast = useV1Toast()
  const { answer, promote } = useTriageWrites(item.id)
  const { close, runGroup, attach } = useArchitectWrites()
  const board = useArchitectBoard().data?.items ?? []
  const [busy, setBusy] = useState<string | null>(null)
  const [, redraw] = useState(0)
  const doing = async (key: string, work: () => Promise<unknown>, ok: string | null, label: string) => {
    if (busy) return
    setBusy(key)
    try {
      await work()
      if (ok) toast(ok, 'ok')
    } catch (e) {
      toast(`${label}: ${errorText(e)}`)
    } finally {
      setBusy(null)
    }
  }
  const long = item.text.split('\n').length > 4 || item.text.length > 280
  const open = textOpen.has(item.id)
  const discard = (
    <button
      type="button"
      className="btn small"
      disabled={busy !== null}
      onClick={() => doing('discard', () => close.write({ task: item.id, verb: 'discard' }), null, 'Descartar')}
    >
      Descartar
    </button>
  )
  const route = item.proposedRoute
  const runnable = route && (item.status === 'triaged' || item.status === 'plan_ready')
  // cx-env runs a group item as its whole group; here that is every member still waiting to run.
  const members =
    route?.kind === 'group'
      ? board
          .filter(
            (i) =>
              i.proposedRoute?.kind === 'group' &&
              i.proposedRoute.groupId === route.groupId &&
              (i.status === 'triaged' || i.status === 'plan_ready'),
          )
          .map((i) => i.id)
      : []
  const runRoute = () => {
    if (route?.kind === 'group')
      return doing(
        'run',
        () => runGroup.write({ tasks: members, flow: 'task-to-pr' }),
        `Grupo ${route.groupId}: ${plural(members.length, 'item', 'itens')} em execução.`,
        'Executar grupo',
      )
    if (route?.kind === 'attach') {
      const body = [item.title, item.text, item.plan ? `Plano:\n${item.plan}` : ''].filter(Boolean).join('\n\n')
      return doing(
        'run',
        () => attach.write({ session: route.sessionId, task: item.id, body }),
        `Item enviado ao terminal de ${route.task}.`,
        'Anexar',
      )
    }
    return doing(
      'run',
      () => promote.write({ flow: 'task-to-pr' }),
      'Terminal aberto para executar a rota.',
      'Executar rota',
    )
  }
  const actions = closed ? null : item.status === 'answered' || item.status === 'needs_input' ? (
    <div className="bact">
      {discard}
      <span className="bgroup">
        <button
          type="button"
          className="btn small"
          disabled={busy !== null}
          onClick={() =>
            doing('resolve', () => close.write({ task: item.id, verb: 'resolve' }), 'Resolvido.', 'Resolvido')
          }
        >
          Resolvido
        </button>
        {item.status === 'answered' ? (
          <button
            type="button"
            className="btn sm primary"
            disabled={busy !== null}
            onClick={() =>
              doing(
                'promote',
                () => promote.write({ flow: 'task-to-pr' }),
                'Virou tarefa: segue o fluxo normal.',
                'Virar tarefa',
              )
            }
          >
            Virar tarefa
          </button>
        ) : null}
      </span>
    </div>
  ) : (
    <div className="bact">
      {discard}
      {runnable ? (
        <button type="button" className="btn sm primary" disabled={busy !== null} onClick={() => void runRoute()}>
          {route.kind === 'group' ? 'Executar grupo' : 'Executar rota'}
        </button>
      ) : null}
    </div>
  )
  const reply = async (area: HTMLTextAreaElement | null) => {
    const text = (area?.value ?? replyDrafts.get(item.id) ?? '').trim()
    if (text === '') return
    const version = item.thread.filter((m) => m.role === 'triager').length
    // The board has a single box, as cx-env V1; a numbered reply answers each question on its own (answersOf).
    const questions = Math.max(
      1,
      item.thread
        .at(-1)
        ?.text.split('\n')
        .filter((l) => /^\d+\. /.test(l)).length ?? 1,
    )
    await doing(
      'reply',
      async () => {
        await answer.write({ version, answers: answersOf(text, questions) })
        replyDrafts.delete(item.id)
        if (area) area.value = ''
      },
      'Resposta enviada ao triador.',
      'Responder',
    )
  }
  const replyRef = useRef<HTMLTextAreaElement>(null)
  const block = item.blockedReason?.split(':')[0].trim()
  return (
    <div className="bbody">
      {item.text !== '' ? (
        <>
          <Md text={item.text} className={`btext lmd${long && !open ? ' clamp' : ''}`} />
          {long ? (
            <button
              type="button"
              className="blink"
              onClick={() => {
                if (open) textOpen.delete(item.id)
                else textOpen.add(item.id)
                redraw((n) => n + 1)
              }}
            >
              {open ? 'ver menos' : 'ver mais'}
            </button>
          ) : null}
        </>
      ) : null}
      {item.attachments.length > 0 ? (
        <div className="bshots">
          {item.attachments.map((a) => {
            const url = urlOf(endpoints.attachment, { task: item.id, id: a.id })
            return a.mediaType.startsWith('image/') ? (
              <a key={a.id} href={url} target="_blank" rel="noreferrer">
                <img src={url} alt="print do item" loading="lazy" />
              </a>
            ) : (
              <a key={a.id} className="chip" href={url} target="_blank" rel="noreferrer">
                <V1Icon name="file" />
                {a.name}
              </a>
            )
          })}
        </div>
      ) : null}
      {THREAD_STATUSES.includes(item.status) ? (
        <>
          {item.thread.length > 0 ? (
            item.thread.map((m) => (
              <div key={`${m.role}-${m.at}`} className="banswer lmd">
                <div className="dim">{`${m.role === 'user' ? 'Você' : 'Triador'} · há ${ago(m.at)}`}</div>
                {htmlOf(md(m.text))}
              </div>
            ))
          ) : (
            <div className="banswer lmd">
              <span className="dim">Sem texto de resposta.</span>
            </div>
          )}
          {item.status === 'answering' ? (
            <div className="dim">O triador está investigando…</div>
          ) : (
            <div className="lcompose">
              <textarea
                ref={replyRef}
                rows={2}
                maxLength={6000}
                placeholder="Responder ao triador…"
                defaultValue={replyDrafts.get(item.id) ?? ''}
                onChange={(e) => replyDrafts.set(item.id, e.target.value)}
              />
              <div className="lcrow">
                <V1Grow />
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy === 'reply'}
                  onClick={() => void reply(replyRef.current)}
                >
                  Responder
                </button>
              </div>
            </div>
          )}
        </>
      ) : null}
      {item.kind === 'feature' && item.plan ? (
        <details className="fold">
          <summary>
            Plano
            <span className="chev">
              <V1Icon name="chevron" />
            </span>
          </summary>
          <V1FoldBody>
            <Md text={item.plan} className="lmd" />
          </V1FoldBody>
        </details>
      ) : null}
      {block ? <div className="bblock">{BLOCK[block] ?? block}</div> : null}
      {actions}
    </div>
  )
}

function Item({ item, expanded, onToggle }: { item: BoardItemJson; expanded: boolean; onToggle: () => void }) {
  const label = item.status === 'in_terminal' && item.run ? 'Em execução' : (STATUS[item.status] ?? item.status)
  const closed = item.status === 'done' || item.status === 'discarded'
  // cx-env's head is a `div role=button` (two lines with links inside, so not a <button>): its role and listeners are
  // bound natively, as the V2 port does for its delegated clicks.
  const head = useRef<HTMLDivElement>(null)
  const toggle = useRef(onToggle)
  toggle.current = onToggle
  useEffect(() => {
    const el = head.current
    if (!el) return
    el.setAttribute('role', 'button')
    el.tabIndex = 0
    const onClick = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('button, a')) toggle.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return
      e.preventDefault()
      toggle.current()
    }
    el.addEventListener('click', onClick)
    el.addEventListener('keydown', onKey)
    return () => {
      el.removeEventListener('click', onClick)
      el.removeEventListener('keydown', onKey)
    }
  }, [])
  useEffect(() => {
    head.current?.setAttribute('aria-expanded', String(expanded))
  }, [expanded])
  const line2: ReactNode[] = []
  if (item.kind) line2.push(<span key="kind">{KIND[item.kind] ?? item.kind}</span>)
  line2.push(<RoutePill key="route" item={item} />)
  if (item.status === 'new' && item.deliveredAt === null)
    line2.push(
      <span key="queue" title="Ainda não entregue ao triador: ele entra no próximo contato com o triador aberto">
        na fila
      </span>,
    )
  line2.push(<Links key="links" item={item} />)
  if (item.blockedReason)
    line2.push(
      <span key="blocked" className="bblockico" title={item.blockedReason}>
        <V1Icon name="alert" />
      </span>,
    )
  return (
    <div className={`card bitem${closed ? ' closed' : ''}${expanded ? ' open' : ''}`}>
      <div className="bhead" ref={head}>
        <div className="bl1">
          <span className={`dot ${DOT[item.status] ?? ''}`} title={label} role="img" aria-label={label} />
          <div className="ttl">{item.title || 'Sem texto'}</div>
          <span className="when">{`há ${ago(item.createdAt)}`}</span>
        </div>
        <div className="bl2">{line2}</div>
      </div>
      {expanded ? <ItemBody item={item} closed={closed} /> : null}
    </div>
  )
}

function Sections({ items }: { items: BoardItemJson[] }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const toggle = (id: string) =>
    setExpanded((now) => {
      const next = new Set(now)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return (
    <div>
      {SECTIONS.map((section) => {
        const finished = section.id === 'finished'
        const inSection = items
          .filter((i) => section.statuses.includes(i.status))
          .sort((a, b) => (finished ? b.updatedAt - a.updatedAt : b.createdAt - a.createdAt))
        if (inSection.length === 0) return null
        return (
          <details
            key={section.id}
            className="fold bsec"
            open={sectionOpen.get(section.id) ?? section.open}
            onToggle={(e) => sectionOpen.set(section.id, e.currentTarget.open)}
          >
            <summary>
              {section.label} <span className="n">{`· ${inSection.length}`}</span>
              <span className="chev">
                <V1Icon name="chevron" />
              </span>
            </summary>
            <div className="boardlist">
              {inSection.map((item) => (
                <Item key={item.id} item={item} expanded={expanded.has(item.id)} onToggle={() => toggle(item.id)} />
              ))}
            </div>
          </details>
        )
      })}
    </div>
  )
}

/** The screen in `#screen`: head, the triager's line with Auto, the empty line, the sections. */
export function V1Architect() {
  const board = useArchitectBoard()
  const toast = useV1Toast()
  const { launch, autoRun } = useArchitectWrites()
  const summary = board.data?.summary ?? { open: 0, triager: null, autoRun: false, triageFlow: false }
  const items = board.data?.items ?? []
  const open = items.filter((i) => i.status !== 'done' && i.status !== 'discarded')
  const alive = summary.triager !== null
  const explain = alive
    ? 'Lê cada item e decide para onde ele vai. Abre sozinho quando você manda um item.'
    : 'Lê cada item e decide para onde ele vai. Abre sozinho quando você manda um item. Fechado agora: os itens ficam guardados até ele abrir.'
  const triager = summary.triager
  const onLaunch = async () => {
    try {
      await launch.write()
      toast('Abrindo o triador.', 'ok')
    } catch (e) {
      toast(`Abrir o triador: ${errorText(e)}`)
    }
  }
  const onAuto = async () => {
    const on = !summary.autoRun
    try {
      await autoRun.write(on)
      toast(
        on
          ? 'Execução automática ligada: o que já está proposto entra na fila.'
          : 'Execução automática desligada: use «Executar rota».',
        'ok',
      )
    } catch (e) {
      toast(`Executar automaticamente: ${errorText(e)}`)
    }
  }
  return (
    <>
      <div className="head">
        <div>
          <h1>Architect</h1>
          <div className="sub">{plural(summary.open, 'item aberto', 'itens abertos')}</div>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="btn sm primary board-add"
          aria-label="Novo item"
          title="Novo item"
          onClick={() => {
            location.hash = '#architect/new'
          }}
        >
          <V1Icon name="plus" />
          <span className="lbl">Novo item</span>
        </button>
      </div>
      <div className="btriage" title={explain}>
        <span className={`dot ${alive ? 'live' : 'down'}`} />
        <span className="state">{alive ? 'Triador aberto · Opus' : 'Triador fechado'}</span>
        {triager ? (
          <button
            type="button"
            className="blink"
            onClick={() => {
              location.hash = `#/flows?run=${encodeURIComponent(triager.runId)}`
            }}
          >
            Ver
          </button>
        ) : (
          <button type="button" className="blink" disabled={launch.pending} onClick={() => void onLaunch()}>
            Reabrir
          </button>
        )}
        <span className="auto">
          <span>Auto</span>
          <button
            type="button"
            className="sw"
            role="switch"
            aria-checked={summary.autoRun}
            aria-label="Executar automaticamente"
            disabled={autoRun.pending}
            title={summary.autoRun ? AUTO_ON : AUTO_OFF}
            onClick={() => void onAuto()}
          />
        </span>
      </div>
      {open.length === 0 ? (
        <V1ListEmpty>
          O quadro está em branco. Toque em «Novo item» e jogue aqui um bug, um ajuste visual, uma ideia ou um print.
        </V1ListEmpty>
      ) : null}
      <Sections items={items} />
    </>
  )
}

/** cx-env's `boardComposerPanel`: the head and lead line of the side panel, over the composer `foot` (app's choice). */
export function architectPanel(alive: boolean, onClose: () => void, foot: ReactNode): V1Panel {
  return {
    head: (
      <>
        <V1PanelTitle kicker="Architect" title="Novo item" />
        <button type="button" className="iconbtn" title="Fechar" onClick={onClose}>
          <V1Icon name="close" />
        </button>
      </>
    ),
    body: (
      <V1PanelNote>
        {`Jogue aqui qualquer coisa: bug, ajuste visual, ideia, print, voz. ${alive ? 'O triador já está aberto e vai ler.' : 'O triador não está aberto: o item fica guardado até você abri-lo.'}`}
      </V1PanelNote>
    ),
    foot,
  }
}
