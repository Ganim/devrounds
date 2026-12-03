import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ApiError } from '../../data/http.ts'
import {
  fetchHubRead,
  forgetHubReads,
  hubWrite,
  patchHubReads,
  peekHubReads,
  useHubRead,
  useLaunchSession,
} from '../../data/resources.ts'
import { useV1Toast, V1DlgText, V1Grow, V1Icon } from '../../ui/v1/kit.tsx'
import {
  ColorDot,
  LinearAtAvatar,
  LinearDefaultStateIcon,
  LinearPriorityIcon,
  LinearSpaced,
  LinearStateIcon,
  LinearTeamKeyInput,
  StateDot,
} from '../../ui/v1/linear.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import { md } from '../../ui/v2/md.ts'

// The Projetos screen's writes (P5-T66): cx-env page.html @7d69dd2 "Linear writes" (`linearControls`,
// `linearCommentBox`, `linearChange`, `linearSendComment`), the row's state menu (`linearPopOpen`, `linearRowState`),
// "Nova task" (`openLinearNew`) and ▶ (`linearPlay`, `linearPlayProject`) as the same DOM, classes and words. The
// click is the approval: each write is one audited call (POST /api/hub/writes, the linear provider's
// linear_update_issue, linear_create_comment and linear_create_issue). Linear's answer goes into the reads on screen
// (patchHubReads) as cx-env's does into its cards, so a write never reads the screen again. Nothing here has a key
// shortcut: no key may send a write.

export type Label = { id?: string; name: string; color: string }
export type Issue = {
  tag: string
  title: string
  url: string
  state: string
  stateType: string
  stateColor: string
  priority?: number
  updatedAt?: string
  project?: { id: string; name: string } | null
  labels?: Label[]
  assignee?: string | null
}
export type IssueDetail = Issue & {
  description: string
  priority: number
  priorityLabel: string
  stateId: string
  teamId: string
  teamKey: string
  assigneeId: string | null
  assignee: string | null
  labels: Label[]
  project: { id: string; name: string; state: string; stateType: string; stateColor: string; progress: number } | null
  comments: { author: string; body: string; createdAt: string }[]
  hasMoreComments: boolean
}
type TeamOptions = {
  teamId: string
  states: { id: string; name: string; type: string; color: string }[]
  people: { id: string; name: string; isMe: boolean }[]
  labels: { id: string; name: string; color: string }[]
  projects: { id: string; name: string; color: string }[]
}
type Patch = { stateId?: string; assigneeId?: string | null; priority?: number; labelIds?: string[] }
type Updated = Pick<
  IssueDetail,
  'state' | 'stateType' | 'stateColor' | 'stateId' | 'priority' | 'priorityLabel' | 'assignee' | 'assigneeId' | 'labels'
>

export const closed = (issue: Issue) => issue.stateType === 'completed' || issue.stateType === 'canceled'
export const go = (hash: string) => {
  location.hash = hash
}

// ---------------------------------------------------------------------------------------------------- failures

export type Fail = { code: string; detail: string | null }

/** A failed call in cx-env's words: DevRounds' hub codes to the panel's LINEAR_* ones. */
export function failOf(error: ApiError | null): Fail | null {
  if (!error) return null
  const text = error.message ?? ''
  if (['DR315', 'DR403', 'DR201'].includes(error.code)) return { code: 'LINEAR_NOT_CONNECTED', detail: null }
  if (error.code === 'DR101') return { code: 'LINEAR_INVALID_INPUT', detail: null }
  if (/HTTP 429|RATELIMITED/i.test(text)) return { code: 'LINEAR_RATE_LIMITED', detail: null }
  if (/HTTP 401|authenticat/i.test(text)) return { code: 'LINEAR_KEY_REJECTED', detail: null }
  if (/HTTP 403|forbidden|permission|read.?only/i.test(text)) return { code: 'LINEAR_WRITE_FORBIDDEN', detail: null }
  if (/Entity not found|could not find/i.test(text)) return { code: 'LINEAR_NOT_FOUND', detail: null }
  if (/did not (apply|post|create)/i.test(text)) return { code: 'LINEAR_WRITE_REJECTED', detail: null }
  if (/HTTP 400/.test(text)) return { code: 'LINEAR_QUERY_INVALID', detail: text.slice(0, 200) }
  return { code: 'LINEAR_UNAVAILABLE', detail: null }
}

