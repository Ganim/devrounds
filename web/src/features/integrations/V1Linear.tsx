import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { refreshHubReads, useHubRead, useMemberPref } from '../../data/resources.ts'
import { useV1Toast, V1Icon, type V1Panel, V1PanelTitle } from '../../ui/v1/kit.tsx'
import {
  ColorDot,
  LinearPriorityIcon,
  LinearProjectSub,
  LinearSpaced,
  LinearStateIcon,
  StateDot,
} from '../../ui/v1/linear.tsx'
import { ago } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { md } from '../../ui/v2/md.ts'
import { svgOf } from '../../ui/v2/svg.tsx'

// The Projetos screen (P5-T54): cx-env page.html @7d69dd2 `linearScreen`, `linearProjectsHtml`, `linearProjectCard`,
// `linearIssuesHtml`, `linearRow`, `linearSearchHtml`, `linearPanel` as the same DOM, classes and words. Linear is read
// through the hub's linear provider (control-plane providers/linear/board.ts), each read a member's audited call kept
// a minute; the grid's filter (scope, teams, status, order, pinned, hidden) is the member pref `linear.projects`, so it
// follows them to every device as cx-env's daemon prefs do.

type Label = { id?: string; name: string; color: string }
type ProjectRef = { id: string; name: string; state: string; stateType: string; stateColor: string; progress: number }
type Issue = {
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
type Mine = { issues: Issue[]; hasMore: boolean }
type Stage = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled'
type Counts = Record<Stage, number>
type Team = { id: string; key: string; name: string }
type ProjectOverview = ProjectRef & {
  targetDate: string | null
  counts: Counts
  total: number
  partial: boolean
  teams: Team[]
}
type Overview = {
  scope: Scope
  projects: ProjectOverview[]
  hasMore: boolean
  loose: { counts: Counts; total: number; partial: boolean }
}
type IssueDetail = Issue & {
  description: string
  priority: number
  assignee: string | null
  labels: Label[]
  project: ProjectRef | null
  comments: { author: string; body: string; createdAt: string }[]
  hasMoreComments: boolean
}
type ProjectDetail = ProjectRef & {
  url: string
  description: string
  lead: string | null
  targetDate: string | null
  issues: Issue[]
  hasMoreIssues: boolean
}
type Search = { issues: Issue[]; projects: (ProjectRef & { url: string })[] }
type Scope = 'relevant' | 'teams'
type Prefs = { scope: Scope; teams: string[]; statuses: string[]; sort: string; hidden: string[]; pinned: string[] }

const PREFS: Prefs = { scope: 'relevant', teams: [], statuses: [], sort: 'mine', hidden: [], pinned: [] }
const CARD_CUT = 4000
const SEARCH_DEBOUNCE_MS = 400
const PRIORITY: Record<number, [string, string]> = {
  1: ['Urgente', 'bad'],
  2: ['Alta', 'warn'],
  3: ['Média', 'info'],
  4: ['Baixa', ''],
}
const STATE_ORDER: Record<string, number> = { started: 0, unstarted: 1, triage: 2, backlog: 3 }
const STAGES: [Stage, string, string][] = [
  ['backlog', 'Backlog', 'Backlog'],
  ['unstarted', 'A fazer', 'A fazer'],
  ['started', 'Em andamento', 'Em curso'],
  ['completed', 'Concluído', 'Feito'],
  ['canceled', 'Cancelado', 'Cancel.'],
]
const SCOPES: [Scope, string][] = [
  ['relevant', 'Relevantes'],
  ['teams', 'Todos'],
]
const PROJECT_STATUSES = [
  ['started', 'Em andamento'],
  ['planned', 'Planejado'],
  ['paused', 'Pausado'],
  ['backlog', 'Backlog'],
]
const SORTS = [
  ['mine', 'Minhas tasks'],
  ['updated', 'Atualizados'],
  ['progress', 'Progresso'],
  ['name', 'Nome'],
]
const PIN_MAX = 20
const HIDE_MAX = 200
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez']
const LAYOUT_KEY = 'devrounds.linear-layout'
const NO_ARGS = {}

// Kept outside the render, as cx-env keeps its module state: a redraw or a route change leaves them as they were.
const knownCounts: Record<Scope, { count: number; more: boolean } | null> = { relevant: null, teams: null }
let layoutChoice: 'list' | 'board' = (() => {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'board' ? 'board' : 'list'
  } catch {
    return 'list'
  }
})()

