import { type ReactNode, useEffect, useState } from 'react'
import type { ProjectSummaryJson, SystemMachineJson } from '../data/contract.ts'
import { useLiveConnected } from '../data/live.ts'
import { setDevicePref, setProject, useDevicePref } from '../data/prefs.ts'
import { useProjects, useSystem } from '../data/resources.ts'
import { CodeScreen } from '../features/code/CodeScreen.tsx'
import { ExecutionBadge, ExecutionScreen, ExecutionTitle } from '../features/execution/ExecutionScreen.tsx'
import { V2Google, V2GoogleTitle } from '../features/mail-calendar/V2Google.tsx'
import { V2Slack, V2SlackTitle } from '../features/messaging/V2Slack.tsx'
import { V2Metrics, V2MetricsTitle } from '../features/metrics/V2Metrics.tsx'
import { PlanScreen, PlanTitle } from '../features/planning/PlanScreen.tsx'
import { ProjectSwitcher, useDefaultProject } from '../features/projects/ProjectSwitcher.tsx'
import { TaskComposer, TaskTerminals, TaskThread } from '../features/sessions/TaskConversation.tsx'
import { V2Panel } from '../features/sessions/V2Panel.tsx'
import { V2Terminals } from '../features/sessions/V2Terminals.tsx'
import { type TaskSlots, V2Tarefas, V2TarefasTitle } from '../features/work/V2Tarefas.tsx'
import { formatBytes } from '../lib/format.ts'
import { useToast } from '../ui/index.ts'
import type { V2IconName } from '../ui/v2/icons.ts'
import { V2Defs, V2Icon } from '../ui/v2/svg.tsx'
import { useAsideResizer } from './asideResizer.ts'
import { ExpandedTable } from './ExpandedTable.tsx'
import { useEscapeLayer } from './layers.ts'
import {
  matchRoute,
  ROUTES,
  type Route,
  SCREEN_TABS,
  V2_DEVROUNDS,
  V2_MORE,
  V2_PHONE_MORE,
  V2_PINNED,
  V2_SCREENS,
  V2_TABS,
  type V2Screen,
  v2Redirect,
} from './routes.ts'
import { SettingsModal } from './SettingsModal.tsx'
import { useTheme } from './theme.ts'
import {
  V1ArchitectPage,
  V1FlowPage,
  V1LinearPage,
  V1PrsPage,
  V1SlotsPage,
  V1SystemPage,
  V1TracePage,
  V1TriggersPage,
} from './V1Page.tsx'
import { V2Inbox } from './V2Inbox.tsx'
import './legacy.css'

// The cx-env V2 shell (page-v2.html @7d69dd2: `.app`, `v2Header`, `v2Title`, `v2NavHtml`, `v2ProjectsHtml`), drawn as
// the same DOM and classes so ui/v2/v2.css styles it exactly as in the panel; only the data comes from DevRounds. A
// DevRounds-only page (routes.ts LINKED_FROM) draws alone in `#screen` (legacy.css). The menu and
// the Configurações modal follow the P5 IA spec (docs/superpowers/specs/2026-12-03-p5-ia-redesign.md).

const METRICS_TABS = ['fluxo', 'qualidade', 'volume', 'custo'] as const

const ICON_OF: Partial<Record<V2Screen, V2IconName>> = {
  metrics: 'metrics',
  settings: 'settings',
  integrations: 'integrations',
  slack: 'slack',
  google: 'google',
  prs: 'prs',
  flow: 'flow',
  triggers: 'triggers',
  slots: 'slots',
  system: 'system',
  architect: 'architect',
  trace: 'trace',
  plano: 'target',
  execucao: 'play',
  codigo: 'file',
}

// The hash under the Configurações modal: it draws that screen and closing goes back to it (P5 IA spec, decision 4).
// Per browser tab; a modal opened from a link with nothing under it sits over Terminais.
const UNDER_KEY = 'devrounds.under-settings'
let underHash = (() => {
  try {
    return sessionStorage.getItem(UNDER_KEY) ?? V2_SCREENS.terminals.hash
  } catch {
    return V2_SCREENS.terminals.hash
  }
})()
function rememberUnder(route: Route) {
  // An old hash that moves on (`#/queues` to `#configuracoes/filas`) draws nothing of its own to sit under the modal.
  if (route.settings || v2Redirect(route) !== null) return
  underHash = location.hash || V2_SCREENS.terminals.hash
  try {
    sessionStorage.setItem(UNDER_KEY, underHash)
  } catch {
    // Private mode: closing the modal lands on Terminais after a reload.
  }
}