export function failText(fail: Fail) {
  if (fail.code === 'LINEAR_RATE_LIMITED') return 'O limite do Linear já passou: toque em Atualizar.'
  if (fail.code === 'LINEAR_NOT_CONNECTED')
    return 'O Linear não está conectado. Cole a Personal API key em Integrações.'
  if (fail.code === 'LINEAR_KEY_REJECTED') return 'O Linear recusou a chave. Conecte de novo em Integrações.'
  if (fail.code === 'LINEAR_QUERY_INVALID')
    return `O Linear recusou a consulta (LINEAR_QUERY_INVALID)${fail.detail ? `: ${fail.detail}` : ''}. Avise quem mantém o DevRounds.`
  if (fail.code === 'LINEAR_WRITE_FORBIDDEN')
    return 'A chave do Linear é só leitura: crie uma Personal API key com permissão Write (Linear → Settings → Security & access) e conecte de novo em Integrações.'
  if (fail.code === 'LINEAR_INVALID_INPUT') return 'Mudança recusada: dado inválido.'
  if (fail.code === 'LINEAR_NOT_FOUND') return 'O Linear não conhece esta task.'
  if (fail.code === 'LINEAR_WRITE_REJECTED') return 'O Linear não aplicou a mudança.'
  return 'Não consegui falar com o Linear agora. Toque em Atualizar para tentar de novo.'
}

const failTextOf = (err: unknown) => failText(failOf(err as ApiError) ?? { code: '', detail: null })

// ---------------------------------------------------------------------------------------------------- shared state

