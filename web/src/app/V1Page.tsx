import {
  Fragment,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useLiveConnected } from '../data/live.ts'
import { useArchitectBoard } from '../data/resources.ts'
import { Esteira } from '../features/flows/esteira/Esteira.tsx'
import { FLOW_VIEWS, type FlowView, useFlowDefPanel, useFlowRunPanel, V1Flow } from '../features/flows/V1Flow.tsx'
import { type LinearView, linearPanel, V1Linear } from '../features/integrations/V1Linear.tsx'
import { usePrsPanel, V1Prs } from '../features/pulls/V1Prs.tsx'
import { useTraceRunPage, V1TraceList } from '../features/runs/V1Trace.tsx'
import { V1BoardComposer } from '../features/sessions/V1BoardComposer.tsx'
import {
  useQueueLoad,
  useSlotPanel,
  V1CleanupBar,
  V1QueueScreen,
  V1SlotsScreen,
  V1SystemScreen,
  V1WorktreesScreen,
} from '../features/system/V1Machine.tsx'
import { useTriggerPanel, V1Triggers } from '../features/triggers/V1Triggers.tsx'
import { architectPanel, V1Architect } from '../features/work/V1Architect.tsx'
import type { V1IconName } from '../ui/v1/icons.ts'
import { useWide, V1Icon, type V1Panel, V1PanelTitle, type V1Toast, V1ToastContext } from '../ui/v1/kit.tsx'
import { V2Defs } from '../ui/v2/svg.tsx'
import { V2_SCREENS, type V2Screen } from './routes.ts'

// The V1 kit (P5-T53; P5 V2 shell spec, wave 5): cx-env's V2 still opens Agentes, Projetos, Atividade, PRs, Fluxo,
// Gatilhos, Slots and Computador in its old panel (`/v1/#…`, page.html @7d69dd2). This is that page's frame as the same
// DOM and classes (`.app` > `nav.rail` + `main#main` + `aside.panel`, the phone's `nav.tabs`, `.sheet`, `#toast`), so
// ui/v1/v1.css draws it as cx-env does; a screen fills `#screen` and hands its side panel up. The V1 has one theme,
// dark, whatever the V2 is set to.

/** The rail's tabs in cx-env order (page.html `NAV`); each lands on the DevRounds screen of the same hash. */
const NAV: [V2Screen, string][] = [
  ['terminals', 'Terminais'],
  ['slots', 'Slots'],
  ['system', 'Computador'],
  ['integrations', 'Integrações'],
  ['linear', 'Linear'],
  ['architect', 'Architect'],
  ['trace', 'Rastro'],
  ['prs', 'PRs'],
  ['triggers', 'Gatilhos'],
  ['flow', 'Fluxo'],
]
/** Tabs from this one on sit after a divider (cx-env `NAV_DIVIDED_BEFORE`). */
const NAV_DIVIDED_BEFORE: V2Screen = 'linear'
/** On a phone these fold into the one "Tools" tab (cx-env `TOOL_SCREENS`). */
const TOOL_SCREENS: V2Screen[] = ['linear', 'architect', 'trace', 'prs', 'triggers', 'flow']
/** What the "Tools" sheet lists (cx-env `toolList`, Linear shown while its state is unknown). */
const TOOL_LIST: [V2Screen, string][] = [
  ['flow', 'Fluxo'],
  ['architect', 'Architect'],
  ['trace', 'Rastro'],
  ['prs', 'PRs'],
  ['triggers', 'Gatilhos'],
  ['linear', 'Linear'],
]

/**
 * Swaps the V2 sheet for the V1's while a V1 screen is shown (web/build.ts links both): the two share class names and
 * tokens, and cx-env never loads them together. Before paint, so no frame mixes them.
 */
function useV1Sheet() {
  useLayoutEffect(() => {
    const v1 = document.getElementById('css-v1') as HTMLLinkElement | null
    const v2 = document.getElementById('css-v2') as HTMLLinkElement | null
    const root = document.documentElement
    const ui = root.dataset.ui
    if (v1) v1.media = 'all'
    if (v2) v2.media = 'not all'
    root.dataset.ui = 'v1'
    return () => {
      if (v1) v1.media = 'not all'
      if (v2) v2.media = 'all'
      root.dataset.ui = ui ?? 'v2'
    }
  }, [])
}