// The last hash seen under each tab, so coming back through its pill reopens what was open (cx-env `tabMemory`). Per
// browser tab, like the panel.
const TAB_MEMORY_KEY = 'devrounds.tab-memory'
const tabMemory: Partial<Record<V2Screen, string>> = (() => {
  try {
    return JSON.parse(sessionStorage.getItem(TAB_MEMORY_KEY) ?? '{}') ?? {}
  } catch {
    return {}
  }
})()
function rememberTab(screen: V2Screen | undefined) {
  if (!screen) return
  if (!V2_TABS.some((t) => t.id === screen && !t.v1) && !V2_PINNED.includes(screen)) return
  tabMemory[screen] = location.hash || V2_SCREENS[screen].hash
  try {
    sessionStorage.setItem(TAB_MEMORY_KEY, JSON.stringify(tabMemory))
  } catch {
    // Private mode: the memory lasts this page only.
  }
}
// The screens V2Shell draws as a whole V1 page (the early returns below).
const V1_SCREENS: V2Screen[] = ['architect', 'linear', 'prs', 'triggers', 'flow', 'trace', 'slots', 'system']

const go = (hash: string) => {
  location.hash = hash
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

// A project's avatar look (cx-env AVATAR_LOOKS): the wallpaper gradient turned per position.
const AVATAR_LOOKS = [
  ['160deg', '78%', '58%'],
  ['205deg', '22%', '62%'],
  ['125deg', '70%', '20%'],
  ['245deg', '30%', '28%'],
  ['185deg', '50%', '78%'],
]

export type V2ShellProps = {
  route: Route
  render: (route: Route) => ReactNode
  project: string
  onSignOut: () => void
}

// The Tarefas modal's terminal pieces come from features/sessions; features/work may not import another feature.
const TASK_SLOTS: TaskSlots = { Terminals: TaskTerminals, Thread: TaskThread, Composer: TaskComposer }

function v1Page(shown: Route, project: string): ReactNode {
  if (shown.screen === 'architect') return <V1ArchitectPage project={project} composing={shown.params.new === '1'} />
  if (shown.screen === 'linear') return <V1LinearPage project={project} params={shown.params} />
  if (shown.screen === 'prs') return <V1PrsPage project={project} params={shown.params} />
  if (shown.screen === 'triggers') return <V1TriggersPage project={project} params={shown.params} />
  // The Fluxo screens are V1 (P5-T80, P5-T81, P5-T115 the Esteira); a flow by `?flow=` stays the editor until P5-T116.
  if (shown.screen === 'flow' && !shown.query.has('flow')) return <V1FlowPage project={project} params={shown.params} />
  if (shown.screen === 'trace') return <V1TracePage project={project} run={shown.params.trace || null} />
  if (shown.screen === 'slots') return <V1SlotsPage project={project} params={shown.params} />
  if (shown.screen === 'system') return <V1SystemPage project={project} params={shown.params} />
  return null
}

export function V2Shell({ route, render, project, onSignOut }: V2ShellProps) {
  const settings = route.settings
  // The Configurações modal sits over the screen it was opened from. A V1 screen swaps the whole stylesheet, so under
  // the modal Terminais stands in for it.
  const below = settings ? matchRoute(underHash) : route
  // Every screen drawn as a V1 page below returns before the modal renders, so each one must be listed here: a missing
  // one opens `#configuracoes/<section>` over that page with no modal (P5-T59: Computador › Worktrees).
  const v1Below =
    settings &&
    ((below.screen !== undefined && V1_SCREENS.includes(below.screen)) || below.settings || v2Redirect(below) !== null)
  // An unknown hash lands on Terminais, as in cx-env.
  const shown: Route =
    below.name === null || v1Below ? { name: 'sessions', params: {}, query: below.query, screen: 'terminals' } : below
  const tab = shown.params.tab ?? ''
  const toast = useToast()
  useDefaultProject()
  useAsideResizer()
  useEffect(() => rememberTab(shown.screen), [shown.screen])
  useEffect(() => rememberUnder(route), [route])
  // An old DevRounds list hash (a bookmark, a page's own link) moves to its V2 screen, without a history entry.
  const redirect = v2Redirect(route)
  useEffect(() => {
    if (redirect) location.replace(redirect)
  }, [redirect])
  useEffect(() => {
    // A V1 screen drawn first already set 'v1' (ui/v1/V1Page.tsx) and puts 'v2' back when it leaves.
    const root = document.documentElement
    if (!root.dataset.ui) root.dataset.ui = 'v2'
  }, [])

  // Agentes is still the panel's V1 screen in cx-env (V2 dock's `<a>`), so it draws the whole V1 page instead.
  const v1 = v1Page(shown, project)
  // The Arquiteto's pasted prints open in the shared viewer too (F-0111), so it rides along with every V1 page.
  if (v1)
    return (
      <>
        {v1}
        <ExpandedTable />
      </>
    )

  // A DevRounds-only page with no V2 screen (routes.ts LINKED_FROM: a run, a terminal, artifacts, the browser), the
  // flow editor and Execução › Indicadores fill the screen on their own: the lists they opened beside moved to V2
  // screens (P5-T59).
  const legacy = <div className="v2-legacy">{render(shown)}</div>
  const switchProject = (to: ProjectSummaryJson) => {
    setProject(to.key)
    if (Object.keys(shown.params).length > 0) go(V2_SCREENS.terminals.hash)
    toast({ text: `Projeto: ${to.name}.`, tone: 'ok' })
  }

  return (
    <>
      <V2Defs />
      <div className="app">
        <header className="v2-top" id="v2-top">
          <V2Header project={project} onSwitch={switchProject} />
        </header>
        <div className="v2-title" id="v2-title">
          <V2Title route={shown} />
        </div>
        <main id="main" className="scroll">
          <div id="banner" />
          <div id="screen">
            {shown.screen === 'terminals' ? (
              <V2Terminals panelId={shown.params.id ?? null} intent={shown.query.get('new') ?? undefined} />
            ) : shown.screen === 'slack' ? (
              <V2Slack channel={shown.params.channel || null} thread={shown.params.thread || null} />
            ) : shown.screen === 'google' ? (
              <V2Google
                tab={shown.params.tab === 'agenda' ? 'agenda' : 'mail'}
                box={shown.params.box ?? ''}
                thread={shown.params.thread ?? ''}
              />
            ) : shown.screen === 'metrics' ? (
              <V2Metrics tab={METRICS_TABS.find((t) => t === shown.params.tab) ?? 'geral'} />
            ) : shown.screen === 'tarefas' ? (
              <V2Tarefas panelId={shown.params.id ?? null} slots={TASK_SLOTS} />
            ) : shown.screen === 'plano' ? (
              <PlanScreen tab={tab} />
            ) : shown.screen === 'codigo' ? (
              <CodeScreen query={shown.query} />
            ) : shown.screen === 'execucao' ? (
              <ExecutionScreen tab={tab} item={shown.params.id || null} query={shown.query}>
                {legacy}
              </ExecutionScreen>
            ) : (
              legacy
            )}
          </div>
        </main>
        {/* cx-env's `aside.panel`: the session modal over the grid (body.v2-expanded), on a phone too. */}
        {shown.screen === 'terminals' && shown.params.id ? <V2Panel id={shown.params.id} /> : null}
      </div>
      <div className="tabfade" />
      <div className="v2scrim" aria-hidden="true" />
      <V2Nav route={shown} onSignOut={onSignOut} />
      <V2Projects onSwitch={switchProject} />
      <V2Inbox />
      <ExpandedTable />
      {settings ? (
        <SettingsModal
          section={settings.section}
          item={settings.item}
          query={route.query}
          project={project}
          onClose={() => go(underHash)}
        />
      ) : null}
    </>
  )
}

/** CPU and RAM of the first connected machine, as cx-env's two rings (`meterRing`). */
function Meters() {
  const system = useSystem()
  const machine: SystemMachineJson | undefined = (system.data?.machines ?? []).find((m) => m.connected && m.figures)
  const f = machine?.figures
  if (!machine || !f || f.totalBytes <= 0) return null
  const used = f.totalBytes - f.availableBytes
  const mem = (used / f.totalBytes) * 100
  return (
    <a className="meters" href={V2_SCREENS.system.hash} title="Recursos da máquina (abre a tela Computador)">
      <MeterRing pct={f.cpuPercent} label="CPU" tip={`CPU ${Math.round(f.cpuPercent)}% · ${machine.name}`} />
      <MeterRing
        pct={mem}
        label="RAM"
        tip={`Memória ${Math.round(mem)}% · ${formatBytes(used)} de ${formatBytes(f.totalBytes)}`}
      />
    </a>
  )
}

function MeterRing({ pct, label, tip }: { pct: number; label: string; tip: string }) {
  const p = Math.max(0, Math.min(100, pct))
  const c = 2 * Math.PI * 16
  const tone = p >= 90 ? 'bad' : p >= 75 ? 'warn' : 'ok'
  return (
    <span className={`meter ${tone}`} title={tip} role="img" aria-label={tip}>
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <circle className="trk" cx="20" cy="20" r="16" />
        <circle
          className="arc"
          cx="20"
          cy="20"
          r="16"
          style={{ strokeDasharray: c.toFixed(2), strokeDashoffset: (c * (1 - p / 100)).toFixed(2) }}
        />
      </svg>
      <span className="mv">
        <b>{Math.round(p)}%</b>
        <i>{label}</i>
      </span>
    </span>
  )
}

function useActiveProject(): ProjectSummaryJson | undefined {
  const current = useDevicePref('project')
  return useProjects().data?.projects.find((p) => p.key === current)
}

function V2Header({ project, onSwitch }: { project: string; onSwitch: (to: ProjectSummaryJson) => void }) {
  const connected = useLiveConnected()
  const active = useActiveProject()
  const theme = useTheme()
  const dark = theme === 'dark'
  // Sessions whose agent is working (online and not waiting for a person); runs with no session count apart.
  const running = Math.max(0, (active?.online ?? 0) - (active?.waiting ?? 0))
  const headless = active?.running ?? 0
  const runTip = `${plural(running, 'terminal trabalhando', 'terminais trabalhando')}${headless ? ` · ${plural(headless, 'execução', 'execuções')} sem aba` : ''}`
  const themeLabel = dark ? 'Usar tema claro' : 'Usar tema escuro'
  return (
    <>
      <span className="ws">workspace</span>
      <span className="sep">/</span>
      <ProjectSwitcher
        name={project}
        onSwitch={onSwitch}
        trigger={(open, toggle) => (
          <button type="button" className="proj" title="Trocar de projeto" aria-expanded={open} onClick={toggle}>
            {project}
            <V2Icon name="chevronDown" />
          </button>
        )}
      />
      <span className="spacer" />
      <span className="run" title={connected ? `Painel ao vivo · ${runTip}` : 'Reconectando…'}>
        <span className={`dot ${connected ? 'live' : 'down'}`} />
        <span className="lbl">
          {running} trabalhando
          {headless ? <span className="dim"> + {headless} em segundo plano</span> : null}
        </span>
      </span>
      <Meters />
      <span className="vsep" />
      <button
        type="button"
        className="tbtn"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={() => setDevicePref('theme', dark ? 'light' : 'dark')}
      >
        <V2Icon name={dark ? 'sun' : 'moon'} />
      </button>
    </>
  )
}

/** The title row: cx-env's for Terminais and Tarefas; the page's name over a screen not ported yet. */
function V2Title({ route }: { route: Route }) {
  const active = useActiveProject()
  if (route.screen === 'terminals') {
    const online = active?.online ?? 0
    return (
      <>
        <h1>Terminais</h1>
        <span className="count">{plural(online, 'sessão conectada', 'sessões conectadas')}</span>
        <button
          type="button"
          className="act"
          aria-label="Nova seção"
          title="Nova seção: um título para agrupar terminais (e salvar uma rotina)"
          onClick={() => go('#terminals?new=section')}
        >
          <V2Icon name="grid" />
          <span className="lbl">Nova seção</span>
        </button>
        <button
          type="button"
          className="act launch-btn"
          aria-label="Novo terminal"
          title="Novo terminal: abre uma sessão com o agente"
          onClick={() => go('#terminals?new=terminal')}
        >
          <V2Icon name="plus" />
          <span className="lbl">Novo terminal</span>
        </button>
      </>
    )
  }
  if (route.screen === 'tarefas') return <V2TarefasTitle />
  if (route.screen === 'slack') return <V2SlackTitle />
  if (route.screen === 'metrics') return <V2MetricsTitle />
  const tabs = route.screen ? SCREEN_TABS[route.screen] : undefined
  if (tabs) {
    const list = Object.entries(tabs).map(([id, t]): [string, string] => [id, t.label])
    const tab = route.params.tab ?? list[0][0]
    if (route.screen === 'plano') return <PlanTitle tab={tab} tabs={list} />
    return <ExecutionTitle tab={tab} tabs={list} />
  }
  if (route.screen === 'google') return <V2GoogleTitle tab={route.params.tab === 'agenda' ? 'agenda' : 'mail'} />
  if (route.screen) return <h1>{V2_SCREENS[route.screen].label}</h1>
  return <h1>{ROUTES[route.name ?? 'sessions'].title}</h1>
}

/** The floating pill bar and its "…" menu (cx-env `v2NavHtml`). */
function V2Nav({ route, onSignOut }: { route: Route; onSignOut: () => void }) {
  // The menu is open at the hash it was opened on: any route change closes it, as cx-env's hashchange does.
  const [openAt, setOpenAt] = useState<string | null>(null)
  const open = openAt === location.hash
  const setOpen = (next: boolean) => setOpenAt(next ? location.hash : null)
  const current = route.screen ?? null
  const legacy = current === null
  useEffect(() => {
    if (!open) return
    const close = (e: PointerEvent) => {
      if (!(e.target as Element).closest('.tabs')) setOpenAt(null)
    }
    addEventListener('pointerdown', close)
    return () => removeEventListener('pointerdown', close)
  }, [open])

  const target = (id: V2Screen) => (current === id ? V2_SCREENS[id].hash : (tabMemory[id] ?? V2_SCREENS[id].hash))
  const own = V2_DEVROUNDS.map((id) => ({ id, v1: false }))
  // A ⋯ screen drawn in V2 gets a pill of its own beside ⋯ while it is open (cx-env `xtra`).
  const extra = [...V2_MORE, ...own].find((t) => t.id === current && !t.v1)
  // On a phone the tabs and apps that left the bar come first (P5 IA spec §3).
  const phoneItems = [
    ...V2_TABS.filter((t) => V2_PHONE_MORE.includes(t.id)),
    ...V2_PINNED.map((id) => ({ id, v1: false })),
  ].map((t) => ({ ...t, cls: 'phone-only' }))
  const moreItems = V2_MORE.map((t) => ({ ...t, cls: '' }))
  const ownItems = own.map((t) => ({ ...t, cls: '' }))
  const row = (t: { id: V2Screen; v1: boolean; cls: string }) => {
    const icon = ICON_OF[t.id]
    const body = (
      <>
        {icon ? <V2Icon name={icon} /> : null}
        {V2_SCREENS[t.id].label}
        {t.id === 'execucao' ? <ExecutionBadge /> : null}
      </>
    )
    return t.v1 ? (
      <a key={t.id} role="menuitem" href={V2_SCREENS[t.id].hash} className={`${current === t.id ? 'on ' : ''}${t.cls}`}>
        {body}
      </a>
    ) : (
      <button
        key={t.id}
        type="button"
        role="menuitem"
        className={`${current === t.id ? 'on' : ''} ${t.cls}`}
        onClick={() => go(V2_SCREENS[t.id].hash)}
      >
        {body}
      </button>
    )
  }
  return (
    <nav className="tabs" id="tabs">
      {V2_TABS.map((t) => {
        const cls = `${current === t.id ? 'on' : ''}${V2_PHONE_MORE.includes(t.id) ? ' wide-only' : ''}`
        return t.v1 ? (
          <a key={t.id} href={V2_SCREENS[t.id].hash} className={cls}>
            {V2_SCREENS[t.id].label}
          </a>
        ) : (
          <button key={t.id} type="button" className={cls} onClick={() => go(target(t.id))}>
            {V2_SCREENS[t.id].label}
          </button>
        )
      })}
      <span className="tsep wide-only" aria-hidden="true" />
      {V2_PINNED.map((id) => (
        <button
          key={id}
          type="button"
          className={`${current === id ? 'on ' : ''}wide-only pin-app`}
          onClick={() => go(target(id))}
        >
          <span className="tico" aria-hidden="true">
            <V2Icon name={ICON_OF[id] ?? 'dots'} />
          </span>
          {V2_SCREENS[id].label}
        </button>
      ))}
      {extra ? (
        <button type="button" className="xtra on" onClick={() => go(V2_SCREENS[extra.id].hash)}>
          {V2_SCREENS[extra.id].label}
        </button>
      ) : null}
      <button
        type="button"
        className={`more${extra || (current && V2_PINNED.includes(current)) || legacy ? ' lit' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Mais telas"
        title="Mais telas"
        onClick={() => setOpen(!open)}
      >
        <V2Icon name="dots" />
      </button>
      {open ? (
        <NavMenu
          phoneItems={phoneItems.map(row)}
          moreItems={moreItems.map(row)}
          ownItems={ownItems.map(row)}
          settingsOpen={route.settings !== undefined}
          onSignOut={onSignOut}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </nav>
  )
}

/** The ⋯ menu (P5 IA spec §3): the V2's screens, the DevRounds block, then Configurações and Sair. */
function NavMenu(props: {
  phoneItems: ReactNode[]
  moreItems: ReactNode[]
  ownItems: ReactNode[]
  settingsOpen: boolean
  onSignOut: () => void
  onClose: () => void
}) {
  useEscapeLayer(props.onClose)
  return (
    <div className="v2menu glass navmore" role="menu">
      {props.phoneItems}
      {props.moreItems}
      <hr />
      <div className="nm-k">DevRounds</div>
      {props.ownItems}
      <hr />
      <button
        type="button"
        role="menuitem"
        className={props.settingsOpen ? 'on' : ''}
        onClick={() => go(V2_SCREENS.settings.hash)}
      >
        <V2Icon name="gear" />
        Configurações
      </button>
      <button type="button" role="menuitem" onClick={props.onSignOut}>
        <V2Icon name="forward" />
        Sair
      </button>
    </div>
  )
}

/** The bottom-left avatar group, one per project, the selected one ringed; nothing with a single project. */
function V2Projects({ onSwitch }: { onSwitch: (to: ProjectSummaryJson) => void }) {
  const current = useDevicePref('project')
  const projects = useProjects().data?.projects ?? []
  if (projects.length < 2) return <nav className="v2-projects" aria-label="Projetos" />
  const first = (name: string) => name.trim().charAt(0).toUpperCase()
  return (
    <nav className="v2-projects" aria-label="Projetos">
      {projects.map((p, i) => {
        const on = p.key === current
        const [a, gx, gy] = AVATAR_LOOKS[i % AVATAR_LOOKS.length]
        const clash = projects.some((o) => o.key !== p.key && first(o.name) === first(p.name))
        const initial =
          (clash
            ? p.name
                .trim()
                .slice(0, 2)
                .replace(/^./, (c) => c.toUpperCase())
            : first(p.name)) || '?'
        const tip = `${p.name}${p.online ? ` · ${plural(p.online, 'terminal online', 'terminais online')}` : ''}${p.waiting ? ` · ${plural(p.waiting, 'esperando você', 'esperando você')}` : ''}${on ? ' · selecionado' : ''}`
        return (
          <button
            key={p.key}
            type="button"
            className={`pav${on ? ' on' : ''}`}
            style={{
              ['--a' as string]: a,
              ['--gx' as string]: gx,
              ['--gy' as string]: gy,
              zIndex: on ? projects.length + 1 : projects.length - i,
            }}
            aria-current={on ? 'true' : undefined}
            title={tip}
            aria-label={tip}
            onClick={() => {
              if (!on) onSwitch(p)
            }}
          >
            {initial}
            {p.online ? <span className={`cnt${p.waiting ? ' wait' : ''}`}>{p.online}</span> : null}
          </button>
        )
      })}
    </nav>
  )
}