const go = (hash: string) => {
  location.hash = hash
}
const emptyCounts = (): Counts => ({ backlog: 0, unstarted: 0, started: 0, completed: 0, canceled: 0 })
const closed = (issue: Issue) => issue.stateType === 'completed' || issue.stateType === 'canceled'
const initials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('')
const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : '')
const longDate = (d: string | null) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d ?? ''))
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}
function shortDate(iso: string | undefined) {
  const d = new Date(String(iso ?? ''))
  if (Number.isNaN(d.getTime())) return ''
  const year = d.getFullYear() === new Date().getFullYear() ? '' : ` ${String(d.getFullYear()).slice(2)}`
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`
}

// ---------------------------------------------------------------------------------------------------- failures

type Fail = { code: string; detail: string | null }

/** A failed read in cx-env's words: DevRounds' hub codes to the panel's LINEAR_* ones. */
function failOf(error: ApiError | null): Fail | null {
  if (!error) return null
  const text = error.message ?? ''
  if (['DR315', 'DR403', 'DR201'].includes(error.code)) return { code: 'LINEAR_NOT_CONNECTED', detail: null }
  if (/HTTP 429|RATELIMITED/i.test(text)) return { code: 'LINEAR_RATE_LIMITED', detail: null }
  if (/HTTP 401|authenticat/i.test(text)) return { code: 'LINEAR_KEY_REJECTED', detail: null }
  if (/HTTP 400/.test(text)) return { code: 'LINEAR_QUERY_INVALID', detail: text.slice(0, 200) }
  return { code: 'LINEAR_UNAVAILABLE', detail: null }
}

function failText(fail: Fail) {
  if (fail.code === 'LINEAR_RATE_LIMITED') return 'O limite do Linear já passou: toque em Atualizar.'
  if (fail.code === 'LINEAR_NOT_CONNECTED')
    return 'O Linear não está conectado. Cole a Personal API key em Integrações.'
  if (fail.code === 'LINEAR_KEY_REJECTED') return 'O Linear recusou a chave. Conecte de novo em Integrações.'
  if (fail.code === 'LINEAR_QUERY_INVALID')
    return `O Linear recusou a consulta (LINEAR_QUERY_INVALID)${fail.detail ? `: ${fail.detail}` : ''}. Avise quem mantém o DevRounds.`
  return 'Não consegui falar com o Linear agora. Toque em Atualizar para tentar de novo.'
}

function FailBox({ fail, retry }: { fail: Fail; retry?: () => void }) {
  const needsKey = fail.code === 'LINEAR_NOT_CONNECTED' || fail.code === 'LINEAR_KEY_REJECTED'
  return (
    <div className="banner warn">
      {failText(fail)}
      {needsKey ? (
        <>
          {' '}
          <button type="button" className="btn small" onClick={() => go('#integrations')}>
            Abrir Integrações
          </button>
        </>
      ) : retry ? (
        <>
          {' '}
          <button type="button" className="btn small" onClick={retry}>
            Tentar de novo
          </button>
        </>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------- pieces

const Bar = ({ pct }: { pct: number }) => (
  <div className="bar">
    <span className="progress" style={{ width: `${Math.max(0, Math.min(100, pct || 0)).toFixed(1)}%` }} />
  </div>
)

function PlayTask({ issue }: { issue: Issue }) {
  const toast = useV1Toast()
  if (closed(issue)) return null
  return (
    <button
      type="button"
      className="iconbtn small playbtn"
      title={`Executar ${issue.tag}: abre um terminal Claude que roda /work ${issue.tag} --auto (só no PC)`}
      aria-label={`Executar ${issue.tag}`}
      onClick={(e) => {
        e.stopPropagation()
        toast(`Executar ${issue.tag}: o ▶ do Linear chega na P5-T66.`)
      }}
    >
      <V1Icon name="play" />
    </button>
  )
}

const StateButton = ({ issue }: { issue: Issue }) => (
  <button
    type="button"
    className="lin-st"
    title={`${issue.state} · mudar o estado`}
    aria-label={`Estado ${issue.state}: mudar`}
  >
    <LinearStateIcon type={issue.stateType} color={issue.stateColor} />
  </button>
)

const PrioritySpan = ({ issue }: { issue: Issue }) => (
  <span className="lin-prio" title={`Prioridade: ${PRIORITY[issue.priority ?? 0]?.[0] ?? 'sem'}`}>
    <LinearPriorityIcon p={issue.priority ?? 0} />
  </span>
)

function Pills({ issue }: { issue: Issue }) {
  return (
    <>
      {issue.project ? (
        <span className="lin-pill" title="Projeto">
          <V1Icon name="grid" />
          {issue.project.name}
        </span>
      ) : null}
      {(issue.labels ?? []).map((l) => (
        <span key={l.name} className="lin-pill">
          <ColorDot color={l.color} />
          {l.name}
        </span>
      ))}
    </>
  )
}

/** One task as a Linear row; the state glyph and the row both open the card. */
function Row({ issue, sel }: { issue: Issue; sel: boolean }) {
  const assignee =
    'assignee' in issue ? (
      issue.assignee ? (
        <span className="lin-avatar" title={issue.assignee}>
          {initials(issue.assignee)}
        </span>
      ) : (
        <span className="lin-avatar none" title="Sem responsável" />
      )
    ) : null
  return (
    <div className={`lin-row${sel ? ' sel' : ''}`} data-go={`#linear/issue/${issue.tag}`}>
      <PrioritySpan issue={issue} />
      <span className="lin-tag">{issue.tag}</span>
      <StateButton issue={issue} />
      <span className="lin-title" title={issue.title}>
        {issue.title}
      </span>
      <span className="lin-meta">
        <Pills issue={issue} />
      </span>
      <PlayTask issue={issue} />
      <span className="lin-date">{shortDate(issue.updatedAt)}</span>
      {assignee}
    </div>
  )
}

/** Tasks by state, started first (Linear's order for an active view). */
function stateGroups(issues: Issue[]) {
  const states = new Map<string, { name: string; type: string; color: string; issues: Issue[] }>()
  for (const issue of issues) {
    let group = states.get(issue.state)
    if (!group) {
      group = { name: issue.state, type: issue.stateType, color: issue.stateColor, issues: [] }
      states.set(issue.state, group)
    }
    group.issues.push(issue)
  }
  return [...states.values()].sort((a, b) => (STATE_ORDER[a.type] ?? 9) - (STATE_ORDER[b.type] ?? 9))
}

const newTask = () => window.open('https://linear.app/new', '_blank', 'noreferrer')

