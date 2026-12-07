import {
  type ComponentType,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { FlowRunSummaryJson, PlanView, PullRequestJson, TaskView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import {
  mergePullRequestOf,
  requestReviewOf,
  startPullRequestRoundOf,
  useFlow,
  useFlowBoard,
  useMemberPref,
  usePlan,
  usePullRequestConflicts,
  usePullRequests,
  useReviewRequest,
  useSessions,
  useTaskFlowRuns,
  useTraceRun,
  useTraceTagRuns,
} from '../../data/resources.ts'
import { useWorkWrites } from '../../data/work.ts'
import { MERGE_METHOD_PREF, methodOf } from '../../lib/merge.ts'
import { taskStateWord } from '../../lib/tones.ts'
import { traceCount, traceDur } from '../../lib/trace-format.ts'
import { useToast } from '../../ui/index.ts'
import { BOARD_COLORS } from '../../ui/v2/board-colors.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { V2Dialog } from '../../ui/v2/Dialog.tsx'
import { dkCard, dkStats } from '../../ui/v2/detail-kit.ts'
import { ago, plural } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { V2_ICONS } from '../../ui/v2/icons.ts'
import { esc, md } from '../../ui/v2/md.ts'
import { prStrip, useMergeBox } from '../../ui/v2/merge-box.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import {
  type BoardColumn,
  type BoardItem,
  boardItems,
  CLOSED_PREF,
  type ClosedTasks,
  COLUMNS_PREF,
  type Conflicts,
  cardState,
  columnsOf,
  conflictPeers,
  conflictsOf,
  DRAWER_SORTS,
  type DrawerSort,
  drawerMatch,
  drawerOrder,
  isFixable,
  isLive,
  NO_COLUMN,
  needsFix,
  PR_STAGES,
  PROCESS_HINTS,
  ciOf as prCi,
  prStateOf,
  splitTitle,
  visibleItems,
} from './board.ts'
import {
  presenceHtml,
  runRowHtml,
  runSummary,
  type TraceDetail,
  type TraceTry,
  taskTextHtml,
  timelineHtml,
  triesHtml,
} from './board-task.ts'
import { TaskProps, TaskTitle } from './TaskProps.tsx'
import { DEFAULT_FLOW, inputNamesOf, roundFlowOf, shipNodes, startInput } from './work.ts'
import './tarefas.css'

// cx-env V2's Tarefas screen (page-v2.html @7d69dd2 `kanbanScreen`, `kbCard`, `kbConflictBar`, `kbBulkBar`,
// `kbDrawerHtml`, `kbEditorHtml`, `boardTaskPanel`) over DevRounds tasks, flow runs and pull requests: the same markup
// and classes, so v2.css draws it as the panel does. Every action is one click (stop, copy, request a fix, publish,
// archive); the columns are the member's pref `board.columns`, the archived cards `board.closed`.

const PULLS = new URLSearchParams({ state: 'all', limit: '200' })
const PR_STATE: Record<string, string> = { open: 'aberta', draft: 'rascunho', merged: 'mergeada', closed: 'fechada' }
const CI_LABEL: Record<string, string> = { pass: 'CI verde', fail: 'CI vermelho', pending: 'CI rodando' }

const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}
const allTasks = (plan: PlanView | null | undefined): TaskView[] =>
  plan ? [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased] : []
const go = (hash: string) => {
  location.hash = hash
}

/** Everything the board draws, shared by the title row's count and the screen (one read each, deduped). */
export function useBoard() {
  const plan = usePlan()
  const flow = useFlow(DEFAULT_FLOW)
  const board = useFlowBoard(DEFAULT_FLOW)
  const pulls = usePullRequests(PULLS)
  const doc = flow.data?.document ?? null
  const roundFlow = doc ? roundFlowOf(doc) : null
  const roundDoc = useFlow(roundFlow ?? DEFAULT_FLOW).data?.document ?? null
  const columnsPref = useMemberPref<unknown>(COLUMNS_PREF, null)
  const closedPref = useMemberPref<ClosedTasks>(CLOSED_PREF, {})
  const columns = columnsOf(columnsPref.value)
  const runs = board.data?.runs ?? []
  const tasks = allTasks(plan.data)
  const items = useMemo(
    () =>
      boardItems({
        tasks,
        runs,
        pulls: pulls.data?.pullRequests ?? [],
        columns,
        deliveryFlow: DEFAULT_FLOW,
        ship: doc ? shipNodes(doc) : new Set(),
      }),
    [tasks, runs, pulls.data, columns, doc],
  )
  return {
    items,
    visible: visibleItems(items, closedPref.value),
    columns,
    runs,
    roundFlow,
    roundInputs: roundFlow && roundDoc ? inputNamesOf(roundDoc) : [],
    setColumns: (next: BoardColumn[] | null) => columnsPref.set(next),
    closed: closedPref.value,
    setClosed: (next: ClosedTasks) => closedPref.set(next),
    loading: !plan.data || !board.data,
  }
}

/** The title row (cx-env titleRow for `tarefas`): the cards still moving, the approved ones apart. */
export function V2TarefasTitle() {
  const { items } = useBoard()
  const n = items.filter((x) => x.col !== 'approved').length
  return (
    <>
      <h1>Tarefas</h1>
      <span className="count">{n === 1 ? '1 tarefa em movimento' : `${n} tarefas em movimento`}</span>
    </>
  )
}

/** One PR as the link every PR on the panel uses (cx-env prChip). */
function PrChip({ pr }: { pr: PullRequestJson }) {
  const state = prStateOf(pr)
  const ci = prCi(pr)
  const tip = [`PR #${pr.number}`, PR_STATE[state] ?? state, ci ? CI_LABEL[ci] : 'CI sem leitura', pr.title]
    .filter(Boolean)
    .join(' · ')
  const inner = (
    <>
      <span className={`ci ${state === 'merged' ? 'merged' : (ci ?? '')}`} />#{pr.number}
    </>
  )
  return pr.url ? (
    <a className={state} href={pr.url} target="_blank" rel="noreferrer" title={tip}>
      {inner}
    </a>
  ) : (
    // No host link yet: the pull request's own DevRounds page.
    <a className={state} href={`#/pulls/${pr.id}`} title={tip}>
      {inner}
    </a>
  )
}