function useToastBox(): [V1Toast, ReactElement] {
  const [shown, setShown] = useState<{ message: string; cls: string; at: number } | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const toast = useCallback<V1Toast>((message, cls = '') => setShown({ message, cls, at: Date.now() }), [])
  useEffect(() => {
    const el = box.current
    if (!el || !shown) return
    try {
      if (!el.matches(':popover-open')) el.showPopover()
    } catch {
      // No popover support: the fixed box still shows.
    }
    const timer = setTimeout(() => {
      setShown(null)
      try {
        el.hidePopover()
      } catch {
        // Not open.
      }
    }, 8_000)
    return () => clearTimeout(timer)
  }, [shown])
  const element = (
    <div className="toast" id="toast" popover="manual" ref={box}>
      {shown ? (
        <div key={shown.at} className={`banner ${shown.cls}`}>
          {shown.message}
        </div>
      ) : null}
    </div>
  )
  return [toast, element]
}

const go = (screen: V2Screen) => {
  location.hash = V2_SCREENS[screen].hash
}

function NavButtons({
  screen,
  phone,
  load,
  onTools,
}: {
  screen: V2Screen
  phone: boolean
  load: number
  onTools: () => void
}) {
  return (
    <>
      {NAV.filter(([id]) => !phone || !TOOL_SCREENS.includes(id)).map(([id, label]) => (
        <Fragment key={id}>
          {id === NAV_DIVIDED_BEFORE ? <hr className="navsep" /> : null}
          <button type="button" className={screen === id ? 'on' : ''} onClick={() => go(id)}>
            <span className="ico">
              <V1Icon name={id as V1IconName} />
              {id === 'slots' && load > 0 ? (
                <span className="nbadge" title="Jobs ativos e na fila">
                  {load}
                </span>
              ) : null}
            </span>
            {label}
          </button>
        </Fragment>
      ))}
      {phone ? (
        <>
          <hr className="navsep" />
          <button
            type="button"
            className={TOOL_SCREENS.includes(screen) ? 'on' : ''}
            aria-haspopup="dialog"
            onClick={onTools}
          >
            <span className="ico">
              <V1Icon name="tools" />
            </span>
            Tools
          </button>
        </>
      ) : null}
    </>
  )
}

/** The phone's "Tools" sheet (cx-env `openToolsDialog`): the folded screens as a list. */
function ToolsDialog({ screen, open, onClose }: { screen: V2Screen; open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (open && !dlg.open) dlg.showModal()
    if (!open && dlg.open) dlg.close()
  }, [open])
  return (
    <dialog className="dlg" id="dlg" ref={ref} onClose={onClose}>
      {open ? (
        <form method="dialog" className="dlg-form">
          <div className="dlg-head">
            <div style={{ flex: 1, minWidth: 0 }}>
              <h3>Tools</h3>
              <div className="sub2">Escolha a ferramenta</div>
            </div>
            <button type="submit" className="iconbtn" value="cancel" formNoValidate title="Fechar">
              <V1Icon name="close" />
            </button>
          </div>
          <div className="dlg-list scroll">
            {TOOL_LIST.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`opt${screen === id ? ' on' : ''}`}
                onClick={() => {
                  onClose()
                  go(id)
                }}
              >
                <span className="ico-sm">
                  <V1Icon name={id as V1IconName} />
                </span>
                <span>{label}</span>
              </button>
            ))}
          </div>
        </form>
      ) : null}
    </dialog>
  )
}

export type V1PageProps = {
  screen: V2Screen
  project: string
  /** The side panel; null = cx-env's "Nada selecionado" (on a phone, no sheet). */
  panel: V1Panel | null
  /** What the empty side panel says (cx-env's default line, per screen). */
  emptyPanel?: string
  /** Closes the phone's sheet (its backdrop). */
  onClosePanel?: () => void
  children: ReactNode
}