const AddButton = ({ state }: { state: string }) => (
  <button
    type="button"
    className="lin-add"
    title={`Nova task em ${state}`}
    aria-label={`Nova task em ${state}`}
    onClick={newTask}
  >
    <V1Icon name="plus" />
  </button>
)

function Issues({ issues, openId, layout }: { issues: Issue[]; openId: string | null; layout: 'list' | 'board' }) {
  const groups = stateGroups(issues)
  if (layout === 'board')
    return (
      <div className="lin-board">
        {groups.map((g) => (
          <div key={g.name} className="lin-col">
            <div className="lin-colhead">
              <LinearStateIcon type={g.type} color={g.color} />
              {g.name} <span className="n">{g.issues.length}</span>
              <span className="sp" />
              <AddButton state={g.name} />
            </div>
            <div className="lin-cards">
              {g.issues.map((i) => (
                <div
                  key={i.tag}
                  className={`lin-card${i.tag === openId ? ' sel' : ''}`}
                  data-go={`#linear/issue/${i.tag}`}
                >
                  <div className="t1">
                    <span className="lin-tag">{i.tag}</span>
                    <span className="sp" />
                    <PlayTask issue={i} />
                    <StateButton issue={i} />
                  </div>
                  <div className="t2">{i.title}</div>
                  <div className="t3">
                    <PrioritySpan issue={i} />
                    <Pills issue={i} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  return (
    <div className="lin-list">
      {groups.map((g) => (
        <div key={g.name}>
          <div className="lin-group">
            <LinearStateIcon type={g.type} color={g.color} />
            {g.name} <span className="n">{g.issues.length}</span>
            <span className="sp" />
            <AddButton state={g.name} />
          </div>
          {g.issues.map((i) => (
            <Row key={i.tag} issue={i} sel={i.tag === openId} />
          ))}
        </div>
      ))}
    </div>
  )
}

/** Where "mais no Linear" goes: the viewer's assigned list in the workspace of the first card. */
function moreUrl(issues: Issue[]) {
  const m = /^(https:\/\/linear\.app\/[^/]+)\//.exec(issues[0]?.url ?? '')
  return m ? `${m[1]}/my-issues/assigned` : 'https://linear.app'
}

// cx-env draws these two without a React handler: the search glyph is plain markup, the layout switch a role=group div.
const SEARCH_GLYPH = svgOf(
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="M10.5 10.5 14 14"></path></svg>',
)
const asGroup = (el: HTMLDivElement | null) => {
  el?.setAttribute('role', 'group')
  el?.setAttribute('aria-label', 'Exibição')
}

/**
 * cx-env's delegated `[data-go]` click: a row, a card or a chip goes to its hash, unless the click landed on a link or
 * on one of its own buttons (▶, ⋯, the menu). The state glyph has no popover yet (P5-T66), so it opens the card.
 */
function useDataGo() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null
      const el = target?.closest<HTMLElement>('[data-go]')
      if (!el?.dataset.go || target?.closest('a, button:not(.lin-st)')) return
      go(el.dataset.go)
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])
}

const Dim = ({ children }: { children: ReactNode }) => (
  <LinearSpaced className="dim" top={12}>
    {children}
  </LinearSpaced>
)

// ---------------------------------------------------------------------------------------------------- projects

type CardProject = {
  id: string | null
  name: string
  state?: string
  stateColor?: string
  progress?: number
  targetDate?: string | null
  counts: Counts
  total: number
  partial: boolean
}

function ProjectCard({
  p,
  open,
  pinned,
  hidden,
  menu,
  onMenu,
  onPin,
  onHide,
}: {
  p: CardProject
  open: boolean
  pinned?: boolean
  hidden?: boolean
  menu?: boolean
  onMenu?: () => void
  onPin?: () => void
  onHide?: () => void
}) {
  const toast = useV1Toast()
  const { total, counts } = p
  const plus = p.partial ? '+' : ''
  const dimmed = p.id === null && total === 0
  const pct = Math.round(Math.max(0, Math.min(1, p.progress ?? 0)) * 100)
  const noun = total === 1 && !plus ? 'task' : 'tasks'
  const totalText =
    total === 0
      ? p.id === null
        ? 'Nenhuma task sua sem projeto'
        : 'Sem tasks'
      : `${total}${plus} ${p.id === null ? (noun === 'task' ? 'task aberta sua' : 'tasks abertas suas') : noun}${p.partial ? ' · contagem parcial' : ''}`
  const openTasks = counts.backlog + counts.unstarted + counts.started
  const target = longDate(p.targetDate ?? null)
  const href = p.id === null ? '#linear/loose' : `#linear/project/${p.id}`
  return (
    <div
      className={`card${dimmed ? '' : ' click'} lpc${dimmed ? ' lempty' : ''}${open ? ' sel' : ''}`}
      data-go={dimmed ? undefined : href}
    >
      <div className="lpc-top">
        <div className="lpc-name">
          {pinned ? (
            <span className="lpc-pin" title="Fixado" role="img" aria-label="Fixado">
              <V1Icon name="pin" />
            </span>
          ) : null}
          {p.name}
        </div>
        {p.id === null ? null : (
          <span className="lpc-status" title="Status do projeto">
            {/^#[0-9a-fA-F]{6}$/.test(p.stateColor ?? '') ? (
              <StateDot color={p.stateColor ?? ''} />
            ) : (
              <span className="sdot" />
            )}
            {p.state || 'Projeto'}
          </span>
        )}
        <span className="lpc-actions">
          {p.id !== null && openTasks > 0 ? (
            <button
              type="button"
              className="iconbtn small playbtn"
              title="Orquestrar o projeto: abre um Claude que decide como resolver as tasks abertas (só no PC)"
              aria-label={`Orquestrar ${p.name}`}
              onClick={(e) => {
                e.stopPropagation()
                toast(`Orquestrar ${p.name}: o ▶ do Linear chega na P5-T66.`)
              }}
            >
              <V1Icon name="play" />
            </button>
          ) : null}
          {p.id === null ? null : (
            <button
              type="button"
              className="iconbtn small"
              aria-label={`Mais ações de ${p.name}`}
              aria-expanded={menu ? 'true' : 'false'}
              title="Mais ações"
              onClick={(e) => {
                e.stopPropagation()
                onMenu?.()
              }}
            >
              <V1Icon name="more" />
            </button>
          )}
        </span>
      </div>
      {p.id !== null && menu ? (
        <div className="lpc-menu">
          <button
            type="button"
            className="chip"
            onClick={(e) => {
              e.stopPropagation()
              onPin?.()
            }}
          >
            {pinned ? 'Desafixar' : 'Fixar no topo'}
          </button>
          <button
            type="button"
            className="chip"
            onClick={(e) => {
              e.stopPropagation()
              onHide?.()
            }}
          >
            {hidden ? 'Reexibir' : 'Ocultar'}
          </button>
        </div>
      ) : null}
      {p.id === null ? null : (
        <>
          <div className="lpc-meta">
            <span>
              <b>{pct}%</b> concluído
            </span>
            {target ? <span>meta {target}</span> : null}
          </div>
          <Bar pct={pct} />
        </>
      )}
      <div className="lstack" role="img" aria-label="Tasks por etapa">
        {STAGES.filter(([key]) => counts[key] > 0).map(([key, label]) => (
          <span
            key={key}
            className={`st-${key}`}
            style={{ width: `${((counts[key] / total) * 100).toFixed(2)}%` }}
            title={`${label} · ${counts[key]}`}
          />
        ))}
      </div>
      <div className="lstages">
        {STAGES.map(([key, label, short]) => (
          <div key={key} title={label}>
            <b>{counts[key]}</b>
            <small>
              <i className={`st-${key}`} />
              {short}
            </small>
          </div>
        ))}
      </div>
      <div className="lpc-total">{totalText}</div>
    </div>
  )
}

const Chip = ({ label, on, onClick, title }: { label: string; on: boolean; onClick: () => void; title?: string }) => (
  <button
    type="button"
    className={`chip${on ? ' on' : ''}`}
    aria-pressed={on ? 'true' : 'false'}
    title={title}
    onClick={onClick}
  >
    {label}
  </button>
)

/**
 * `shown`: the projects that pass the filters, pinned first in pin order, then the chosen order ('mine' = most of my
 * open tasks, ties by recent update); `hidden`: the hidden ones in this reading, whatever the filters.
 */
function arrange(projects: ProjectOverview[], lp: Prefs, mine: Map<string, number>, name: string) {
  const hiddenIds = new Set(lp.hidden)
  const needle = name.trim().toLowerCase()
  const indexOf = new Map(projects.map((p, i) => [p.id, i]))
  const passes = (p: ProjectOverview) =>
    (lp.teams.length === 0 || p.teams.some((t) => lp.teams.includes(t.id))) &&
    (lp.statuses.length === 0 || lp.statuses.includes(p.stateType)) &&
    (needle === '' || p.name.toLowerCase().includes(needle))
  const byUpdate = (a: ProjectOverview, b: ProjectOverview) => (indexOf.get(a.id) ?? 0) - (indexOf.get(b.id) ?? 0)
  const orders: Record<string, (a: ProjectOverview, b: ProjectOverview) => number> = {
    mine: (a, b) => (mine.get(b.id) ?? 0) - (mine.get(a.id) ?? 0) || byUpdate(a, b),
    updated: byUpdate,
    progress: (a, b) => b.progress - a.progress || byUpdate(a, b),
    name: (a, b) => a.name.localeCompare(b.name, 'pt-BR') || byUpdate(a, b),
  }
  const visible = projects.filter((p) => !hiddenIds.has(p.id) && passes(p))
  const pinned = lp.pinned.flatMap((id) => visible.filter((p) => p.id === id))
  const rest = visible.filter((p) => !lp.pinned.includes(p.id)).sort(orders[lp.sort] ?? byUpdate)
  return { shown: [...pinned, ...rest], hidden: projects.filter((p) => hiddenIds.has(p.id)) }
}

function Projects({
  overview,
  mine,
  lp,
  setPrefs,
  open,
}: {
  overview: ReturnType<typeof useHubRead<Overview>>
  mine: Mine | null
  lp: Prefs
  setPrefs: (patch: Partial<Prefs>) => void
  open: string | null
}) {
  const toast = useV1Toast()
  const [name, setName] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const data = overview.data
  const teams = [...new Map((data?.projects ?? []).flatMap((p) => p.teams).map((t) => [t.id, t])).values()].sort(
    (a, b) => a.key.localeCompare(b.key),
  )
  const filtering = lp.teams.length > 0 || lp.statuses.length > 0 || name.trim() !== ''
  const scopeCount = (scope: Scope) => {
    const known = data?.scope === scope ? { count: data.projects.length, more: data.hasMore } : knownCounts[scope]
    return known ? `${known.count}${known.more ? '+' : ''}` : '…'
  }
  const bar = (
    <div className="lbar">
      <div className="lrow">
        {SCOPES.map(([id, label]) => (
          <Chip
            key={id}
            label={`${label} ${scopeCount(id)}`}
            on={lp.scope === id}
            onClick={() => {
              setMenuFor(null)
              setPrefs({ scope: id })
            }}
          />
        ))}
        {filtering ? (
          <Chip
            label="Limpar filtros"
            on={false}
            onClick={() => {
              setName('')
              setPrefs({ teams: [], statuses: [] })
            }}
          />
        ) : null}
      </div>
      {teams.length < 2 ? null : (
        <div className="lrow">
          <span className="llabel">Time</span>
          {teams.map((t) => (
            <Chip
              key={t.id}
              label={t.key || t.name}
              title={t.name}
              on={lp.teams.includes(t.id)}
              onClick={() => setPrefs({ teams: toggle(lp.teams, t.id) })}
            />
          ))}
        </div>
      )}
      <div className="lrow">
        <span className="llabel">Status</span>
        {PROJECT_STATUSES.map(([id, label]) => (
          <Chip
            key={id}
            label={label}
            on={lp.statuses.includes(id)}
            onClick={() => setPrefs({ statuses: toggle(lp.statuses, id) })}
          />
        ))}
      </div>
      <div className="lrow">
        <span className="llabel">Ordem</span>
        {SORTS.map(([id, label]) => (
          <Chip key={id} label={label} on={lp.sort === id} onClick={() => setPrefs({ sort: id })} />
        ))}
      </div>
      <input
        className="lname"
        type="search"
        placeholder="Filtrar projetos por nome"
        aria-label="Filtrar projetos por nome"
        value={name}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setName(e.target.value)}
      />
    </div>
  )
  if (overview.loading && !data)
    return (
      <>
        {bar}
        <div className="empty">Lendo os projetos no Linear…</div>
      </>
    )
  const fail = failOf(overview.error)
  if (fail)
    return (
      <>
        {bar}
        <FailBox fail={fail} retry={overview.refresh} />
      </>
    )
  const mineByProject = new Map<string, number>()
  for (const issue of mine?.issues ?? [])
    if (issue.project) mineByProject.set(issue.project.id, (mineByProject.get(issue.project.id) ?? 0) + 1)
  const { shown, hidden } = arrange(data?.projects ?? [], lp, mineByProject, name)
  const pin = (id: string) => {
    setMenuFor(null)
    if (!lp.pinned.includes(id) && lp.pinned.length >= PIN_MAX) {
      toast(`Dá para fixar até ${PIN_MAX} projetos. Desafixe um antes.`)
      return
    }
    // Pinning a hidden project shows it again: a pinned card out of sight would be a trap.
    setPrefs({ pinned: toggle(lp.pinned, id), hidden: lp.hidden.filter((x) => x !== id) })
  }
  const hide = (id: string) => {
    setMenuFor(null)
    if (!lp.hidden.includes(id) && lp.hidden.length >= HIDE_MAX) {
      toast(`Dá para ocultar até ${HIDE_MAX} projetos.`)
      return
    }
    setPrefs({ hidden: toggle(lp.hidden, id), pinned: lp.pinned.filter((x) => x !== id) })
  }
  const card = (p: ProjectOverview, isHidden: boolean) => (
    <ProjectCard
      key={p.id}
      p={p}
      open={p.id === open}
      pinned={lp.pinned.includes(p.id)}
      hidden={isHidden}
      menu={p.id === menuFor}
      onMenu={() => setMenuFor(menuFor === p.id ? null : p.id)}
      onPin={() => pin(p.id)}
      onHide={() => hide(p.id)}
    />
  )
  const loose = data?.loose
  return (
    <>
      {bar}
      <div className="lgrid">
        {/* "Sem projeto" first, always: it never depends on a filter. */}
        <ProjectCard
          p={{
            id: null,
            name: 'Sem projeto',
            counts: loose?.counts ?? emptyCounts(),
            total: loose?.total ?? 0,
            partial: !!loose?.partial,
          }}
          open={false}
        />
        {shown.map((p) => card(p, false))}
      </div>
      {shown.length > 0 ? null : filtering ? (
        <Dim>Nenhum projeto com esses filtros.</Dim>
      ) : lp.scope === 'relevant' ? (
        <Dim>Nenhum projeto seu aberto. Toque em «Todos» para ver os projetos dos seus times.</Dim>
      ) : null}
      {data?.hasMore ? <Dim>Há mais projetos ativos no Linear além destes.</Dim> : null}
      {hidden.length === 0 ? null : (
        <div className="lhidden">
          <Chip label={`Ocultos (${hidden.length})`} on={showHidden} onClick={() => setShowHidden(!showHidden)} />
          {showHidden ? (
            <LinearSpaced className="lgrid" top={12}>
              {hidden.map((p) => card(p, true))}
            </LinearSpaced>
          ) : null}
        </div>
      )}
    </>
  )
}

// ---------------------------------------------------------------------------------------------------- screen

export type LinearView = 'projects' | 'mine' | 'loose'

/** The screen (cx-env `linearScreen`): one thin toolbar, then the projects grid, my tasks, the loose list or a search. */
export function V1Linear({
  view,
  openIssue,
  openProject,
}: {
  view: LinearView
  openIssue: string | null
  openProject: string | null
}) {
  const [query, setQuery] = useState('')
  const [term, setTerm] = useState('')
  const [layout, setLayout] = useState(layoutChoice)
  const [refreshing, setRefreshing] = useState(false)
  useDataGo()
  const pref = useMemberPref<Partial<Prefs>>('linear.projects', PREFS)
  const lp: Prefs = { ...PREFS, ...pref.value }
  const setPrefs = (patch: Partial<Prefs>) => pref.set({ ...lp, ...patch })
  const toast = useV1Toast()
  useEffect(() => {
    if (pref.error) toast(`Não consegui salvar o filtro: ${pref.error.message}`)
  }, [pref.error, toast])
  // Search: 400 ms after the last key, 2 to 80 characters in one line.
  useEffect(() => {
    const clean = query.trim()
    const timer = setTimeout(() => setTerm(clean), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])
  const searching = query.trim() !== ''
  const showProjects = !searching && view === 'projects'
  const showLoose = !searching && view === 'loose'
  const mine = useHubRead<Mine>('linear_my_open_issues', NO_ARGS)
  const overviewArgs = useMemo(() => (showProjects ? { scope: lp.scope } : null), [showProjects, lp.scope])
  const overview = useHubRead<Overview>('linear_projects_overview', overviewArgs)
  const loose = useHubRead<Mine>('linear_loose_issues', showLoose ? NO_ARGS : null)
  const searchArgs = useMemo(
    () => (term.length >= 2 && term.length <= 80 && !/[\r\n]/.test(term) ? { term } : null),
    [term],
  )
  const hits = useHubRead<Search>('linear_search', searching ? searchArgs : null)
  const mineAt = useRef<number | null>(null)
  if (mine.data && mineAt.current === null) mineAt.current = Date.now()
  if (overview.data)
    knownCounts[overview.data.scope] = { count: overview.data.projects.length, more: overview.data.hasMore }

  const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)
  const od = overview.data
  const ld = loose.data
  const md0 = mine.data
  const sub = showProjects
    ? od
      ? `${od.projects.length}${od.hasMore ? '+' : ''} ${od.scope === 'teams' ? plural(od.projects.length, 'projeto dos seus times', 'projetos dos seus times') : plural(od.projects.length, 'projeto relevante', 'projetos relevantes')}`
      : overview.error
        ? 'sem leitura agora'
        : 'lendo…'
    : showLoose
      ? ld
        ? `${ld.issues.length}${ld.hasMore ? '+' : ''} ${plural(ld.issues.length, 'task sem projeto', 'tasks sem projeto')}`
        : loose.error
          ? 'sem leitura agora'
          : 'lendo…'
      : md0
        ? `${md0.issues.length}${md0.hasMore ? '+' : ''} ${plural(md0.issues.length, 'aberta', 'abertas')}${mineAt.current ? ` · lido há ${ago(mineAt.current)}` : ''}`
        : mine.error
          ? 'sem leitura agora'
          : 'lendo…'
  const live = (showProjects ? od : showLoose ? ld : md0) ? 'live' : 'down'
  const taskView = !searching && !showProjects
  const refresh = async () => {
    setRefreshing(true)
    mineAt.current = null
    try {
      await refreshHubReads()
    } finally {
      setRefreshing(false)
    }
  }
  const pickLayout = (id: 'list' | 'board') => {
    layoutChoice = id
    setLayout(id)
    try {
      localStorage.setItem(LAYOUT_KEY, id)
    } catch {
      // Private mode: the choice lasts this page only.
    }
  }

  let content: ReactNode
  if (searching)
    content = <SearchResults term={query.trim()} hits={hits} openIssue={openIssue} openProject={openProject} />
  else if (showProjects)
    content = <Projects overview={overview} mine={md0} lp={lp} setPrefs={setPrefs} open={openProject} />
  else if (showLoose) {
    const fail = failOf(loose.error)
    content = fail ? (
      <FailBox fail={fail} retry={loose.refresh} />
    ) : !ld ? (
      <div className="empty">Lendo as tasks sem projeto…</div>
    ) : ld.issues.length === 0 ? (
      <div className="empty">Nenhuma task sua sem projeto.</div>
    ) : (
      <>
        <Issues issues={ld.issues} openId={openIssue} layout={layout} />
        {ld.hasMore ? (
          <Dim>
            Há mais tasks sem projeto no Linear além destas {ld.issues.length}.{' '}
            <a href={moreUrl(ld.issues)} target="_blank" rel="noreferrer">
              Abrir no Linear
            </a>
          </Dim>
        ) : null}
      </>
    )
  } else {
    const fail = failOf(mine.error)
    content =
      md0 === null || md0.issues.length === 0 ? (
        fail ? (
          <FailBox fail={fail} />
        ) : (
          <div className="empty">
            {md0 === null ? 'Lendo as suas tasks no Linear…' : 'Nenhuma task aberta atribuída a você.'}
          </div>
        )
      ) : (
        <>
          {fail ? <FailBox fail={fail} /> : null}
          <Issues issues={md0.issues} openId={openIssue} layout={layout} />
          {md0.hasMore ? (
            <Dim>
              Há mais tasks abertas no Linear além destas {md0.issues.length}.{' '}
              <a href={moreUrl(md0.issues)} target="_blank" rel="noreferrer">
                Abrir no Linear
              </a>
            </Dim>
          ) : null}
        </>
      )
  }

  return (
    <>
      <div className="lin-top">
        {showLoose ? (
          <div className="lin-tabs">
            <button type="button" onClick={() => go('#linear')}>
              ← Projetos
            </button>
            <button type="button" className="on">
              Sem projeto
            </button>
          </div>
        ) : (
          <div className="lin-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'projects'}
              className={view === 'projects' ? 'on' : ''}
              onClick={() => go('#linear')}
            >
              Projetos
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'mine'}
              className={view === 'mine' ? 'on' : ''}
              onClick={() => go('#linear/mine')}
            >
              Minhas tasks
            </button>
          </div>
        )}
        <span className="lin-count">
          <span className={`dot ${live}`} />
          {sub}
        </span>
        <span className="spacer" />
        <label className="lin-search">
          {SEARCH_GLYPH}
          <input
            type="search"
            placeholder="Buscar task ou projeto"
            aria-label="Buscar no Linear"
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {taskView ? (
          <div className="lin-seg" ref={asGroup}>
            {(
              [
                ['list', 'Lista', 'list'],
                ['board', 'Quadro', 'grid'],
              ] as const
            ).map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                className={layout === id ? 'on' : ''}
                aria-pressed={layout === id}
                title={label}
                aria-label={label}
                onClick={() => pickLayout(id)}
              >
                <V1Icon name={icon} />
              </button>
            ))}
          </div>
        ) : null}
        <button
          type="button"
          className={`iconbtn lrefresh${refreshing ? ' spin' : ''}`}
          aria-label="Atualizar"
          title="Atualizar"
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          <V1Icon name="refresh" />
        </button>
        <button type="button" className="lin-newbtn" title="Nova task" onClick={newTask}>
          <V1Icon name="plus" />
          Nova task
        </button>
      </div>
      {content}
    </>
  )
}