// Per card, as cx-env's `linearWrites` and `linearDrafts`: the open picker, a write in flight, the notice and its
// undo, the comment being typed. Module state, so it survives a redraw, a trip to another card and the panel and the
// list showing the same card; one version number tells React it changed.
type Notice = { text: string; cls: '' | 'ok' | 'warn' }
type WriteState = {
  picker: 'state' | 'assign' | 'labels' | null
  busy: boolean
  sending: boolean
  notice: Notice | null
  undo: Patch | null
  undoTimer: ReturnType<typeof setTimeout> | undefined
  assignQuery: string
}
const LINEAR_UNDO_MS = 15_000
const COMMENT_MAX = 10_000
const PRIORITY_OPTIONS: [number, string][] = [
  [0, 'Sem'],
  [1, 'Urgente'],
  [2, 'Alta'],
  [3, 'Média'],
  [4, 'Baixa'],
]
const writes = new Map<string, WriteState>()
const drafts = new Map<string, string>()
const playing = new Set<string>()
let pop: { tag: string; anchor: HTMLElement } | null = null
let newTask: { stateName: string } | null = null
let playProject: { id: string; name: string; open: number; plus: boolean } | null = null
let version = 0
const listeners = new Set<() => void>()
const changed = () => {
  version++
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
const useStore = () => useSyncExternalStore(subscribe, () => version)
const stateOf = (tag: string) => {
  let st = writes.get(tag)
  if (!st) {
    st = { picker: null, busy: false, sending: false, notice: null, undo: null, undoTimer: undefined, assignQuery: '' }
    writes.set(tag, st)
  }
  return st
}

// ---------------------------------------------------------------------------------------------------- the reads on screen

const LIST_READS = ['linear_my_open_issues', 'linear_loose_issues', 'linear_project_detail', 'linear_search']

/** Puts `fields` on every copy of card `tag` on screen: its panel and its rows in my tasks, loose, a project, a search. */
function patchCard(tag: string, fields: Partial<IssueDetail>) {
  const row = { ...fields }
  for (const key of ['stateId', 'assigneeId', 'priorityLabel', 'comments'] as const) delete row[key]
  patchHubReads<IssueDetail | null>('linear_issue_detail', (d) => (d?.tag === tag ? { ...d, ...fields } : d))
  for (const tool of LIST_READS)
    patchHubReads<{ issues?: Issue[] } | null>(tool, (v) =>
      v?.issues?.some((i) => i.tag === tag)
        ? { ...v, issues: v.issues.map((i) => (i.tag === tag ? { ...i, ...row } : i)) }
        : v,
    )
}

const options = (ref: string | null) => useHubRead<TeamOptions | null>('linear_team_options', ref ? { ref } : null)

// ---------------------------------------------------------------------------------------------------- panel controls

/**
 * One change from a click (cx-env `linearChange`): the card shows the new value at once, the buttons stay blocked
 * until Linear answers, a refusal puts everything back with a warning, and a success offers "Desfazer" for a while.
 */
async function change(d: IssueDetail, o: TeamOptions | null, patch: Patch, what: string, isUndo = false) {
  const st = stateOf(d.tag)
  if (st.busy) return
  const before: Updated = {
    state: d.state,
    stateType: d.stateType,
    stateColor: d.stateColor,
    stateId: d.stateId,
    priority: d.priority,
    priorityLabel: d.priorityLabel,
    assignee: d.assignee,
    assigneeId: d.assigneeId,
    labels: d.labels,
  }
  const inverse: Patch = {}
  const shown: Partial<IssueDetail> = {}
  if (patch.stateId !== undefined) {
    inverse.stateId = before.stateId
    const s = o?.states.find((x) => x.id === patch.stateId)
    if (s) Object.assign(shown, { state: s.name, stateType: s.type, stateColor: s.color, stateId: s.id })
  }
  if (patch.assigneeId !== undefined) {
    inverse.assigneeId = before.assigneeId
    shown.assigneeId = patch.assigneeId
    shown.assignee = o?.people.find((x) => x.id === patch.assigneeId)?.name ?? null
  }
  if (patch.priority !== undefined) {
    inverse.priority = before.priority
    shown.priority = patch.priority
  }
  if (patch.labelIds !== undefined) {
    inverse.labelIds = before.labels.flatMap((l) => (l.id ? [l.id] : []))
    shown.labels = patch.labelIds.flatMap((id) => {
      const l = o?.labels.find((x) => x.id === id) ?? before.labels.find((x) => x.id === id)
      return l ? [{ id: l.id ?? id, name: l.name, color: l.color }] : []
    })
  }
  patchCard(d.tag, shown)
  st.busy = true
  st.notice = { text: 'Salvando no Linear…', cls: '' }
  st.undo = null
  changed()
  try {
    const got = await hubWrite<{ issue: IssueDetail }>('linear_update_issue', { tag: d.tag, patch })
    const u = got.issue
    patchCard(d.tag, {
      state: u.state,
      stateType: u.stateType,
      stateColor: u.stateColor,
      stateId: u.stateId,
      priority: u.priority,
      priorityLabel: u.priorityLabel,
      assignee: u.assignee,
      assigneeId: u.assigneeId,
      labels: u.labels,
    })
    if (isUndo) st.notice = { text: 'Desfeito.', cls: 'ok' }
    else {
      st.notice = { text: `${what} no Linear.`, cls: 'ok' }
      st.undo = inverse
      clearTimeout(st.undoTimer)
      st.undoTimer = setTimeout(() => {
        st.undo = null
        st.notice = null
        changed()
      }, LINEAR_UNDO_MS)
    }
  } catch (err) {
    patchCard(d.tag, before)
    st.notice = { text: failTextOf(err), cls: 'warn' }
  } finally {
    st.busy = false
    changed()
  }
}

/** The write controls under the card's actions (cx-env `linearControls`). */
export function LinearControls({ d }: { d: IssueDetail }) {
  useStore()
  const st = stateOf(d.tag)
  const opts = options(d.tag)
  const fail = failOf(opts.error)
  const notice = st.notice ? (
    <div className={`banner ${st.notice.cls}`}>
      {st.notice.text}
      {st.undo ? (
        <>
          {' '}
          <button
            type="button"
            className="btn small"
            disabled={st.busy}
            onClick={() => st.undo && void change(d, opts.data, st.undo, '', true)}
          >
            Desfazer
          </button>
        </>
      ) : null}
    </div>
  ) : null
  if (fail)
    return (
      <>
        {notice}
        <div className="banner warn">
          {failText(fail)}{' '}
          <button type="button" className="btn small" onClick={opts.refresh}>
            Tentar de novo
          </button>
        </div>
      </>
    )
  const o = opts.data
  if (!o)
    return (
      <>
        {notice}
        <LinearSpaced className="dim" bottom={8}>
          Carregando as opções do Linear…
        </LinearSpaced>
      </>
    )
  const toggle = (name: 'state' | 'assign' | 'labels') => {
    st.picker = st.picker === name ? null : name
    changed()
  }
  const pick = (name: 'state' | 'assign' | 'labels', label: ReactNode) => (
    <button
      type="button"
      className={`chip lpickbtn${st.picker === name ? ' on' : ''}`}
      disabled={st.busy}
      onClick={() => toggle(name)}
    >
      {label}
    </button>
  )
  const row = (label: string, inner: ReactNode) => (
    <div className="lrow">
      <span className="lk">{label}</span>
      {inner}
    </div>
  )
  let picker: ReactNode = null
  if (st.picker === 'state')
    picker = o.states.map((s) => (
      <button
        key={s.id}
        type="button"
        className={`lopt${s.id === d.stateId ? ' on' : ''}`}
        disabled={st.busy}
        onClick={() => void change(d, o, { stateId: s.id }, `Estado: ${s.name}`)}
      >
        <StateDot color={s.color} />
        {s.name}
      </button>
    ))
  else if (st.picker === 'assign') {
    const q = st.assignQuery.trim().toLowerCase()
    const people = o.people.filter((p) => q === '' || p.name.toLowerCase().includes(q))
    picker = (
      <>
        <input
          className="lsearch"
          type="search"
          placeholder="Buscar pessoa…"
          autoComplete="off"
          value={st.assignQuery}
          onChange={(e) => {
            st.assignQuery = e.target.value
            changed()
          }}
        />
        {q === '' || 'ninguém'.includes(q) ? (
          <button
            type="button"
            className={`lopt${d.assigneeId === null ? ' on' : ''}`}
            disabled={st.busy}
            onClick={() => void change(d, o, { assigneeId: null }, 'Sem responsável')}
          >
            Ninguém
          </button>
        ) : null}
        {people.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`lopt${p.id === d.assigneeId ? ' on' : ''}`}
            disabled={st.busy}
            onClick={() => void change(d, o, { assigneeId: p.id }, `Responsável: ${p.name}`)}
          >
            {p.isMe ? 'Eu · ' : ''}
            {p.name}
          </button>
        ))}
        {people.length === 0 ? <div className="dim">Ninguém com esse nome neste time.</div> : null}
      </>
    )
  } else if (st.picker === 'labels') {
    // The card's own labels stay togglable even when they are not among the team's (a workspace label).
    const own = d.labels.flatMap((l) =>
      l.id && !o.labels.some((x) => x.id === l.id) ? [{ id: l.id, name: l.name, color: l.color }] : [],
    )
    const all = [...o.labels, ...own]
    const ids = d.labels.flatMap((l) => (l.id ? [l.id] : []))
    picker = all.length ? (
      all.map((l) => {
        const on = ids.includes(l.id)
        return (
          <button
            key={l.id}
            type="button"
            className={`lopt${on ? ' on' : ''}`}
            disabled={st.busy}
            onClick={() =>
              void change(
                d,
                o,
                { labelIds: on ? ids.filter((x) => x !== l.id) : [...ids, l.id] },
                on ? `Label removida: ${l.name}` : `Label: ${l.name}`,
              )
            }
          >
            <ColorDot className="sdot" color={l.color} />
            {l.name}
          </button>
        )
      })
    ) : (
      <div className="dim">Este time não tem labels.</div>
    )
  }
  return (
    <>
      {notice}
      <div className="lwrite">
        {row(
          'Estado',
          pick(
            'state',
            <>
              <StateDot color={d.stateColor} />
              {d.state}
            </>,
          ),
        )}
        {row('Responsável', pick('assign', d.assignee ?? 'Ninguém'))}
        {row(
          'Prioridade',
          <span className="lseg">
            {PRIORITY_OPTIONS.map(([n, name]) => (
              <button
                key={n}
                type="button"
                className={`chip${d.priority === n ? ' on' : ''}`}
                disabled={st.busy}
                onClick={() => void change(d, o, { priority: n }, `Prioridade: ${name}`)}
              >
                {name}
              </button>
            ))}
          </span>,
        )}
        {row(
          'Labels',
          pick('labels', d.labels.length ? `${d.labels.length} label${d.labels.length > 1 ? 's' : ''}` : 'Sem labels'),
        )}
        {picker ? <div className="lpick">{picker}</div> : null}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------------------------------- comment

/** The comment box (cx-env `linearCommentBox`): Enter breaks the line, only the button sends. */
export function LinearCommentBox({ d }: { d: IssueDetail }) {
  useStore()
  const st = stateOf(d.tag)
  const [preview, setPreview] = useState(false)
  const text = drafts.get(d.tag) ?? ''
  const send = async () => {
    const body = text.trim()
    if (st.sending || body === '' || body.length > COMMENT_MAX) return
    st.sending = true
    changed()
    try {
      const got = await hubWrite<{ comment: IssueDetail['comments'][number] }>('linear_create_comment', {
        tag: d.tag,
        body,
      })
      const c = got.comment
      patchHubReads<IssueDetail | null>('linear_issue_detail', (v) =>
        v?.tag === d.tag
          ? { ...v, comments: [...v.comments, { author: c.author, body: c.body, createdAt: c.createdAt }] }
          : v,
      )
      drafts.delete(d.tag)
      st.notice = { text: 'Comentário publicado no Linear.', cls: 'ok' }
      st.undo = null
    } catch (err) {
      // The text stays in the box: nothing is lost on a refusal.
      st.notice = { text: failTextOf(err), cls: 'warn' }
    } finally {
      st.sending = false
      changed()
    }
  }
  return (
    <div className="lcompose">
      <textarea
        rows={3}
        maxLength={COMMENT_MAX}
        placeholder="Comentar em markdown… (Enter quebra a linha; envie com o botão)"
        readOnly={st.sending}
        value={text}
        onChange={(e) => {
          drafts.set(d.tag, e.target.value)
          changed()
        }}
      />
      <div className="lpreview lmd" hidden={!preview}>
        {preview ? (
          text.trim() === '' ? (
            <span className="dim">Nada para mostrar.</span>
          ) : (
            htmlOf(md(noImages(text)))
          )
        ) : null}
      </div>
      <div className="lcrow">
        <span className="dim">
          {text.length}/{COMMENT_MAX}
        </span>
        <V1Grow />
        <button type="button" className="btn sm" onClick={() => setPreview(!preview)}>
          Prévia
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={text.trim() === '' || st.sending}
          onClick={() => void send()}
        >
          Comentar
        </button>
      </div>
    </div>
  )
}

/** Linear's markdown images become plain links: the panel never loads an image from Linear (they need its login). */
export const noImages = (src: string) =>
  src.replace(
    /!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_, alt: string, url: string) => `[imagem${alt ? `: ${alt}` : ''}](${url})`,
  )