export function V1Page({ screen, project, panel, emptyPanel, onClosePanel, children }: V1PageProps) {
  useV1Sheet()
  const wide = useWide()
  const connected = useLiveConnected()
  // cx-env's rail badge on Slots (`queueLoad`): the project's runs in flight and queued.
  const load = useQueueLoad()
  const [toast, toastBox] = useToastBox()
  const [tools, setTools] = useState(false)
  // cx-env's backdrop is a bare div that closes the sheet on a tap; the sheet's close button is the keyboard way out.
  const backdrop = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = backdrop.current
    if (!el || !onClosePanel) return
    el.addEventListener('click', onClosePanel)
    return () => el.removeEventListener('click', onClosePanel)
  }, [onClosePanel])
  const initial = project.trim().charAt(0).toUpperCase() || 'C'
  const sheet = !wide && panel !== null
  const foot = panel?.foot ?? null
  return (
    <V1ToastContext.Provider value={toast}>
      {/* The same gradient defs as the V2 page (page.html and page-v2.html share them). */}
      <V2Defs />
      <div className="app">
        <nav className="rail" id="rail">
          <div className="logo" title={`Trocar de projeto (agora: ${project})`}>
            {initial}
            <span className={`dot ${connected ? 'live' : 'down'}`} />
          </div>
          <hr />
          <NavButtons screen={screen} phone={false} load={load} onTools={() => setTools(true)} />
        </nav>
        <main id="main" className="scroll">
          <div id="banner">
            <V1CleanupBar />
          </div>
          <div id="screen">{children}</div>
        </main>
        <aside className="panel" id="aside">
          <div className="resizer" id="resizer" title="Arraste para ajustar a largura · duplo clique restaura" />
          <div className="panel-head" id="aside-head">
            {wide && panel ? (
              panel.head
            ) : (
              <div style={{ flex: 1 }}>
                <div className="k">Painel</div>
                <h2>Nada selecionado</h2>
              </div>
            )}
          </div>
          <div id="aside-strip" />
          <div className="panel-body scroll" id="aside-body">
            {wide && panel ? (
              panel.body
            ) : (
              <div className="empty" style={{ marginTop: 10 }}>
                {emptyPanel ??
                  'Toque em um terminal para continuar a conversa, ou em um slot para ligar e desligar serviços.'}
              </div>
            )}
          </div>
          <div className="panel-foot" id="aside-foot" hidden={!(wide && foot)}>
            {wide && foot ? (
              <>
                <div className="compose-bar" id="compose-bar" hidden />
                {foot}
              </>
            ) : null}
          </div>
        </aside>
      </div>
      <div className="tabfade" />
      <nav className="tabs" id="tabs">
        <NavButtons screen={screen} phone load={load} onTools={() => setTools(true)} />
      </nav>
      <div className="sheet-back" id="sheet-back" hidden={!sheet} ref={backdrop} />
      <div className="sheet" id="sheet" hidden={!sheet}>
        <div className="handle" />
        <div className="panel-head" id="sheet-head">
          {sheet ? panel.head : null}
        </div>
        <div id="sheet-strip" />
        <div className="panel-body scroll" id="sheet-body">
          {sheet ? panel.body : null}
        </div>
        <div className="panel-foot" id="sheet-foot" hidden={!(sheet && foot)}>
          {sheet && foot ? (
            <>
              <div className="compose-bar" id="compose-bar" hidden />
              {foot}
            </>
          ) : null}
        </div>
      </div>
      <ToolsDialog screen={screen} open={tools} onClose={() => setTools(false)} />
      {toastBox}
    </V1ToastContext.Provider>
  )
}

/**
 * The whole V1 page for `#architect` (cx-env `draw()`): on a wide screen the side panel is always the composer; on a
 * phone it opens as the sheet on `#architect/new` only.
 */
export function V1ArchitectPage({ project, composing }: { project: string; composing: boolean }) {
  const alive = useArchitectBoard().data?.summary.triager != null
  const wide = useWide()
  const close = () => {
    location.hash = '#architect'
  }
  return (
    <V1Page
      screen="architect"
      project={project}
      panel={wide || composing ? architectPanel(alive, close, <V1BoardComposer />) : null}
      onClosePanel={close}
    >
      <V1Architect />
    </V1Page>
  )
}

/** The whole V1 page for `#prs[/<n>]` (cx-env `prsScreen`): the list, or one PR with its side cards in the panel. */
export function V1PrsPage({ project, params }: { project: string; params: Record<string, string> }) {
  const wide = useWide()
  const n = params.number ? Number(params.number) : null
  const panel = usePrsPanel(wide ? n : null)
  return (
    <V1Page screen="prs" project={project} panel={panel}>
      <V1Prs prNumber={n} settingsOpen={params.settings === '1'} wide={wide} />
    </V1Page>
  )
}

/** `#trace/<id>`: one run, its context column in the side panel when wide (cx-env `dkPage`). */
function V1TraceRunPage({ project, id }: { project: string; id: string }) {
  const wide = useWide()
  const { body, side, title } = useTraceRunPage(id, wide)
  const panel: V1Panel | null = side
    ? {
        head: (
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="k">Detalhes</div>
            <h2>{title}</h2>
          </div>
        ),
        body: side,
      }
    : null
  return (
    <V1Page screen="trace" project={project} panel={panel}>
      {body}
    </V1Page>
  )
}

function TriggerPage({ project, name, wide }: { project: string; name: string; wide: boolean }) {
  const panel = useTriggerPanel(name)
  return (
    <V1Page screen="triggers" project={project} panel={wide ? panel : null}>
      <V1Triggers name={name} wide={wide} />
    </V1Page>
  )
}