function SearchResults({
  term,
  hits,
  openIssue,
  openProject,
}: {
  term: string
  hits: ReturnType<typeof useHubRead<Search>>
  openIssue: string | null
  openProject: string | null
}) {
  if (term.length < 2) return <div className="empty">Digite pelo menos 2 caracteres.</div>
  const fail = failOf(hits.error)
  if (fail) return <FailBox fail={fail} />
  if (!hits.data || hits.loading) return <div className="empty">Buscando no Linear…</div>
  const { issues, projects } = hits.data
  if (issues.length === 0 && projects.length === 0) return <div className="empty">Nada encontrado para «{term}».</div>
  return (
    <>
      {issues.length ? (
        <>
          <div className="sect">
            <h2>Tasks</h2>
          </div>
          <div className="list">
            {issues.map((i) => (
              <Row key={i.tag} issue={i} sel={i.tag === openIssue} />
            ))}
          </div>
        </>
      ) : null}
      {projects.length ? (
        <>
          <div className="sect">
            <h2>Projetos</h2>
          </div>
          <div className="list">
            {projects.map((p) => (
              <ProjectRow key={p.id} p={p} sel={p.id === openProject} />
            ))}
          </div>
        </>
      ) : null}
    </>
  )
}

function ProjectRow({ p, sel }: { p: ProjectRef; sel: boolean }) {
  const pct = Math.round((p.progress ?? 0) * 100)
  return (
    <div className={`card click${sel ? ' sel' : ''}`} data-go={`#linear/project/${p.id}`}>
      <div className="ttl">
        <StateDot color={p.stateColor} />
        {p.name}
      </div>
      <LinearProjectSub>
        {p.state || 'Projeto'} · {pct}%
      </LinearProjectSub>
      <Bar pct={pct} />
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------- panel

/** Linear's markdown images become plain links: the panel never loads an image from Linear (they need its login). */
const noImages = (src: string) =>
  src.replace(
    /!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_, alt: string, url: string) => `[imagem${alt ? `: ${alt}` : ''}](${url})`,
  )

/** Linear text through md(); a long one shows its first paragraphs and folds the rest behind "Ver tudo". */
function LinearText({ src, empty }: { src: string; empty: string }) {
  const text = noImages(String(src ?? '').trim())
  if (text === '') return <div className="dim">{empty}</div>
  if (text.length <= CARD_CUT) return <div className="lmd">{htmlOf(md(text))}</div>
  let cut = text.lastIndexOf('\n\n', CARD_CUT)
  if (cut < CARD_CUT / 2) cut = text.lastIndexOf('\n', CARD_CUT)
  if (cut < CARD_CUT / 2) cut = CARD_CUT
  return (
    <>
      <div className="lmd">{htmlOf(md(text.slice(0, cut)))}</div>
      <details className="fold">
        <summary>
          Ver tudo · mais {text.length - cut} caracteres
          <span className="chev">
            <V1Icon name="chevron" />
          </span>
        </summary>
        <div className="lmd">{htmlOf(md(text.slice(cut)))}</div>
      </details>
    </>
  )
}

const OpenInLinear = ({ url }: { url: string }) =>
  safeUrl(url) ? (
    <a className="btn sm" href={safeUrl(url)} target="_blank" rel="noreferrer">
      <V1Icon name="ext" />
      <span className="lbl">Abrir no Linear</span>
    </a>
  ) : null

const when = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? '' : ` · há ${ago(t)}`
}