// ---------------------------------------------------------------------------------------------------- row state menu

/** The state glyph of a row or card (cx-env `[data-lin-state]`): opens the state menu under it. */
export const StateButton = ({ issue }: { issue: Issue }) => (
  <button
    type="button"
    className="lin-st"
    title={`${issue.state} · mudar o estado`}
    aria-label={`Estado ${issue.state}: mudar`}
    onClick={(e) => {
      e.preventDefault()
      e.stopPropagation()
      const same = pop?.tag === issue.tag
      pop = same ? null : { tag: issue.tag, anchor: e.currentTarget }
      changed()
    }}
  >
    <LinearStateIcon type={issue.stateType} color={issue.stateColor} />
  </button>
)

/** The current state's name of card `tag` from the reads on screen (its first row, else its panel). */
function stateNow(tag: string) {
  for (const tool of LIST_READS)
    for (const v of peekHubReads<{ issues?: Issue[] }>(tool)) {
      const hit = v.issues?.find((i) => i.tag === tag)
      if (hit) return hit.state
    }
  return peekHubReads<IssueDetail | null>('linear_issue_detail').find((d) => d?.tag === tag)?.state
}

/** A row's state change (cx-env `linearRowState`): shown at once, sent, put back with a warning when Linear refuses. */
async function rowState(tag: string, s: TeamOptions['states'][number], toast: ReturnType<typeof useV1Toast>) {
  const old = new Map<string, Partial<IssueDetail>>()
  for (const tool of [...LIST_READS, 'linear_issue_detail'])
    for (const v of peekHubReads<{ issues?: Issue[]; tag?: string } & Partial<Issue>>(tool)) {
      const hit = v.tag === tag ? v : v.issues?.find((i) => i.tag === tag)
      if (hit && !old.has(tag)) old.set(tag, { state: hit.state, stateType: hit.stateType, stateColor: hit.stateColor })
    }
  patchCard(tag, { state: s.name, stateType: s.type, stateColor: s.color })
  try {
    const got = await hubWrite<{ issue: IssueDetail }>('linear_update_issue', { tag, patch: { stateId: s.id } })
    const u = got.issue
    patchCard(tag, { state: u.state, stateType: u.stateType, stateColor: u.stateColor, stateId: u.stateId })
    toast(`${tag} agora está em ${u.state}.`, 'ok')
  } catch (err) {
    const before = old.get(tag)
    if (before) patchCard(tag, before)
    toast(`${tag}: ${failTextOf(err)}`)
  }
}