/** The PR's conflicts as badges: one for the peer PRs, one for the trunk (cx-env kbConflictBadges). */
function ConflictBadges({ pr, conflicts }: { pr: PullRequestJson | null; conflicts: Conflicts | null }) {
  if (pr?.state !== 'open') return null
  const peers = conflictPeers(pr.number, conflicts)
  const trunk = pr.mergeable === false || conflicts?.trunk.includes(pr.number)
  if (peers.length === 0 && !trunk) return null
  return (
    <div className="kb-cf">
      {peers.length > 0 ? (
        <span className="pcf-badge" title={peers.map((p) => `#${p.pr}: ${p.files.join(', ')}`).join('\n')}>
          conflita com {peers.map((p) => `#${p.pr}`).join(', ')}
        </span>
      ) : null}
      {trunk ? (
        <span className="pcf-badge" title="O GitHub não consegue mesclar sem resolver conflito">
          conflita com a trunk
        </span>
      ) : null}
    </div>
  )
}

/** "Publicada em … há X" for an open PR whose review request went to chat, else "Não publicada". */
function Published({ pr }: { pr: PullRequestJson }) {
  const read = useReviewRequest(pr.id)
  const post = read.data?.posts[0] ?? null
  if (!post) return read.data ? <span className="kb-pub">Não publicada</span> : null
  const where = `em ${post.conversation}${post.postedAt ? ` há ${ago(post.postedAt)}` : ''}`
  return (
    <span className="kb-pub ok" title={`Pedido de review publicado ${where}`}>
      {post.url ? (
        <a href={post.url} target="_blank" rel="noreferrer">
          Publicada {where}
        </a>
      ) : (
        `Publicada ${where}`
      )}
    </span>
  )
}

type CardActions = {
  picked: boolean
  onPick: () => void
  onFix: () => void
  onCopy: () => void
  onArchive: () => void
}

/** One card (cx-env kbCard): a click opens its modal; while a selection goes, the whole card toggles. */
function Card({
  it,
  conflicts,
  selecting,
  ...on
}: { it: BoardItem; conflicts: Conflicts | null; selecting: boolean } & CardActions) {
  const { run, pr } = it
  const split = splitTitle(it.task?.title ?? pr?.title ?? '')
  const title = split.title || `${run.flow} #${run.runId ?? it.id}`
  const fix = run.flow !== DEFAULT_FLOW && !it.outside && it.stage === 'live'
  const need = needsFix(it)
  const state = cardState(it)
  const stop = (e: MouseEvent, act: () => void) => {
    e.stopPropagation()
    e.preventDefault()
    act()
  }
  return (
    <article
      className={`kb-card click${it.stage === 'stopped' ? ' stopped' : ''}${on.picked ? ' picked' : ''}`}
      data-task={it.id}
      data-go={`#tarefas/${it.id}`}
      onClick={(e) => {
        if ((e.target as Element).closest('a, .kb-pr')) return
        if (selecting) on.onPick()
        else go(`#tarefas/${encodeURIComponent(it.id)}`)
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || e.target !== e.currentTarget) return
        if (selecting) on.onPick()
        else go(`#tarefas/${encodeURIComponent(it.id)}`)
      }}
    >
      <div className="kb-top">
        <button
          type="button"
          className="kb-check"
          aria-pressed={on.picked}
          title={on.picked ? 'Tirar da seleção' : 'Selecionar para ações em lote'}
          aria-label={`Selecionar ${it.id}`}
          onClick={(e) => stop(e, on.onPick)}
        >
          <V2Icon name="tick" />
        </button>
        <span className="kb-tag">{it.id}</span>
        {fix ? <span className="kb-fix">correção</span> : null}
        {need ? (
          <span className="kb-fix need" title="CI vermelho, mudanças pedidas ou conflito, e ninguém corrigindo">
            precisa de ação
          </span>
        ) : null}
        {it.outside ? (
          <span className="kb-fix" title="Iniciada à mão (devrounds task start), fora da fila de fluxos">
            fora da fila
          </span>
        ) : null}
        {pr ? (
          <span className="kb-pr">
            <PrChip pr={pr} />
          </span>
        ) : null}
        {isFixable(it) && pr ? (
          <button
            type="button"
            className={`kb-arch${need ? ' need' : ''}`}
            title="Solicitar correção: abre uma rodada de correção nessa PR"
            aria-label={`Solicitar correção da PR #${pr.number}`}
            onClick={(e) => stop(e, on.onFix)}
          >
            <V2Icon name="tools" />
          </button>
        ) : null}
        {pr?.url ? (
          <button
            type="button"
            className="kb-arch"
            title="Copiar o link da PR"
            aria-label={`Copiar o link da PR #${pr.number}`}
            onClick={(e) => stop(e, on.onCopy)}
          >
            <V2Icon name="copy" />
          </button>
        ) : null}
        {!isLive(it) && !it.outside ? (
          <button
            type="button"
            className="kb-arch"
            title="Arquivar: tira do quadro até ter atividade nova"
            aria-label={`Arquivar ${it.id}`}
            onClick={(e) => stop(e, on.onArchive)}
          >
            <V2Icon name="close" />
          </button>
        ) : null}
      </div>
      <div className="kb-title" title={it.task?.title ?? pr?.title ?? title}>
        {title}
      </div>
      {split.meta ? <div className="kb-meta">{split.meta}</div> : null}
      {state.text || pr?.state === 'open' ? (
        <div className="kb-foot">
          <div className={`kb-state ${state.cls}`} title={run.stopReason ?? state.text}>
            {state.text}
          </div>
          {pr?.state === 'open' ? <Published pr={pr} /> : null}
        </div>
      ) : null}
      <ConflictBadges pr={pr} conflicts={conflicts} />
    </article>
  )
}