function IssueBody({ d }: { d: IssueDetail }) {
  return (
    <>
      <div className="ltitle">{d.title}</div>
      <div className="lmeta">
        <span className="chip">
          <StateDot color={d.stateColor} />
          {d.state}
        </span>
        {PRIORITY[d.priority] ? (
          <span className={`chip ${PRIORITY[d.priority][1]}`}>{PRIORITY[d.priority][0]}</span>
        ) : null}
        <span className={`chip${d.assignee ? '' : ' dim'}`}>{d.assignee ?? 'Sem responsável'}</span>
        {d.project ? (
          <span className="chip" data-go={`#linear/project/${d.project.id}`} title="Abrir o projeto">
            {d.project.name}
          </span>
        ) : null}
        {d.labels.map((l) => (
          <span key={l.name} className="chip">
            <ColorDot className="sdot" color={l.color} />
            {l.name}
          </span>
        ))}
      </div>
      <div className="lactions">
        <PlayTask issue={d} />
        <OpenInLinear url={d.url} />
      </div>
      <div className="groupname">Descrição</div>
      <LinearText src={d.description} empty="Sem descrição." />
      <div className="groupname">
        Comentários{d.comments.length ? ` · ${d.comments.length}${d.hasMoreComments ? '+' : ''}` : ''}
      </div>
      {d.comments.length ? (
        d.comments.map((c) => (
          <div key={`${c.createdAt}-${c.author}`} className="lcomment">
            <div className="who">
              {c.author || 'Alguém'}
              {when(c.createdAt)}
            </div>
            <div className="lmd">{htmlOf(md(noImages(c.body)))}</div>
          </div>
        ))
      ) : (
        <div className="dim">Nenhum comentário.</div>
      )}
      {d.hasMoreComments ? (
        <LinearSpaced className="dim" top={8}>
          Há mais comentários no Linear.
        </LinearSpaced>
      ) : null}
    </>
  )
}