/** The state menu (cx-env `.lin-pop`): under the glyph, kept inside the window; Tab out, a click elsewhere, a scroll or a route change closes it. */
export function LinearStatePop() {
  useStore()
  const toast = useV1Toast()
  const el = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState<{ left: number; top: number } | null>(null)
  const tag = pop?.tag ?? null
  const opts = options(tag)
  useEffect(() => {
    if (!tag) return
    const close = () => {
      pop = null
      changed()
    }
    const onClick = (e: MouseEvent) => {
      if (el.current && e.target instanceof Node && !el.current.contains(e.target)) close()
    }
    const onScroll = (e: Event) => {
      if (el.current && e.target instanceof Node && !el.current.contains(e.target)) close()
    }
    document.addEventListener('click', onClick)
    document.addEventListener('scroll', onScroll, true)
    addEventListener('hashchange', close)
    addEventListener('resize', close)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('scroll', onScroll, true)
      removeEventListener('hashchange', close)
      removeEventListener('resize', close)
    }
  }, [tag])
  // After every draw: the menu's height changes as the states arrive, and it must not flash at the corner first.
  useLayoutEffect(() => {
    if (!pop || !el.current) return
    const r = pop.anchor.getBoundingClientRect()
    const w = el.current.offsetWidth
    const h = el.current.offsetHeight
    const left = Math.max(8, Math.min(r.left, innerWidth - w - 8))
    const top = r.bottom + 4 + h > innerHeight - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4
    setAt((was) => (was?.left === left && was.top === top ? was : { left, top }))
  })
  useEffect(() => {
    if (opts.data) el.current?.querySelector('button')?.focus()
  }, [opts.data])
  if (!tag) return null
  const fail = failOf(opts.error)
  const current = stateNow(tag)
  return (
    <div
      ref={el}
      className="lin-pop"
      role="menu"
      style={{ left: at?.left ?? 0, top: at?.top ?? 0 }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
          pop = null
          changed()
        }
      }}
    >
      <div className="hd">Mudar estado de {tag}…</div>
      {fail ? (
        <div className="msg">{failText(fail)}</div>
      ) : !opts.data ? (
        <div className="msg">Carregando os estados…</div>
      ) : opts.data.states.length ? (
        opts.data.states.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => {
              pop = null
              changed()
              void rowState(tag, s, toast)
            }}
          >
            <LinearStateIcon type={s.type} color={s.color} />
            <span>{s.name}</span>
            {s.name === current ? <span className="ck" /> : null}
          </button>
        ))
      ) : (
        <div className="msg">Este time não tem estados.</div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------- Nova task

/** "Nova task" (cx-env `[data-lin-new]`): opens the composer, in state `stateName` when it comes from a group's "+". */
export const openNewTask = (stateName = '') => {
  newTask = { stateName }
  changed()
}

type KnownTeam = { key: string; id: string | null; name: string; sample: string | null }
type MineRead = { issues: Issue[] }
type OverviewRead = { projects: { id: string; name: string; teams: { id: string; key: string; name: string }[] }[] }

/** The teams this screen knows (cx-env `linearKnownTeams`): from my tasks' TAGs and the projects read, newest first. */
function knownTeams(): KnownTeam[] {
  const map = new Map<string, KnownTeam>()
  for (const v of peekHubReads<MineRead>('linear_my_open_issues'))
    for (const i of v.issues) {
      const key = i.tag.replace(/-\d+$/, '')
      if (!map.has(key)) map.set(key, { key, id: null, name: key, sample: i.tag })
    }
  for (const v of peekHubReads<OverviewRead>('linear_projects_overview'))
    for (const p of v.projects)
      for (const t of p.teams ?? []) {
        const known = map.get(t.key) ?? { key: t.key, id: null, name: t.key, sample: null }
        map.set(t.key, { ...known, id: t.id, name: t.name || t.key })
      }
  return [...map.values()]
}

/** A team's open projects for the Projeto chip (cx-env `linearTeamProjects`). */
function teamProjects(team: KnownTeam) {
  const out = new Map<string, { id: string; name: string }>()
  for (const v of peekHubReads<OverviewRead>('linear_projects_overview'))
    for (const p of v.projects) if ((p.teams ?? []).some((t) => t.key === team.key)) out.set(p.id, p)
  for (const v of peekHubReads<MineRead>('linear_my_open_issues'))
    for (const i of v.issues) if (i.project && i.tag.startsWith(`${team.key}-`)) out.set(i.project.id, i.project)
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))
}