/** The whole V1 page for `#gatilhos[/<name>]` (cx-env `triggersScreen`). */
export function V1TriggersPage({ project, params }: { project: string; params: Record<string, string> }) {
  const wide = useWide()
  const name = params.trigger || null
  if (name) return <TriggerPage project={project} name={name} wide={wide} />
  return (
    <V1Page screen="triggers" project={project} panel={null}>
      <V1Triggers name={null} wide={wide} />
    </V1Page>
  )
}

/** The whole V1 page for `#fluxo` and `#fluxo/execucoes[/<id>]` (cx-env `flowScreen`): the home, the runs or one run. */
export function V1FlowPage({ project, params }: { project: string; params: Record<string, string> }) {
  const wide = useWide()
  const run = params.run || null
  const runPanel = useFlowRunPanel(wide ? run : null)
  const defName = wide && !run && params.view === 'definition' ? params.item || null : null
  const defPanel = useFlowDefPanel(defName)
  const panel = runPanel ?? defPanel
  if (params.view === 'esteira')
    return (
      <V1Page screen="flow" project={project} panel={null}>
        <Esteira flow={params.item || null} run={params.esteiraRun || null} />
      </V1Page>
    )
  return (
    <V1Page screen="flow" project={project} panel={panel}>
      <V1Flow
        key={`${run ?? params.view}/${params.item ?? ''}`}
        view={FLOW_VIEWS.includes(params.view as FlowView) ? (params.view as FlowView) : 'home'}
        run={run}
        item={params.item || null}
        wide={wide}
      />
    </V1Page>
  )
}

/** The whole V1 page for `#trace…` (cx-env `traceScreen`): the list, or one run. */
export function V1TracePage({ project, run }: { project: string; run: string | null }) {
  if (run) return <V1TraceRunPage key={run} project={project} id={run} />
  return (
    <V1Page screen="trace" project={project} panel={null}>
      <V1TraceList />
    </V1Page>
  )
}

/** The view the Projetos screen keeps while a card or a project is open beside it (cx-env's module `linearView`). */
let linearView: LinearView = 'projects'

/** The whole V1 page for `#linear…` (cx-env `linearScreen` + `linearPanel`): the list on the left, the card or project beside it. */
export function V1LinearPage({ project, params }: { project: string; params: Record<string, string> }) {
  const issue = params.issue || null
  const card = params.project || null
  if (params.view === 'mine' || params.view === 'loose') linearView = params.view
  else if (!issue && !card) linearView = 'projects'
  const close = () => {
    location.hash = linearView === 'projects' ? '#linear' : `#linear/${linearView}`
  }
  const panel = issue ? linearPanel('issue', issue, close) : card ? linearPanel('project', card, close) : null
  return (
    <V1Page
      screen="linear"
      project={project}
      panel={panel}
      emptyPanel="Escolha uma task ou um projeto na lista para ler a descrição e os comentários."
      onClosePanel={close}
    >
      <V1Linear view={linearView} openIssue={issue} openProject={card} />
    </V1Page>
  )
}

/** `#slots`, `#slot/<n>` and `#queue` (cx-env `slotsScreen` + `slotPanel`, `queueScreen`). */
export function V1SlotsPage({ project, params }: { project: string; params: Record<string, string> }) {
  if (params.sub === 'queue')
    return (
      <V1Page screen="slots" project={project} panel={null}>
        <V1QueueScreen />
      </V1Page>
    )
  return <V1SlotsWithPanel key={params.slot ?? ''} project={project} slot={params.slot ? Number(params.slot) : null} />
}

function V1SlotsWithPanel({ project, slot }: { project: string; slot: number | null }) {
  const page = useSlotPanel(slot)
  const close = () => {
    location.hash = '#slots'
  }
  const panel: V1Panel | null = page
    ? {
        head: (
          <>
            <V1PanelTitle kicker={page.kicker} title={page.title} />
            <button type="button" className="iconbtn" title="Fechar" onClick={close}>
              <V1Icon name="close" />
            </button>
          </>
        ),
        body: page.body,
      }
    : null
  return (
    <V1Page screen="slots" project={project} panel={panel} onClosePanel={close}>
      <V1SlotsScreen selected={slot} />
    </V1Page>
  )
}

/** `#system[/<machine>]` and `#worktrees[/<machine>]` (cx-env `systemScreen`, `worktreesScreen`). */
export function V1SystemPage({ project, params }: { project: string; params: Record<string, string> }) {
  return (
    <V1Page screen="system" project={project} panel={null}>
      {params.sub === 'worktrees' ? (
        <V1WorktreesScreen machine={params.machine ?? ''} />
      ) : (
        <V1SystemScreen machine={params.machine ?? ''} />
      )}
    </V1Page>
  )
}