/** Above the board: whether any open PR on it conflicts, the full map folded under it (cx-env kbConflictBar). */
function ConflictBar({ items, conflicts }: { items: BoardItem[]; conflicts: Conflicts | null }) {
  if (!conflicts) return null
  const open = items.filter((x) => x.pr?.state === 'open')
  const all = [...conflicts.pairs.map((c) => `#${c.a} × #${c.b}`), ...conflicts.trunk.map((n) => `#${n} × trunk`)]
  const bar =
    all.length === 0 ? (
      <>
        <i className="kb-dot" />
        Sem conflitos entre as {plural(open.length, 'PR aberta', 'PRs abertas')} nem com a trunk
      </>
    ) : (
      <>
        <i className="kb-dot" />
        <b>{plural(all.length, 'conflito', 'conflitos')}</b>
        {all.map((s) => (
          <span key={s} className="pcf-badge">
            {s}
          </span>
        ))}
      </>
    )
  const cls = all.length === 0 ? 'ok' : 'bad'
  if (conflicts.order.length === 0) return <div className={`kb-cfbar ${cls}`}>{bar}</div>
  const rowOf = (n: number) => items.find((x) => x.pr?.number === n) ?? null
  return (
    <details className="kb-cffold">
      <summary className={`kb-cfbar ${cls}`}>
        {bar}
        <span className="kb-cfmore">
          Detalhes
          <span className="chev">
            <V2Icon name="chevron" />
          </span>
        </span>
      </summary>
      <div className="rs-box prs-cf">
        <h3>Ordem sugerida de merge</h3>
        <ol>
          {conflicts.order.map((n) => {
            const row = rowOf(n)
            return (
              <li key={n}>
                <a className="mono num" href={row?.pr?.url ?? undefined} target="_blank" rel="noreferrer">
                  #{n}
                </a>
                <span className={`mono tg${row ? '' : ' none'}`}>{row?.id ?? 'sem TAG'}</span>
                <span className="ti">{splitTitle(row?.task?.title ?? row?.pr?.title ?? '').title}</span>
                {conflicts.ready.has(n) ? <span className="c-ok"> pronta</span> : null}
              </li>
            )
          })}
        </ol>
        <h3>Pares em conflito</h3>
        {conflicts.pairs.length > 0 ? (
          <ul>
            {conflicts.pairs.map((c) => (
              <li key={`${c.a}-${c.b}`}>
                <b>
                  #{c.a} × #{c.b}
                </b>
                <span className="files">{c.files.join(', ')}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="dim">Nenhum conflito entre as PRs abertas.</div>
        )}
        {conflicts.trunk.length > 0 ? (
          <>
            <h3>Conflitos com a trunk</h3>
            <ul>
              {conflicts.trunk.map((n) => (
                <li key={n}>
                  <b>#{n} × trunk</b>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </details>
  )
}

export function V2Tarefas({ panelId, slots }: { panelId: string | null; slots?: TaskSlots }) {
  const board = useBoard()
  const { visible: items, columns } = board
  const conflictRead = usePullRequestConflicts(null)
  const conflicts = conflictsOf(conflictRead.data)
  const writes = useWorkWrites()
  const toast = useToast()
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [drawer, setDrawer] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [stopping, setStopping] = useState(false)

  // A card that left the board leaves the selection too.
  const onBoard = new Set(items.map((x) => x.id))
  const picked = new Set([...sel].filter((id) => onBoard.has(id)))
  const selecting = picked.size > 0
  useEffect(() => {
    document.body.classList.toggle('kb-selecting', selecting)
    return () => document.body.classList.remove('kb-selecting')
  }, [selecting])
  useEffect(() => {
    if (!selecting) return
    const clear = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && location.hash === '#tarefas' && !document.querySelector('dialog[open]'))
        setSel(new Set())
    }
    addEventListener('keydown', clear)
    return () => removeEventListener('keydown', clear)
  }, [selecting])

  const toggle = (ids: string[], on?: boolean) =>
    setSel((prev) => {
      const next = new Set([...prev].filter((id) => onBoard.has(id)))
      const all = on ?? !ids.every((id) => next.has(id))
      for (const id of ids) all ? next.add(id) : next.delete(id)
      return next
    })

  const copy = async (text: string, ok: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast({ text: ok, tone: 'ok' })
    } catch {
      toast({ text: 'Não copiou: o navegador recusou a área de transferência.', tone: 'danger' })
    }
  }
  const archive = async (list: BoardItem[]) => {
    const at = Date.now()
    try {
      await board.setClosed({ ...board.closed, ...Object.fromEntries(list.map((x) => [x.id, at])) })
      toggle(
        list.map((x) => x.id),
        false,
      )
      toast({
        text:
          list.length === 1
            ? `${list[0].id} arquivada; volta ao quadro se tiver atividade nova.`
            : `${plural(list.length, 'task fechada', 'tasks fechadas')} do quadro; voltam se tiverem atividade nova.`,
        tone: 'ok',
      })
    } catch (err) {
      toast({ text: `Arquivar: ${errorText(err)}`, tone: 'danger' })
    }
  }
  // The round flow on the task as the person, its input from the PR and the task's last run (cx-env prsFixDialog's send).
  const requestFix = async (list: BoardItem[]) => {
    if (!board.roundFlow) {
      toast({ text: 'O fluxo de entrega não abre rodadas de correção (sem nó pull_request).', tone: 'danger' })
      return
    }
    const failed: string[] = []
    for (const x of list) {
      if (!x.pr) continue
      const last = board.runs.find((r) => r.task === x.id)?.input ?? {}
      const input = Object.fromEntries(
        board.roundInputs.map((name) => [
          name,
          name === 'repo'
            ? x.pr?.repo
            : ['pr', 'number', 'pull_request', 'pr_number'].includes(name)
              ? String(x.pr?.number)
              : (last[name] ?? ''),
        ]),
      ) as Record<string, string>
      try {
        await writes.start.write({ flow: board.roundFlow, task: x.id, input })
      } catch (err) {
        failed.push(`${x.id} (${errorText(err)})`)
      }
    }
    const ok = list.length - failed.length
    toast(
      failed.length === 0
        ? { text: `${plural(ok, 'correção solicitada', 'correções solicitadas')}.`, tone: 'ok' }
        : { text: `${ok} solicitadas; falharam: ${failed.join(', ')}`, tone: 'danger' },
    )
  }
  const stopRuns = async (list: BoardItem[]) => {
    const failed: string[] = []
    for (const x of list) {
      try {
        if (x.run.runId) await writes.cancel.write({ id: x.run.runId, reason: 'parada em lote no quadro de Tarefas' })
      } catch {
        failed.push(x.id)
      }
    }
    const ok = list.length - failed.length
    toast(
      failed.length === 0
        ? { text: `${plural(ok, 'execução parada', 'execuções paradas')}.`, tone: 'ok' }
        : { text: `${ok} paradas; falharam: ${failed.join(', ')}`, tone: 'danger' },
    )
  }
  const publish = async (list: BoardItem[]) => {
    const failed: string[] = []
    for (const x of list) {
      try {
        if (x.pr) await writes.requestReview.write({ id: x.pr.id })
      } catch (err) {
        failed.push(`#${x.pr?.number} (${errorText(err)})`)
      }
    }
    const ok = list.length - failed.length
    toast(
      failed.length === 0
        ? { text: `${plural(ok, 'PR publicada', 'PRs publicadas')} no Slack.`, tone: 'ok' }
        : { text: `${ok} publicadas; falharam: ${failed.join(', ')}`, tone: 'danger' },
    )
  }

  const card = (it: BoardItem) => (
    <Card
      key={it.id}
      it={it}
      conflicts={conflicts}
      selecting={selecting}
      picked={picked.has(it.id)}
      onPick={() => toggle([it.id])}
      onFix={() => void requestFix([it])}
      onCopy={() => void copy(it.pr?.url ?? '', 'Link da PR copiado.')}
      onArchive={() => void archive([it])}
    />
  )

  const unplaced = items.filter((x) => x.col === null).length
  const needs = items.filter(needsFix)
  const menuBtn = (id: string, label: string, color: string, kind: string, n: number) => (
    <button
      key={id}
      type="button"
      className={`kb-menu s-${kind}${drawer === id ? ' on' : ''}`}
      ref={cssVar('--kc', color)}
      title={`Abrir ${label}`}
      onClick={() => setDrawer(drawer === id ? null : id)}
    >
      <i className="kb-dot" />
      {label}
      <span className="kb-n">{n}</span>
    </button>
  )

  const t = {
    stop: items.filter((x) => picked.has(x.id) && isLive(x)),
    copy: items.filter((x) => picked.has(x.id) && x.pr?.url),
    fix: items.filter((x) => picked.has(x.id) && isFixable(x)),
    slack: items.filter((x) => picked.has(x.id) && x.pr?.state === 'open'),
    close: items.filter((x) => picked.has(x.id) && !isLive(x) && !x.outside),
  }
  const bulkBtn = (label: string, list: BoardItem[], run: () => void, cls = '') => (
    <button
      type="button"
      className={`btn sm${cls}`}
      disabled={list.length === 0}
      title={list.length === 0 ? 'Nenhuma das selecionadas permite' : list.map((x) => x.id).join(', ')}
      onClick={run}
    >
      {label}
      <b>{list.length}</b>
    </button>
  )

  return (
    <>
      <ConflictBar items={items} conflicts={conflicts} />
      <div className="kb-bar">
        {needs.length > 0 ? (
          <button
            type="button"
            className="kb-menu kb-need"
            ref={cssVar('--kc', BOARD_COLORS.alert)}
            title="Selecionar as tasks com PR que precisa de ação, para solicitar a correção em lote"
            onClick={() =>
              toggle(
                needs.map((x) => x.id),
                true,
              )
            }
          >
            <i className="kb-dot" />
            Precisa de ação<span className="kb-n">{needs.length}</span>
          </button>
        ) : null}
        {columns
          .filter((c) => c.placement === 'menu')
          .map((c) => menuBtn(c.id, c.label, c.color, c.source.kind, items.filter((x) => x.col === c.id).length))}
        {unplaced > 0 ? menuBtn(NO_COLUMN, 'Sem coluna', BOARD_COLORS.alert, 'none', unplaced) : null}
        <button
          type="button"
          className="btn sm kb-custom"
          title="Criar, reordenar, renomear e colorir colunas; escolher o processo que cada uma reflete"
          onClick={() => setEditing(true)}
        >
          <V2Icon name="gear" />
          Personalizar colunas
        </button>
      </div>
      <div className="kb">
        {columns
          .filter((c) => c.placement === 'column')
          .map((c) => {
            const list = items.filter((x) => x.col === c.id)
            const allPicked = list.length > 0 && list.every((x) => picked.has(x.id))
            return (
              <section
                key={c.id}
                className={`kb-col s-${c.source.kind}`}
                ref={cssVar('--kc', c.color)}
                aria-label={c.label}
              >
                <header className="kb-head">
                  <i className="kb-dot" />
                  <b>{c.label}</b>
                  {list.length > 0 ? (
                    <button
                      type="button"
                      className={`kb-selcol${allPicked ? ' on' : ''}`}
                      title={allPicked ? 'Tirar a coluna da seleção' : 'Selecionar a coluna inteira'}
                      onClick={() => toggle(list.map((x) => x.id))}
                    >
                      {allPicked ? 'Desmarcar' : 'Selecionar'}
                    </button>
                  ) : null}
                  <span className="kb-n">{list.length}</span>
                </header>
                <div className="kb-list">
                  {list.length > 0 ? list.map(card) : <div className="kb-empty">Nada aqui agora.</div>}
                </div>
              </section>
            )
          })}
      </div>
      {selecting ? (
        <div className="kb-bulk" role="toolbar" aria-label="Ações em lote">
          <span className="kb-bulk-n">{plural(picked.size, 'selecionada', 'selecionadas')}</span>
          {bulkBtn('Parar', t.stop, () => setStopping(true), ' danger')}
          {bulkBtn(
            'Copiar PRs',
            t.copy,
            () =>
              void copy(
                t.copy.map((x) => x.pr?.url).join('\n'),
                t.copy.length === 1 ? 'Link da PR copiado.' : `${t.copy.length} links copiados.`,
              ),
          )}
          {bulkBtn('Solicitar correção', t.fix, () => void requestFix(t.fix))}
          {bulkBtn('Publicar no Slack', t.slack, () => void publish(t.slack))}
          {bulkBtn('Fechar do quadro', t.close, () => void archive(t.close))}
          <button
            type="button"
            className="iconbtn small"
            title="Limpar a seleção (Esc)"
            aria-label="Limpar a seleção"
            onClick={() => setSel(new Set())}
          >
            <V2Icon name="close" />
          </button>
        </div>
      ) : null}
      <V2Dialog
        open={stopping}
        onClose={() => setStopping(false)}
        title={`Parar ${plural(t.stop.length, 'execução', 'execuções')}?`}
        sub={`${t.stop.map((x) => x.id).join(', ')}. Cancela o que estiver rodando nelas; as tasks voltam ao quadro como paradas.`}
        action="Parar todas"
        danger
        onSubmit={() => void stopRuns(t.stop)}
      />
      <Drawer id={drawer} items={items} columns={columns} onClose={() => setDrawer(null)} card={card} />
      {editing ? (
        <ColumnsEditor
          columns={columns}
          seen={board.items.map((x) => x.run.process)}
          onClose={() => setEditing(false)}
          onSave={async (next) => {
            setEditing(false)
            try {
              await board.setColumns(next)
              toast({ text: next === null ? 'Colunas padrão restauradas.' : 'Colunas salvas.', tone: 'ok' })
            } catch (err) {
              toast({ text: `Não salvou as colunas: ${errorText(err)}`, tone: 'danger' })
            }
          }}
        />
      ) : null}
      {panelId ? (
        <TaskPanel
          id={panelId}
          item={board.items.find((x) => x.id === panelId) ?? null}
          columns={columns}
          conflicts={conflicts}
          slots={slots}
        />
      ) : null}
    </>
  )
}

/** A menu column's cards in the side drawer, with search and order (cx-env kbDrawerHtml). */
function Drawer(props: {
  id: string | null
  items: BoardItem[]
  columns: BoardColumn[]
  onClose: () => void
  card: (it: BoardItem) => ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<DrawerSort>('merge')
  const [sortOpen, setSortOpen] = useState(false)
  const col =
    props.id === NO_COLUMN
      ? { label: 'Sem coluna', color: BOARD_COLORS.alert }
      : (props.columns.find((c) => c.id === props.id) ?? null)
  useEffect(() => {
    const dr = ref.current
    if (!dr) return
    if (col && !dr.open) dr.showModal()
    else if (!col && dr.open) dr.close()
  }, [col])
  const all = col ? props.items.filter((x) => x.col === (props.id === NO_COLUMN ? null : props.id)) : []
  const list = drawerOrder(
    all.filter((x) => drawerMatch(x, query.trim())),
    sort,
  )
  return (
    <dialog
      ref={ref}
      className="v2drawer"
      aria-label="Tarefas"
      onClose={() => {
        setQuery('')
        setSort('merge')
        setSortOpen(false)
        props.onClose()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) ref.current?.close()
      }}
      // Esc closes this dialog only: the board's own Esc would clear the selection under it.
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      {col ? (
        <>
          <div className="dr-head">
            <div className="dr-id">
              <div className="dr-eyebrow">Tarefas</div>
              <h3>{col.label}</h3>
              <div className="dr-pills">
                <span className="v2pill">
                  <i />
                  {list.length === all.length
                    ? plural(all.length, 'tarefa', 'tarefas')
                    : `${list.length} de ${all.length}`}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="iconbtn"
              title="Fechar"
              aria-label="Fechar"
              onClick={() => ref.current?.close()}
            >
              <V2Icon name="close" />
            </button>
          </div>
          {all.length > 0 ? (
            <div className="kb-dr-tools">
              <label className="kb-dr-search">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <title>Buscar</title>
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  type="search"
                  placeholder="Buscar TAG, título ou #PR"
                  autoComplete="off"
                  spellCheck={false}
                  value={query}
                  aria-label="Buscar nas tarefas"
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <div className="kb-dr-sort">
                <button
                  type="button"
                  className="kb-dr-sortbtn"
                  aria-haspopup="menu"
                  aria-expanded={sortOpen}
                  title="Ordenar"
                  onClick={() => setSortOpen(!sortOpen)}
                >
                  {DRAWER_SORTS.find(([v]) => v === sort)?.[1]}
                  <V2Icon name="chevronDown" />
                </button>
                {sortOpen ? (
                  <div className="v2menu glass" role="menu">
                    {DRAWER_SORTS.map(([v, l]) => (
                      <button
                        key={v}
                        type="button"
                        role="menuitemradio"
                        aria-checked={v === sort}
                        onClick={() => {
                          setSort(v)
                          setSortOpen(false)
                        }}
                      >
                        {l}
                        {v === sort ? (
                          <span className="tick">
                            <V2Icon name="tick" />
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className="dr-body scroll kb-dr" ref={cssVar('--kc', col.color)}>
            {props.id === NO_COLUMN ? (
              <p className="kb-dr-hint">
                Nenhuma coluna reflete o processo ou a etapa destas tarefas. Inclua o processo numa coluna (ou{' '}
                <code>*</code>) em Personalizar colunas.
              </p>
            ) : null}
            <div className="kb-list">
              {list.length > 0 ? (
                list.map(props.card)
              ) : (
                <div className="kb-empty">{all.length > 0 ? 'Nenhuma tarefa com essa busca.' : 'Nada aqui agora.'}</div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </dialog>
  )
}

const srcOf = (c: BoardColumn) => (c.source.kind === 'pr' ? `pr:${c.source.stage}` : c.source.kind)

/** "Personalizar colunas" (cx-env kbEditorHtml/kbEditAct): edits a copy, saves the whole list; "Restaurar padrão" saves null. */
function ColumnsEditor(props: {
  columns: BoardColumn[]
  seen: string[]
  onClose: () => void
  onSave: (next: BoardColumn[] | null) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [edit, setEdit] = useState<BoardColumn[]>(() => structuredClone(props.columns))
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    ref.current?.showModal()
    ref.current?.querySelector<HTMLInputElement>('.kbe-label')?.focus()
  }, [])
  const hints = [...new Set([...PROCESS_HINTS, ...props.seen])]
  const patch = (i: number, next: Partial<BoardColumn>) =>
    setEdit((prev) => prev.map((c, j) => (j === i ? { ...c, ...next } : c)))
  const move = (i: number, to: number) =>
    setEdit((prev) => {
      const next = [...prev]
      ;[next[i], next[to]] = [next[to], next[i]]
      return next
    })
  const save = () => {
    const bad = edit.find(
      (c) => c.label.trim() === '' || (c.source.kind === 'process' && c.source.processes.length === 0),
    )
    if (bad) {
      setProblem(
        bad.label.trim() === ''
          ? 'Toda coluna precisa de um nome.'
          : `"${bad.label}" precisa de ao menos um processo (ou *).`,
      )
      return
    }
    props.onSave(edit.map((c) => ({ ...c, label: c.label.trim() })))
  }
  return (
    <dialog
      ref={ref}
      className="dlg prs-wide"
      onClose={props.onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <form
        method="dialog"
        className="dlg-form kbe-form"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <div className="dlg-head">
          <div className="kbe-title">
            <h3>Colunas do quadro</h3>
            <div className="sub2">
              Um cartão em execução vai para a primeira coluna que reflete o processo dele (<code>*</code> pega os
              processos sem coluna própria); sem execução, ele segue a PR. "Botão com gaveta" vira um contador acima do
              quadro.
            </div>
          </div>
          <button type="button" className="iconbtn" aria-label="Fechar" onClick={props.onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        <ol className="kbe-list">
          {edit.map((c, i) => (
            <li key={c.id} className="kbe-row" ref={cssVar('--kc', c.color)}>
              <span className="kbe-move">
                <button
                  type="button"
                  className="iconbtn small"
                  disabled={i === 0}
                  title="Subir"
                  aria-label="Subir"
                  onClick={() => move(i, i - 1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="iconbtn small"
                  disabled={i === edit.length - 1}
                  title="Descer"
                  aria-label="Descer"
                  onClick={() => move(i, i + 1)}
                >
                  ↓
                </button>
              </span>
              <input
                type="color"
                className="kbe-color"
                value={c.color.toLowerCase()}
                aria-label="Cor"
                title="Cor"
                onChange={(e) => patch(i, { color: e.target.value.toUpperCase() })}
              />
              <input
                className="kbe-label"
                value={c.label}
                maxLength={40}
                required
                aria-label="Nome"
                onChange={(e) => patch(i, { label: e.target.value })}
              />
              <select
                value={c.placement}
                aria-label="Onde aparece"
                onChange={(e) => patch(i, { placement: e.target.value === 'menu' ? 'menu' : 'column' })}
              >
                <option value="column">Coluna</option>
                <option value="menu">Botão com gaveta</option>
              </select>
              <select
                value={srcOf(c)}
                aria-label="O que reflete"
                onChange={(e) => {
                  const v = e.target.value
                  patch(i, {
                    source:
                      v === 'queue'
                        ? { kind: 'queue' }
                        : v.startsWith('pr:')
                          ? { kind: 'pr', stage: v.slice(3) as 'open' | 'approval' | 'approved' }
                          : { kind: 'process', processes: [] },
                  })
                }}
              >
                <option value="queue">Fila do motor</option>
                <option value="process">Processo</option>
                {PR_STAGES.map(([s, l]) => (
                  <option key={s} value={`pr:${s}`}>
                    {l}
                  </option>
                ))}
              </select>
              {c.source.kind === 'process' ? (
                <input
                  className="kbe-procs"
                  list="kbe-procs"
                  defaultValue={c.source.processes.join(', ')}
                  placeholder="work, ship, *"
                  aria-label="Processos que a coluna reflete"
                  title="Separados por vírgula. * = qualquer processo sem coluna própria"
                  onChange={(e) =>
                    patch(i, {
                      source: {
                        kind: 'process',
                        processes: e.target.value
                          .split(',')
                          .map((p) => p.trim().toLowerCase())
                          .filter(Boolean),
                      },
                    })
                  }
                />
              ) : (
                <span />
              )}
              <button
                type="button"
                className="iconbtn small"
                disabled={edit.length === 1}
                title="Remover"
                aria-label="Remover"
                onClick={() => setEdit((prev) => prev.filter((_, j) => j !== i))}
              >
                <V2Icon name="trash" />
              </button>
            </li>
          ))}
        </ol>
        <datalist id="kbe-procs">
          {hints.map((p) => (
            <option key={p} value={p} />
          ))}
        </datalist>
        {problem ? <div className="banner warn">{problem}</div> : null}
        <div className="actions kbe-actions">
          <button
            type="button"
            className="btn"
            onClick={() =>
              setEdit((prev) => [
                ...prev,
                {
                  id: `c${Math.random().toString(36).slice(2, 10)}`,
                  label: 'Nova coluna',
                  color: BOARD_COLORS.open,
                  placement: 'column',
                  source: { kind: 'process', processes: [] },
                },
              ])
            }
          >
            <V2Icon name="plus" />
            Nova coluna
          </button>
          <button type="button" className="btn" onClick={() => props.onSave(null)}>
            Restaurar padrão
          </button>
          <span />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancelar
          </button>
          <button type="submit" className="btn primary">
            Salvar
          </button>
        </div>
      </form>
    </dialog>
  )
}

const BT_SLIDES = ['Task', 'Andamento', 'Ações']
const STAGE_TONE: Record<string, string> = {
  queue: '',
  live: 'ok',
  stopped: 'bad',
  open: 'info',
  approval: 'warn',
  approved: 'ok',
}

function HeadStatus({ label, cls }: { label: string; cls: string }) {
  return (
    <span className={`st ${cls}`}>
      <span className={`dot ${cls === 'ok' ? 'live' : cls === 'bad' ? 'down' : cls}`} />
      {label}
    </span>
  )
}

/**
 * The terminal pieces of the modal (features/sessions/TaskConversation.tsx), handed in by app/V2Shell.tsx: a feature
 * never imports another one. Without them (a test render) the modal draws no terminal card, thread or composer.
 */
export type TaskSlots = {
  Terminals: ComponentType<{ tag: string }>
  Thread: ComponentType<{ tag: string; presence: string; ran: boolean }>
  /** `fill`: joins a text to the draft ("Resolver no terminal" in the merge box). */
  Composer: ComponentType<{ tag: string; fill: RefObject<(text: string) => void> }>
}

/** The newest Atividade run of the task, read once its id is known (cx-env loadTraceRun). */
function Timeline({ tries }: { tries: TraceTry[] | null }) {
  const id = tries?.[0]?.id ?? null
  return id ? <TimelineOf tries={tries} id={id} /> : htmlOf(timelineHtml(tries, null))
}
function TimelineOf({ tries, id }: { tries: TraceTry[] | null; id: string }) {
  const detail = useTraceRun(id).data as TraceDetail | null
  return htmlOf(timelineHtml(tries, detail))
}

/**
 * One card as a modal over the board (`#tarefas/<id>`, cx-env boardTaskPanel): the task, how the work went, what to
 * do next. Wide: three columns; narrower: the same three as slides under a segmented control.
 */
function TaskPanel({
  id,
  item,
  columns,
  conflicts,
  slots,
}: {
  id: string
  item: BoardItem | null
  columns: BoardColumn[]
  conflicts: Conflicts | null
  slots?: TaskSlots
}) {
  const plan = usePlan()
  const runsRead = useTaskFlowRuns(id)
  const task = allTasks(plan.data).find((t) => t.key === id) ?? item?.task ?? null
  // Newest first, as cx-env sorts the task's runs.
  const runs = [...(runsRead.data ?? [])].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const pr = item?.pr ?? null
  const [slide, setSlide] = useState(0)
  const colsRef = useRef<HTMLDivElement>(null)
  const writes = useWorkWrites()
  const toast = useToast()
  const triesRead = useTraceTagRuns(id).data
  const tries = triesRead ? ([...triesRead.runs] as TraceTry[]).sort((a, b) => b.startedAt - a.startedAt) : null
  // The merge box (cx-env prStrip in bt-prbox): every PR of the task, merged ones too for the stage line.
  const allPulls = usePullRequests(PULLS).data?.pullRequests ?? []
  const pulls = allPulls.filter((p) => p.task === id)
  const deliveryDoc = useFlow(DEFAULT_FLOW).data?.document ?? null
  const boardRuns = useFlowBoard(DEFAULT_FLOW).data?.runs ?? []
  const mergedPr = pulls.find((p) => p.state === 'merged') ?? null
  const methodPref = useMemberPref<string>(MERGE_METHOD_PREF, 'squash')
  const fill = useRef<(text: string) => void>(() => undefined)
  const box = useMergeBox(pulls, {
    merge: async (p) => {
      if (!p.headSha) throw new Error('a PR ainda não tem head lido')
      const out = await mergePullRequestOf(p.id, { method: methodOf(methodPref.value), sha: p.headSha })
      if (!out.merged) throw new Error('o GitHub não mergeou')
      return `PR #${p.number} mergeada.`
    },
    fix: async (p) => {
      await startPullRequestRoundOf(p.id)
      return `#${p.number}: rodada aberta`
    },
    publish: async (p) => {
      await requestReviewOf(p.id)
      return `Review da #${p.number} pedida no Slack.`
    },
    copy: (text) =>
      navigator.clipboard.writeText(text).then(
        () => true,
        () => false,
      ),
    // "Resolver no terminal": the request joins the composer's draft below.
    resolve: (text) => fill.current(text),
    toast: (text, ok) => toast({ text, tone: ok ? 'ok' : 'danger' }),
  })

  useEffect(() => {
    document.body.classList.add('v2-expanded', 'v2-board')
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) go('#tarefas')
    }
    addEventListener('keydown', esc)
    return () => {
      document.body.classList.remove('v2-expanded', 'v2-board')
      removeEventListener('keydown', esc)
    }
  }, [])
  const goSlide = (i: number) => {
    setSlide(i)
    colsRef.current?.scrollTo({ left: i * colsRef.current.clientWidth, behavior: 'smooth' })
  }

  const split = splitTitle(task?.title ?? pr?.title ?? '')
  const colLabel = item
    ? item.stage === 'stopped'
      ? 'Parada'
      : (columns.find((c) => c.id === item.col)?.label ?? 'Sem coluna')
    : 'Fora do quadro'
  const firstAt =
    runs.length > 0
      ? Math.min(...runs.map((r) => Date.parse(r.startedAt)))
      : task?.startedAt
        ? Date.parse(task.startedAt)
        : null
  const live = runs.find((r) => r.state === 'running') ?? null
  const allEnded = runs.length > 0 && !live
  const lastEnd = allEnded ? Math.max(...runs.map((r) => Date.parse(r.endedAt ?? r.startedAt))) : Date.now()
  const rounds = runs.filter((r) => r.flow !== DEFAULT_FLOW).length
  const criteria = task?.criteria ?? []
  const met = criteria.filter((c) => c.checked).length
  const at = item ? columns.findIndex((c) => c.id === item.col) : -1
  // The task's open session: the merge box's "Resolver no terminal" and "Terminal da execução" need one.
  const terminal = (useSessions().data?.sessions ?? []).find((s) => s.task === id && s.state !== 'ended') ?? null
  const online = terminal !== null
  const output = tries ? tries.reduce((sum, x) => sum + (x.total?.output ?? 0), 0) : 0
  const tiles = dkStats('bt-tiles', [
    {
      label: 'Tempo',
      value: firstAt ? traceDur(lastEnd - firstAt) : '–',
      sub: firstAt ? (allEnded ? 'da primeira à última execução' : 'desde a primeira execução') : 'sem execução',
      tone: allEnded ? undefined : 'run',
    },
    {
      label: 'Execuções',
      value: String(runs.length),
      sub: rounds > 0 ? `<b>${rounds}</b> de correção` : 'nenhuma correção',
    },
    {
      label: 'Saída',
      value: tries ? traceCount(output) : '–',
      sub: tries ? `tokens em ${plural(tries.length, 'execução', 'execuções')} na Atividade` : 'lendo…',
    },
  ])
  // The delivery and round runs carry the task's PR, as cx-env's engine runs carry theirs.
  const runsCard = dkCard({
    key: 'bt-runs',
    title: 'Execuções',
    meta: runs.length > 0 ? `<span>${runSummary(runs)}</span>` : '',
    body:
      runs.length > 0
        ? `<div class="bt-runs">${runs.map((r) => runRowHtml(r, task?.title ?? null, pr, runHref(r))).join('')}</div>`
        : `<div class="dk-empty">${item?.outside ? 'Iniciada à mão (devrounds task start): nenhum fluxo rodou nela.' : 'Nenhuma execução de fluxo nesta task.'}</div>`,
  })
  const merged = new Set(mergedPr && !pulls.some((p) => p.state === 'open') ? [id] : [])
  const strip = prStrip(pulls, { ...box.ui, peers: (n) => conflictPeers(n, conflicts) }, online, {
    stage: task ? taskStateWord(task.state) : null,
    progress: criteria.length > 0 ? (met / criteria.length) * 100 : null,
    merged: mergedPr,
  })
  const prBlock =
    strip ||
    (pr?.state === 'merged'
      ? `<div class="bt-merged"><span class="dot ok"></span>PR #${pr.number} mergeada</div>`
      : '<div class="bt-nopr">Sem PR aberta ainda. Quando a execução abrir uma, o status dela (checks, comentários, aprovações) aparece aqui.</div>')
  const traceId = tries?.[0]?.id ?? null
  const acts = [
    pr?.url
      ? `<a class="btn sm" href="${esc(pr.url)}" target="_blank" rel="noreferrer">${V2_ICONS.ext}<span>PR #${pr.number} no GitHub</span></a>`
      : '',
    terminal
      ? `<a class="btn sm" href="#terminal/${esc(terminal.id)}">${V2_ICONS.terminal ?? ''}<span>Terminal da execução</span></a>`
      : '',
    traceId !== null ? `<a class="btn sm" href="#trace/${esc(traceId)}"><span>Atividade</span></a>` : '',
    `<a class="btn sm" href="${taskHref(id)}"><span>Task no plano</span></a>`,
  ].join('')

  // The markup's controls (merge box, rows with data-go) by delegation, as cx-env's panel handles them.
  const asideRef = useRef<HTMLElement>(null)
  const clickRef = useRef(box.click)
  clickRef.current = box.click
  useEffect(() => {
    const el = asideRef.current
    if (!el) return
    const onClick = (e: globalThis.MouseEvent) => {
      const t = e.target as HTMLElement
      if (t.closest('dialog, #composer') || clickRef.current(t)) return
      const to = t.closest<HTMLElement>('[data-go]')?.dataset.go
      if (to) go(to)
    }
    el.addEventListener('click', onClick)
    return () => el.removeEventListener('click', onClick)
  }, [])

  const panel = (
    <aside className="panel" id="aside" ref={asideRef}>
      <div className="panel-head" id="aside-head">
        <div className="head-id">
          <h2>
            <span className="bt-tag">{id}</span>
            {split.title ? ` ${split.title}` : ''}
          </h2>
          <div className="head-sub">
            <HeadStatus label={colLabel} cls={item ? STAGE_TONE[item.stage] : ''} />
            <span className="rest">
              {split.meta ? ` · ${split.meta}` : ''}
              {firstAt ? ` · começou há ${ago(firstAt)}` : ''}
            </span>
          </div>
        </div>
        {live ? (
          <>
            <button
              type="button"
              className="iconbtn bt-stop"
              title={`Parar: cancela a execução ${live.id.slice(0, 8)}`}
              aria-label="Parar a execução"
              onClick={() =>
                writes.cancel
                  .write({ id: live.id, reason: 'parada no quadro de Tarefas' })
                  .then(() => toast({ text: 'Execução cancelada.', tone: 'ok' }))
                  .catch((err) => toast({ text: `Parar: ${errorText(err)}`, tone: 'danger' }))
              }
            >
              <V2Icon name="stop" />
            </button>
            <span className="head-sep" aria-hidden="true" />
          </>
        ) : task && task.state !== 'done' && task.state !== 'cancelled' ? (
          // cx-env linearPlayTask: nothing runs on the task, so ▶ starts the delivery flow on it.
          <>
            <button
              type="button"
              className="iconbtn playbtn"
              title={`Executar ${id}: inicia o fluxo ${DEFAULT_FLOW} nesta task`}
              aria-label={`Executar ${id}`}
              disabled={writes.start.pending}
              onClick={() => {
                // The flow's templates (task-to-pr reads input.repo) must all be set, or the server refuses with DR101.
                const { input, missing } = startInput(
                  deliveryDoc ? inputNamesOf(deliveryDoc) : [],
                  boardRuns,
                  allPulls[0]?.repo ?? null,
                )
                if (missing.length > 0) {
                  toast({ text: `Executar: falta ${missing.join(', ')} para iniciar ${DEFAULT_FLOW}.`, tone: 'danger' })
                  return
                }
                void writes.start
                  .write({ flow: DEFAULT_FLOW, task: id, input })
                  .then(() => toast({ text: `${id} em execução.`, tone: 'ok' }))
                  .catch((err) => toast({ text: `Executar: ${errorText(err)}`, tone: 'danger' }))
              }}
            >
              <V2Icon name="play" />
            </button>
            <span className="head-sep" aria-hidden="true" />
          </>
        ) : null}
        <button type="button" className="iconbtn" title="Fechar (Esc): volta ao quadro" onClick={() => go('#tarefas')}>
          <V2Icon name="close" />
        </button>
      </div>
      <div id="aside-strip" />
      <div className="panel-body scroll" id="aside-body">
        <div className="bt-tabs" role="tablist" aria-label="Seções da tarefa">
          {BT_SLIDES.map((l, i) => (
            <button
              key={l}
              type="button"
              role="tab"
              aria-selected={slide === i}
              className={slide === i ? 'on' : ''}
              onClick={() => goSlide(i)}
            >
              {l}
            </button>
          ))}
        </div>
        <div
          className="bt-cols"
          ref={colsRef}
          onScroll={(e) => {
            const el = e.currentTarget
            if (el.clientWidth === 0) return
            const i = Math.round(el.scrollLeft / el.clientWidth)
            if (i !== slide) setSlide(i)
          }}
        >
          <section className="bt-col bt-c1 scroll" aria-label="Task">
            {htmlOf(
              `<div class="bt-h has-link"><span>Task</span><a class="bt-hlink" href="${taskHref(id)}">Abrir no plano${V2_ICONS.ext}</a></div>`,
            )}
            <div className="bt-linear">
              {task ? (
                <>
                  <TaskTitle task={task} />
                  <TaskProps task={task} plan={plan.data} />
                  {htmlOf(taskTextHtml(task))}
                  <CriterionBox task={task.key} />
                </>
              ) : (
                <div className="dk-empty">{plan.data ? 'O plano não tem esta task.' : 'Lendo o plano…'}</div>
              )}
            </div>
          </section>
          <section className="bt-col bt-c2 scroll" aria-label="Andamento">
            <div className="bt-h">
              <span>Andamento</span>
            </div>
            <ol className="bt-steps" aria-label="Etapa no quadro">
              {columns.map((c, i) => (
                <li
                  key={c.id}
                  className={i < at ? 'done' : i === at ? (item?.stage === 'stopped' ? 'cur bad' : 'cur') : ''}
                >
                  <i aria-hidden="true" />
                  <span>{i === at && item?.stage === 'stopped' ? 'Parada' : c.label}</span>
                </li>
              ))}
            </ol>
            {item ? null : (
              <div className="dim bt-off">Fora do quadro agora: terminou há mais de 3 dias ou sem PR.</div>
            )}
            {live ? (
              <div className="bt-now">
                <span className="dot live" />
                {[live.flow === DEFAULT_FLOW ? live.node : 'Rodada de correção na PR', `há ${ago(live.startedAt)}`]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            ) : null}
            {htmlOf(tiles)}
            <Timeline tries={tries} />
            {htmlOf(runsCard + triesHtml(tries, merged))}
            {slots ? <slots.Terminals tag={id} /> : null}
          </section>
          <section className="bt-col bt-c3" aria-label="Ações">
            <div className="bt-h">
              <span>Ações</span>
            </div>
            <div className="bt-prbox scroll">{htmlOf(`${prBlock}<div class="bt-acts">${acts}</div>`)}</div>
            {slots ? (
              <slots.Thread tag={id} presence={presenceHtml(runs, pr, DEFAULT_FLOW)} ran={runs.length > 0} />
            ) : null}
          </section>
        </div>
      </div>
      <div className="panel-foot" id="aside-foot" hidden={!slots}>
        {slots ? <slots.Composer tag={id} fill={fill} /> : null}
      </div>
    </aside>
  )
  return createPortal(panel, document.querySelector('.app') ?? document.body)
}

/** The task on the plan's board (Plano › Quadro). */
const taskHref = (key: string) => `#plano/quadro/${encodeURIComponent(key)}`

/**
 * cx-env linearCommentBox under column 1: the plan task has criteria where the Linear card has comments, so the box adds
 * one (`devrounds criterion add`). The text stays in the field until the write succeeds.
 */
function CriterionBox({ task }: { task: string }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [preview, setPreview] = useState(false)
  const add = async () => {
    const body = text.trim()
    if (body === '' || sending) return
    setSending(true)
    try {
      await writes.addCriterion.write({ task, text: body })
      setText('')
      toast({ text: 'Critério adicionado.', tone: 'ok' })
    } catch (err) {
      toast({ text: `Critério não adicionado: ${errorText(err)}`, tone: 'danger' })
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="lcompose">
      <textarea
        rows={3}
        maxLength={CRITERION_MAX}
        placeholder="Critério em markdown… (Enter quebra a linha; envie com o botão)"
        aria-label="Novo critério"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {preview
        ? htmlOf(
            `<div class="lpreview lmd">${text.trim() === '' ? '<span class="dim">Nada para mostrar.</span>' : md(text)}</div>`,
          )
        : null}
      <div className="lcrow">
        <span className="dim">
          {text.length}/{CRITERION_MAX}
        </span>
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={() => setPreview((on) => !on)}>
          Prévia
        </button>
        <button type="button" className="btn sm primary" disabled={text.trim() === '' || sending} onClick={add}>
          Adicionar
        </button>
      </div>
    </div>
  )
}
// cx-env's comment box cap; the plan takes longer text, a field this size does not need it.
const CRITERION_MAX = 10_000

/** A flow run observed on its flow's graph (FlowsPage `?flow=&mode=observe&run=`). */
const runHref = (run: FlowRunSummaryJson) =>
  `#flow?${new URLSearchParams({ flow: run.flow, mode: 'observe', run: run.id })}`