/** A click on the backdrop closes the box, as cx-env's one dialog listener (`e.target === dlg`). */
function useBackdropClose(ref: { current: HTMLDialogElement | null }) {
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    const onClick = (e: MouseEvent) => {
      if (e.target === dlg) dlg.close()
    }
    dlg.addEventListener('click', onClick)
    return () => dlg.removeEventListener('click', onClick)
  }, [ref])
}

/** The composer (cx-env `openLinearNew`): a plain box, never a form, so Enter in a field never creates anything. */
export function LinearNewTask() {
  useStore()
  const open = newTask !== null
  const ref = useRef<HTMLDialogElement>(null)
  useBackdropClose(ref)
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (open && !dlg.open) {
      dlg.showModal()
      dlg.querySelector<HTMLInputElement>('input[name=title]')?.focus()
    }
    if (!open && dlg.open) dlg.close()
  }, [open])
  return (
    <dialog
      className={`dlg${open ? ' lnew' : ''}`}
      ref={ref}
      onClose={() => {
        newTask = null
        changed()
      }}
    >
      {open ? <NewTaskForm stateName={newTask?.stateName ?? ''} close={() => ref.current?.close()} /> : null}
    </dialog>
  )
}

function NewTaskForm({ stateName, close }: { stateName: string; close: () => void }) {
  const toast = useV1Toast()
  const teams = knownTeams()
  const [team, setTeam] = useState(teams[0]?.key ?? '')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [priority, setPriority] = useState('0')
  const [state, setState] = useState<string | null>(null)
  const [assignee, setAssignee] = useState<string | null>(null)
  const [project, setProject] = useState('')
  const [more, setMore] = useState(false)
  const [sending, setSending] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)
  const known = teams.find((t) => t.key === team) ?? null
  const teamRef = known?.id ?? known?.sample ?? null
  const opts = options(teamRef)
  const o = opts.data
  const fail = failOf(opts.error)
  // A new team's states, people and projects are not the old one's: their choices go.
  const pickTeam = (key: string) => {
    setTeam(key)
    setState(null)
    setAssignee(null)
    setProject('')
  }
  const wanted = state ?? o?.states.find((s) => s.name === stateName)?.id ?? ''
  const stateChosen = o?.states.find((s) => s.id === wanted)
  const who = assignee ?? o?.people.find((p) => p.isMe)?.id ?? ''
  const projects = known ? teamProjects(known) : []
  const create = async () => {
    const t = title.trim()
    if (t === '') {
      titleRef.current?.focus()
      toast('Dê um título à task.')
      return
    }
    setSending(true)
    try {
      const got = await hubWrite<{ issue: { tag: string } }>('linear_create_issue', {
        teamKey: team.trim().toUpperCase(),
        title: t,
        description,
        priority: Number(priority),
        ...(wanted ? { stateId: wanted } : {}),
        ...(who ? { assigneeId: who } : {}),
        ...(project ? { projectId: project } : {}),
      })
      const tag = got.issue.tag
      // The new card may belong to the loose list or change a project's counts: those are read again on next view.
      void forgetHubReads(['linear_projects_overview', 'linear_loose_issues', 'linear_my_open_issues'])
      toast(`${tag} criada no Linear.`, 'ok')
      if (more) {
        setTitle('')
        setDescription('')
        titleRef.current?.focus()
        return
      }
      close()
      go(`#linear/issue/${tag}`)
    } catch (err) {
      toast(`Nova task: ${failTextOf(err)}`)
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="lnew-form">
      <div className="lnew-head">
        {teams.length > 0 ? (
          <select
            className="lnew-team"
            name="team"
            aria-label="Time"
            value={team}
            onChange={(e) => pickTeam(e.target.value)}
          >
            {teams.map((t) => (
              <option key={t.key} value={t.key}>
                {t.key}
              </option>
            ))}
          </select>
        ) : (
          <LinearTeamKeyInput value={team} onChange={pickTeam} />
        )}
        <span>› Nova task</span>
        <span className="sp" />
        <button type="button" className="iconbtn" title="Fechar" aria-label="Fechar" onClick={close}>
          <V1Icon name="close" />
        </button>
      </div>
      <input
        ref={titleRef}
        className="lnew-title"
        name="title"
        placeholder="Título da task"
        maxLength={255}
        autoComplete="off"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        className="lnew-desc"
        name="description"
        placeholder="Adicione uma descrição… (markdown)"
        maxLength={100000}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
      />
      {/* Same order as cx-env: state, priority, assignee, project; before the team's options arrive only priority,
          project and the "Lendo…" chip. */}
      <div className="lnew-chips">
        {o ? (
          <label className="lnew-chip">
            {stateChosen ? (
              <LinearStateIcon type={stateChosen.type} color={stateChosen.color} />
            ) : (
              <LinearDefaultStateIcon />
            )}
            <select name="state" aria-label="Estado" value={wanted} onChange={(e) => setState(e.target.value)}>
              <option value="">Estado padrão</option>
              {o.states.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="lnew-chip">
          <LinearPriorityIcon p={Number(priority)} />
          <select
            name="priority"
            aria-label="Prioridade"
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
          >
            {PRIORITY_OPTIONS.map(([n, name]) => (
              <option key={n} value={String(n)}>
                {n === 0 ? 'Sem prioridade' : name}
              </option>
            ))}
          </select>
        </label>
        {o ? (
          <label className="lnew-chip">
            <LinearAtAvatar />
            <select name="assignee" aria-label="Responsável" value={who} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">Sem responsável</option>
              {o.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.isMe ? 'Eu · ' : ''}
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="lnew-chip">
          <V1Icon name="grid" />
          <select name="project" aria-label="Projeto" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">Sem projeto</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {o || teamRef === null ? null : (
          <span className="lnew-chip wait">{fail ? failText(fail) : 'Lendo estados e pessoas…'}</span>
        )}
      </div>
      <div className="lnew-foot">
        <label className="lnew-more">
          <input type="checkbox" name="more" checked={more} onChange={(e) => setMore(e.target.checked)} />
          Criar mais
        </label>
        <button type="button" className="lin-cta" disabled={sending} onClick={() => void create()}>
          Criar task
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------- ▶

/** Why a launch was refused, as words; DR337 opens the terminal that already has the work (cx-env TAG_BUSY). */
function playRefused(err: unknown, what: string, toast: ReturnType<typeof useV1Toast>) {
  const e = err as ApiError
  const busy = e?.code === 'DR337' ? /session: ([A-Za-z0-9_-]+)\.?$/.exec(e.message ?? '')?.[1] : undefined
  if (busy) {
    go(`#terminal/${busy}`)
    toast(`${what} já está rodando; abri o terminal.`, 'ok')
  } else if (e?.code === 'DR336')
    toast(`Executar ${what}: defina o que "Novo terminal" abre nas configurações avançadas do projeto.`)
  else toast(`Executar ${what}: ${e?.message ?? String(err)}`)
}

/** One launch per card or project at a time; held a moment past the answer, as cx-env's, so a double tap opens one. */
function usePlay() {
  useStore()
  const toast = useV1Toast()
  const launcher = useLaunchSession()
  return async (key: string, what: string, target: () => Promise<Parameters<typeof launcher.launch>[0]>) => {
    if (playing.has(key)) return
    playing.add(key)
    changed()
    try {
      await launcher.launch(await target())
      toast(`${what}: abrindo o terminal.`, 'ok')
    } catch (err) {
      playRefused(err, what, toast)
    } finally {
      setTimeout(() => {
        playing.delete(key)
        changed()
      }, 1_500)
    }
  }
}

/** ▶ on a task (cx-env `linearPlayTask`): a terminal with the project's defaults that runs `/work <TAG> --auto`. */
export function PlayTask({ issue }: { issue: Issue }) {
  const play = usePlay()
  if (closed(issue)) return null
  return (
    <button
      type="button"
      className="iconbtn small playbtn"
      title={`Executar ${issue.tag}: abre um terminal Claude que roda /work ${issue.tag} --auto (só no PC)`}
      aria-label={`Executar ${issue.tag}`}
      disabled={playing.has(`task:${issue.tag}`)}
      onClick={(e) => {
        e.stopPropagation()
        void play(`task:${issue.tag}`, issue.tag, async () => ({ linearTag: issue.tag }))
      }}
    >
      <V1Icon name="play" />
    </button>
  )
}

/** ▶ on a project (cx-env `linearPlayProject`): confirmed first, as it opens a Claude that may open more. */
export function PlayProject({ id, name, open, plus }: { id: string; name: string; open: number; plus: boolean }) {
  useStore()
  if (open === 0) return null
  return (
    <button
      type="button"
      className="iconbtn small playbtn"
      title="Orquestrar o projeto: abre um Claude que decide como resolver as tasks abertas (só no PC)"
      aria-label={`Orquestrar ${name}`}
      disabled={playing.has(`project:${id}`)}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        playProject = { id, name, open, plus }
        changed()
      }}
    >
      <V1Icon name="play" />
    </button>
  )
}

type ProjectRead = { id: string; name: string; url: string; issues: Issue[] }

/** "Abrir orquestrador?" (cx-env `[data-play-project-form]`): the project's open TAGs go into its first prompt. */
export function LinearPlayProjectDialog() {
  useStore()
  const play = usePlay()
  const ref = useRef<HTMLDialogElement>(null)
  const p = playProject
  const open = p !== null
  useBackdropClose(ref)
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (open && !dlg.open) dlg.showModal()
    if (!open && dlg.open) dlg.close()
  }, [open])
  const count = p ? `${p.open}${p.plus ? '+' : ''}` : ''
  const noun = p && p.open === 1 && !p.plus ? 'task aberta' : 'tasks abertas'
  return (
    <dialog
      className="dlg"
      ref={ref}
      onClose={() => {
        playProject = null
        changed()
      }}
    >
      {p ? (
        <form
          method="dialog"
          className="dlg-form"
          onSubmit={(e) => {
            const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
            if (submitter?.value !== 'play') return
            void play(`project:${p.id}`, p.name, async () => {
              const d = await fetchHubRead<ProjectRead | null>('linear_project_detail', { id: p.id })
              const tags = (d?.issues ?? []).filter((i) => !closed(i)).map((i) => i.tag)
              if (!d || tags.length === 0) throw new Error('o projeto não tem tasks abertas agora.')
              return { linearProject: { id: p.id, name: d.name, url: d.url, tags } }
            })
          }}
        >
          <div className="dlg-head">
            <V1DlgText>
              <h3>
                {count} {noun} em «{p.name}». Abrir orquestrador?
              </h3>
              <div className="sub2">
                Abre um Claude que decide como resolver cada task e pode abrir vários terminais. Usa o limite do seu
                plano Claude e a RAM livre do PC.
              </div>
            </V1DlgText>
          </div>
          <div className="dlg-actions">
            <button type="button" className="btn" onClick={() => ref.current?.close()}>
              Cancelar
            </button>
            <button className="btn cta" value="play" type="submit">
              Abrir orquestrador
            </button>
          </div>
        </form>
      ) : null}
    </dialog>
  )
}