function ProjectBody({ d }: { d: ProjectDetail }) {
  const toast = useV1Toast()
  const pct = Math.round((d.progress ?? 0) * 100)
  const target = longDate(d.targetDate)
  const open = d.issues.filter((i) => !closed(i)).length
  return (
    <>
      <div className="ltitle">{d.name}</div>
      <div className="lmeta">
        <span className="chip">
          <StateDot color={d.stateColor} />
          {d.state || 'Projeto'}
        </span>
        <span className={`chip${d.lead ? '' : ' dim'}`}>{d.lead ? `Líder: ${d.lead}` : 'Sem líder'}</span>
        {target ? <span className="chip">Alvo {target}</span> : null}
      </div>
      <div className="lprog">
        <Bar pct={pct} />
        <b>{pct}%</b>
      </div>
      <div className="lactions">
        {open > 0 ? (
          <button
            type="button"
            className="iconbtn small playbtn"
            title="Orquestrar o projeto: abre um Claude que decide como resolver as tasks abertas (só no PC)"
            aria-label={`Orquestrar ${d.name}`}
            onClick={() => toast(`Orquestrar ${d.name}: o ▶ do Linear chega na P5-T66.`)}
          >
            <V1Icon name="play" />
          </button>
        ) : null}
        <OpenInLinear url={d.url} />
      </div>
      <div className="groupname">Descrição</div>
      <LinearText src={d.description} empty="Sem descrição." />
      <div className="groupname">
        Tasks{d.issues.length ? ` · ${d.issues.length}${d.hasMoreIssues ? '+' : ''}` : ''}
      </div>
      {d.issues.length ? (
        <div className="list">
          {d.issues.map((i) => (
            <Row key={i.tag} issue={i} sel={false} />
          ))}
        </div>
      ) : (
        <div className="dim">Nenhuma task neste projeto.</div>
      )}
      {d.hasMoreIssues ? (
        <LinearSpaced className="dim" top={8}>
          Há mais tasks neste projeto no Linear.
        </LinearSpaced>
      ) : null}
    </>
  )
}

function useCard(kind: 'issue' | 'project', id: string) {
  const args = useMemo(() => ({ id }), [id])
  return useHubRead<IssueDetail | ProjectDetail | null>(
    kind === 'issue' ? 'linear_issue_detail' : 'linear_project_detail',
    args,
  )
}

function PanelHead({ kind, id, onClose }: { kind: 'issue' | 'project'; id: string; onClose: () => void }) {
  const card = useCard(kind, id)
  const d = card.data
  const label = kind === 'issue' ? 'Task' : 'Projeto'
  const [kicker, title] =
    d && !card.error
      ? kind === 'issue'
        ? [`Task · ${d.state}`, (d as IssueDetail).tag]
        : [`Projeto · ${d.state || 'Linear'}`, (d as ProjectDetail).name]
      : [label, kind === 'issue' ? id : 'Projeto do Linear']
  return (
    <>
      <V1PanelTitle kicker={kicker} title={title} />
      <button type="button" className="iconbtn" title="Fechar o painel" onClick={onClose}>
        <V1Icon name="close" />
      </button>
    </>
  )
}

function PanelBody({ kind, id }: { kind: 'issue' | 'project'; id: string }) {
  const card = useCard(kind, id)
  const fail = failOf(card.error)
  if (fail)
    return (
      <LinearSpaced top={10}>
        <FailBox fail={fail} retry={card.refresh} />
      </LinearSpaced>
    )
  if (card.data === null && card.loading)
    return (
      <LinearSpaced className="empty" top={10}>
        Lendo no Linear…
      </LinearSpaced>
    )
  if (card.data === null)
    return (
      <LinearSpaced className="empty" top={10}>
        O Linear não conhece {kind === 'issue' ? 'esta task' : 'este projeto'}.
      </LinearSpaced>
    )
  return kind === 'issue' ? <IssueBody d={card.data as IssueDetail} /> : <ProjectBody d={card.data as ProjectDetail} />
}

/** One card or project in the side panel (a sheet on a phone), as cx-env's `linearPanel`. */
export function linearPanel(kind: 'issue' | 'project', id: string, onClose: () => void): V1Panel {
  return {
    head: <PanelHead kind={kind} id={id} onClose={onClose} />,
    body: <PanelBody kind={kind} id={id} />,
  }
}
