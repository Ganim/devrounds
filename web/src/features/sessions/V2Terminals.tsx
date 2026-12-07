import { type ReactNode, type PointerEvent as ReactPointerEvent, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useDevicePref } from '../../data/prefs.ts'
import {
  type SessionVerb,
  useLaunchSession,
  useMemberPref,
  useProjects,
  useSessionAction,
  useSessions,
} from '../../data/resources.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { V2Dialog } from '../../ui/v2/Dialog.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { md } from '../../ui/v2/md.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import {
  EMPTY_LAYOUT,
  moveToSection,
  renamed,
  replaceSessions,
  type SessionLayout,
  type SessionNames,
  type SessionSection,
} from './sessions.ts'
import {
  type SeenAnswers,
  unseenAnswer,
  v2Agents,
  v2Answer,
  v2Asked,
  v2Footer,
  v2Ordered,
  v2Progress,
  v2State,
  v2Title,
} from './v2.ts'

// cx-env V2's Terminais screen (page-v2.html @7d69dd2 `terminalsScreen`, `sectionBlock`, `renderClosedTabs`, the
// grid branch of `cardOf`) over DevRounds sessions: the same markup and classes, so v2.css draws it as the panel does.
// The arrangement (names, order, sections, routines, dismissed) is the member's prefs from P5-T30; a card opens the
// session's modal at `#terminal/<id>` (V2Panel). "Novo terminal" and a section's "+ Terminal" open one in a click with
// the project's defaults (sessions/defaults.ts, cx-env `launchTerminal`), never a form.

const CLOSED_OPEN_KEY = 'devrounds.terminals-closed-open'
const MAX_SECTIONS = 20
// cx-env LAUNCH_PENDING_MS: an optimistic card no hook answered by then reads "Sem sinal" (a late report still
// replaces it); after PENDING_DROP_MS it is forgotten.
const LAUNCH_PENDING_MS = 60_000
const PENDING_DROP_MS = 5 * 60_000

/** A launch on its way (cx-env `pendingLaunches`): shown until its session's agent runs its first hook. */
type PendingLaunch = { key: string; name: string; at: number; section: string | null; session: string | null }

/** The agent of a just-opened session has reported: its real card takes the optimistic one's place. */
const reported = (s: SessionJson) => s.lastReport !== null || s.state !== 'working'

const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}

const go = (hash: string) => {
  location.hash = hash
}

type Naming = { kind: 'session'; id: string; fallback: string } | { kind: 'section'; section: SessionSection | null }

/** The Terminais grid; `panelId` is the session whose modal is open (its card stays laid out behind the scrim). */
export function V2Terminals({ panelId, intent }: { panelId: string | null; intent?: string }) {
  const sessions = useSessions()
  const names = useMemberPref<SessionNames>('sessions.names', {})
  const layoutPref = useMemberPref<SessionLayout>('sessions.layout', EMPTY_LAYOUT)
  const seen = useMemberPref<SeenAnswers>('sessions.seen', {})
  const routineDay = useMemberPref<string>('sessions.routine-day', '')
  const action = useSessionAction()
  const launcher = useLaunchSession()
  const projectKey = useDevicePref('project')
  const projectName = useProjects().data?.projects.find((p) => p.key === projectKey)?.name
  const toast = useToast()
  const [menu, setMenu] = useState<string | null>(null)
  const [naming, setNaming] = useState<Naming | null>(null)
  const [ending, setEnding] = useState<SessionJson | null>(null)
  const [pending, setPending] = useState<PendingLaunch[]>([])
  const [, redraw] = useState(0)
  const [dragging, setDragging] = useState<string | null>(null)
  const [sectionDragging, setSectionDragging] = useState<string | null>(null)
  const [closedOpen, setClosedOpen] = useState(() => {
    try {
      return localStorage.getItem(CLOSED_OPEN_KEY) !== '0'
    } catch {
      return true
    }
  })
  const layout = layoutPref.value
  const all = sessions.data?.sessions ?? []

  // One click, cx-env `launchProject`: the optimistic card shows at once in the section it was opened from, the
  // session lands there too, and no success toast follows (the card already says it is opening).
  const launch = async (section: string | null) => {
    const entry: PendingLaunch = {
      key: crypto.randomUUID().slice(0, 8),
      name: projectName ?? 'Novo terminal',
      at: Date.now(),
      section,
      session: null,
    }
    setPending((list) => [...list.filter((p) => Date.now() - p.at < PENDING_DROP_MS), entry])
    setTimeout(() => redraw((n) => n + 1), LAUNCH_PENDING_MS + 500)
    try {
      const opened = await launcher.launch(undefined)
      setPending((list) => list.map((p) => (p.key === entry.key ? { ...p, session: opened.id } : p)))
      if (section !== null) await saveLayout(moveToSection(layout, opened.id, section))
    } catch (err) {
      setPending((list) => list.filter((p) => p.key !== entry.key))
      toast({ text: `Novo terminal: ${errorText(err)}`, tone: 'danger' })
    }
  }

  // The title row's "Nova seção" / "Novo terminal" land here as `?new=`; the query goes so the button works again.
  const takeIntent = (wanted: 'section' | 'terminal') => {
    if (wanted === 'terminal') void launch(null)
    else setNaming({ kind: 'section', section: null })
    location.replace('#terminals')
  }
  useEffect(() => {
    if (intent === 'section' || intent === 'terminal') handlers.current.takeIntent(intent)
  }, [intent])
  // A card opens its session's modal (cx-env's delegated `[data-go]` click): the card is the panel's div, not a button,
  // because it holds buttons of its own.
  useEffect(() => {
    const open = (e: MouseEvent) => {
      const target = e.target as Element
      const el = target.closest<HTMLElement>('.v2card[data-task]')
      if (!el || target.closest('button, a, [data-grip]')) return
      const s = all.find((x) => x.id === el.dataset.task)
      if (s) openCard(s)
    }
    addEventListener('click', open)
    return () => removeEventListener('click', open)
  })
  // A menu belongs to the grid as it was when opened: a click elsewhere, Esc or a route change closes it.
  useEffect(() => {
    if (menu === null) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element).closest('.v2menu, [data-v2-menu]'))
        setMenu(null)
    }
    addEventListener('pointerdown', close)
    addEventListener('keydown', close)
    addEventListener('hashchange', close)
    return () => {
      removeEventListener('pointerdown', close)
      removeEventListener('keydown', close)
      removeEventListener('hashchange', close)
    }
  }, [menu])

  const saveLayout = async (next: SessionLayout) => {
    try {
      await layoutPref.set(next)
    } catch (err) {
      toast({ text: `Não salvou: ${errorText(err)}`, tone: 'danger' })
    }
  }
  const run = async (verb: SessionVerb, ids: string[]) => {
    let done = 0
    for (const id of ids) {
      try {
        await action.run({ id, verb })
        done++
      } catch (err) {
        toast({ text: errorText(err), tone: 'danger' })
      }
    }
    return done
  }

  // Opens each session of `due` again (a fresh session with the same inputs). Like a launch, each shows as an optimistic
  // card in its section and takes the old session's place there, so the routine keeps its size instead of doubling.
  // The layout is read after the awaits: the member may have rearranged it while the sessions opened.
  const latestLayout = useRef(layout)
  latestLayout.current = layout
  const openRoutines = async (due: SessionSection[]): Promise<number> => {
    const replaced = new Map<string, string>()
    for (const section of due) {
      for (const id of section.sessions) {
        const entry: PendingLaunch = {
          key: crypto.randomUUID().slice(0, 8),
          name: projectName ?? 'Novo terminal',
          at: Date.now(),
          section: section.id,
          session: null,
        }
        setPending((list) => [...list.filter((p) => Date.now() - p.at < PENDING_DROP_MS), entry])
        try {
          const opened = await action.run({ id, verb: 'again' })
          replaced.set(id, opened.id)
          setPending((list) => list.map((p) => (p.key === entry.key ? { ...p, session: opened.id } : p)))
        } catch (err) {
          setPending((list) => list.filter((p) => p.key !== entry.key))
          toast({ text: errorText(err), tone: 'danger' })
        }
      }
    }
    setTimeout(() => redraw((n) => n + 1), LAUNCH_PENDING_MS + 500)
    if (replaced.size > 0) await saveLayout(replaceSessions(latestLayout.current, replaced))
    return replaced.size
  }

  // A routine set to open each day opens again on the member's first visit of the day (cx-env autoOpen).
  // The local day (sv-SE writes YYYY-MM-DD): the UTC day turned over at 21h in BRT and reopened the routine at night.
  const today = new Date().toLocaleDateString('sv-SE')
  // Once per page load and day: the effect below can run again while the day is being saved.
  const autoOpened = useRef<string | null>(null)
  const autoOpen = () => {
    if (autoOpened.current === today) return
    autoOpened.current = today
    const due = latestLayout.current.sections.filter((s) => s.routine && s.autoOpen && s.sessions.length > 0)
    if (due.length === 0) return
    // The day is stamped first: a routine that fails halfway is not opened a second time by a reload.
    routineDay.set(today).then(
      async () => {
        const opened = await openRoutines(due)
        if (opened > 0)
          toast({ text: `Rotina do dia: ${plural(opened, 'terminal aberto', 'terminais abertos')}.`, tone: 'ok' })
      },
      (err) => toast({ text: `Rotina do dia: ${errorText(err)}`, tone: 'danger' }),
    )
  }
  // Decided only once the sessions and both prefs were read: before that the day reads as '' (opening again a routine
  // already opened today) and the layout as empty (finding no routine, and nothing re-running when it arrives).
  const ready = sessions.data !== null && layoutPref.ready && routineDay.ready
  useEffect(() => {
    if (ready && routineDay.value !== today) handlers.current.autoOpen()
  }, [ready, routineDay.value, today])
  // The effects above run when what they watch changes, with this render's handlers.
  const handlers = useRef({ takeIntent, autoOpen })
  handlers.current = { takeIntent, autoOpen }

  const top = all.filter((s) => s.parent === null || !all.some((p) => p.id === s.parent))
  const childrenOf = (id: string) => all.filter((c) => c.parent === id)
  const dismissed = new Set(layout.dismissed)
  const ordered = v2Ordered(
    top.filter((s) => !dismissed.has(s.id)),
    layout.order,
  )
  const visiblePending = pending.filter((p) => {
    const s = p.session === null ? undefined : all.find((x) => x.id === p.session)
    return !(s && reported(s))
  })
  // The session of a launch still waiting on its first hook shows as the optimistic card only.
  const waitingOn = new Set(visiblePending.map((p) => p.session))
  const online = ordered.filter((s) => s.state !== 'ended' && !waitingOn.has(s.id))
  const multiFolder = new Set(online.map((s) => s.cwd)).size > 1
  const pendingIn = (section: string | null) =>
    visiblePending
      .filter(
        (p) => (p.section !== null && layout.sections.some((s) => s.id === p.section) ? p.section : null) === section,
      )
      .map((p) => (
        <PendingCard
          key={`pending-${p.key}`}
          launch={p}
          onDismiss={() => setPending((list) => list.filter((x) => x.key !== p.key))}
        />
      ))
  const closed = ordered.filter((s) => s.state === 'ended')
  const sectionOf = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of layout.sections) for (const id of s.sessions) map.set(id, s.id)
    return map
  }, [layout.sections])

  const openCard = (s: SessionJson) => {
    if (unseenAnswer(s, seen.value)) void seen.set({ ...seen.value, [s.id]: s.stateAt })
    go(`#terminal/${s.id}`)
  }

  const card = (s: SessionJson) => (
    <Card
      key={s.id}
      session={s}
      title={v2Title(s, names.value)}
      state={v2State(s, childrenOf(s.id), seen.value)}
      footer={v2Footer(s, multiFolder)}
      agents={v2Agents(s, childrenOf(s.id))}
      selected={panelId === s.id}
      dragging={dragging === s.id}
      menuOpen={menu === s.id}
      onMenu={() => setMenu(menu === s.id ? null : s.id)}
      onRename={() => {
        setMenu(null)
        setNaming({ kind: 'session', id: s.id, fallback: s.task ?? v2Title(s, {}) })
      }}
      onEnd={() => {
        setMenu(null)
        setEnding(s)
      }}
      onGrip={(e) => startCardDrag(e, s.id)}
    />
  )

  // Reorder by the grip (cx-env's pointer flow, mouse and touch alike): the drop sets the neighbour in the one order
  // and, over a section, moves the card into it.
  const startCardDrag = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const listEl = (e.target as Element).closest('.list')
    setDragging(id)
    document.body.classList.add('dragging-task')
    let target: { id: string | null; before: boolean; section: string | undefined } | null = null
    const clear = () => {
      for (const el of document.querySelectorAll('.drop-before, .drop-after, .drop-into'))
        el.classList.remove('drop-before', 'drop-after', 'drop-into')
    }
    const move = (ev: PointerEvent) => {
      const at = document.elementFromPoint(ev.clientX, ev.clientY)
      const over = at?.closest<HTMLElement>('[data-task]')
      clear()
      if (over && over.dataset.task !== id) {
        const box = over.getBoundingClientRect()
        target = {
          id: over.dataset.task ?? null,
          before: listEl?.classList.contains('grid')
            ? ev.clientX < box.left + box.width / 2
            : ev.clientY < box.top + box.height / 2,
          section: over.closest<HTMLElement>('[data-section]')?.dataset.section,
        }
        over.classList.add(target.before ? 'drop-before' : 'drop-after')
        return
      }
      const sect = over ? null : at?.closest<HTMLElement>('[data-section]')
      if (!sect) {
        target = null
        return
      }
      target = { id: null, before: false, section: sect.dataset.section }
      sect.classList.add('drop-into')
    }
    const stop = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', stop)
      removeEventListener('pointercancel', stop)
      document.body.classList.remove('dragging-task')
      clear()
      setDragging(null)
      const t = target as { id: string | null; before: boolean; section: string | undefined } | null
      if (t === null) return
      const ids = ordered.map((s) => s.id)
      if (t.id !== null) {
        ids.splice(ids.indexOf(id), 1)
        const at = ids.indexOf(t.id)
        ids.splice(t.before ? at : at + 1, 0, id)
      }
      let next: SessionLayout = { ...layout, order: ids }
      if (t.section !== undefined && layout.sections.length > 0) next = moveToSection(next, id, t.section || null)
      void saveLayout(next)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', stop)
    addEventListener('pointercancel', stop)
  }

  const startSectionDrag = (e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return
    e.preventDefault()
    setSectionDragging(id)
    document.body.classList.add('dragging-task')
    let target: { id: string; before: boolean } | null = null
    const clear = () => {
      for (const el of document.querySelectorAll('.tsect.drop-before, .tsect.drop-after'))
        el.classList.remove('drop-before', 'drop-after')
    }
    const move = (ev: PointerEvent) => {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-section]')
      clear()
      if (!over?.dataset.section || over.dataset.section === id) {
        target = null
        return
      }
      const box = over.getBoundingClientRect()
      target = { id: over.dataset.section, before: ev.clientY < box.top + box.height / 2 }
      over.classList.add(target.before ? 'drop-before' : 'drop-after')
    }
    const stop = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', stop)
      removeEventListener('pointercancel', stop)
      document.body.classList.remove('dragging-task')
      clear()
      setSectionDragging(null)
      const t = target as { id: string; before: boolean } | null
      if (t === null) return
      const list = layout.sections.filter((s) => s.id !== id)
      const moved = layout.sections.find((s) => s.id === id)
      const at = list.findIndex((s) => s.id === t.id)
      if (!moved || at < 0) return
      list.splice(t.before ? at : at + 1, 0, moved)
      void saveLayout({ ...layout, sections: list })
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', stop)
    addEventListener('pointercancel', stop)
  }

  const sectionMenu = (s: SessionSection, members: SessionJson[]) => {
    const routine = s.routine === true
    const set = (patch: Partial<SessionSection>) =>
      saveLayout({ ...layout, sections: layout.sections.map((x) => (x.id === s.id ? { ...x, ...patch } : x)) })
    const pick = (fn: () => unknown) => () => {
      setMenu(null)
      void fn()
    }
    return (
      <div className="v2menu glass" role="menu">
        <button type="button" role="menuitem" onClick={pick(() => setNaming({ kind: 'section', section: s }))}>
          <V2Icon name="pencil" />
          Renomear
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={members.length === 0}
          onClick={pick(() => set({ routine: true, sessions: members.map((m) => m.id) }))}
        >
          <V2Icon name="star" />
          {`${routine ? 'Atualizar a rotina' : 'Salvar como rotina'} (${members.length} ${members.length === 1 ? 'terminal' : 'terminais'})`}
        </button>
        {routine ? (
          <>
            <button
              type="button"
              role="menuitem"
              onClick={pick(async () => {
                const opened = await openRoutines([s])
                if (opened > 0)
                  toast({ text: `Rotina: ${plural(opened, 'terminal aberto', 'terminais abertos')}.`, tone: 'ok' })
              })}
            >
              <V2Icon name="play" />
              Abrir a rotina agora
            </button>
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={s.autoOpen === true}
              onClick={pick(() => set({ autoOpen: !s.autoOpen }))}
            >
              {s.autoOpen ? <V2Icon name="tick" /> : <svg viewBox="0 0 24 24" />}
              Abrir ao iniciar o dia
            </button>
            <button type="button" role="menuitem" onClick={pick(() => set({ routine: false, autoOpen: false }))}>
              <V2Icon name="close" />
              Esquecer a rotina
            </button>
          </>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="bad"
          onClick={pick(() => saveLayout({ ...layout, sections: layout.sections.filter((x) => x.id !== s.id) }))}
        >
          <V2Icon name="trash" />
          Excluir a seção
        </button>
      </div>
    )
  }

  const sectionBlock = (s: SessionSection | null, members: SessionJson[]) => {
    const id = s?.id ?? ''
    const waiting = pendingIn(s?.id ?? null)
    const menuKey = `sect:${id}`
    const menuOpen = s !== null && menu === menuKey
    const routine = s !== null && s.routine === true
    return (
      <section
        key={s ? `sect-${id}` : 'sect-loose'}
        className={`tsect${s && sectionDragging === id ? ' dragging' : ''}${menuOpen ? ' menu-open' : ''}`}
        data-section={id}
      >
        <div className="tsect-head">
          {s ? (
            <span
              className="grip"
              title="Arrastar para reordenar a seção"
              onPointerDown={(e) => startSectionDrag(e, id)}
            >
              <V2Icon name="grip" />
            </span>
          ) : null}
          <h2>{s?.name ?? 'Avulsos'}</h2>
          <span className="dim">{members.length}</span>
          {routine ? (
            <span
              className={`chip${s.autoOpen ? ' info' : ''}`}
              title={
                s.autoOpen
                  ? 'Abre sozinha no primeiro acesso ao painel de cada dia'
                  : 'Rotina salva; abre pelo menu da seção'
              }
            >
              <V2Icon name="play" />
              {`Rotina · ${s.sessions.length}${s.autoOpen ? ' · todo dia' : ''}`}
            </span>
          ) : null}
          <span className="spacer" />
          <button
            type="button"
            className="tsect-add"
            title={`Abrir um terminal ${s ? 'nesta seção' : 'fora das seções'}`}
            onClick={() => void launch(s ? id : null)}
          >
            <V2Icon name="plus" />
            <span className="lbl">Terminal</span>
          </button>
          {s ? (
            <>
              <button
                type="button"
                className="tc-more"
                data-v2-menu={menuKey}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="Ações da seção"
                onClick={() => setMenu(menuOpen ? null : menuKey)}
              >
                <V2Icon name="dots" />
              </button>
              {menuOpen ? sectionMenu(s, members) : null}
            </>
          ) : null}
        </div>
        <div className="list grid">
          {members.length > 0 || waiting.length > 0 ? (
            [...waiting, ...members.map(card)]
          ) : s ? (
            // The P5-T60 catalog's drop zone (docs/superpowers/specs/2026-12-03-p5-empty-states.md).
            <EmptyState
              size="section"
              art="terminal"
              title="Arraste terminais para cá ou abra um novo."
              action={{ label: 'Novo terminal', icon: 'plus', onClick: () => void launch(s.id) }}
            />
          ) : (
            <div className="tsect-empty">Solte aqui para tirar o terminal da seção.</div>
          )}
        </div>
      </section>
    )
  }

  const closedFold =
    closed.length === 0 ? null : (
      <div className="off-sect">
        <button
          type="button"
          className="off-toggle"
          aria-expanded={closedOpen}
          title="Sessões encerradas: reabrem na mesma conversa, com o nome e a seção"
          onClick={() => {
            setClosedOpen(!closedOpen)
            try {
              localStorage.setItem(CLOSED_OPEN_KEY, closedOpen ? '0' : '1')
            } catch {
              // Private mode: the choice just is not remembered.
            }
          }}
        >
          <V2Icon name="chevron" />
          <span>{`Fechados (${closed.length})`}</span>
        </button>
        {closedOpen ? (
          <>
            {closed.length >= 2 ? (
              <div className="closed-actions">
                <button
                  type="button"
                  className="btn sm cta"
                  disabled={action.pending}
                  onClick={async () => {
                    const done = await run(
                      'reopen',
                      closed.map((s) => s.id),
                    )
                    if (done > 0)
                      toast({ text: `${plural(done, 'sessão reaberta', 'sessões reabertas')}.`, tone: 'ok' })
                  }}
                >
                  {`Reabrir todos (${closed.length})`}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={action.pending}
                  onClick={() =>
                    saveLayout({
                      ...layout,
                      dismissed: [...new Set([...layout.dismissed, ...closed.map((s) => s.id)])],
                    })
                  }
                >
                  Descartar todos
                </button>
              </div>
            ) : null}
            <div className="list grid">
              {closed.map((s) => {
                const where = layout.sections.find((x) => x.id === sectionOf.get(s.id))?.name
                return (
                  <div key={s.id} className="card task nogrip">
                    <div className="ico">
                      <span className="dot" />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div className="ttl">{v2Title(s, names.value)}</div>
                      <div className="sub">
                        {where ? `${where} · ` : ''}
                        {`fechado há ${ago(s.endedAt ?? s.stateAt)} · `}
                        <span className="mono">{s.id.slice(0, 8)}</span>
                      </div>
                    </div>
                    <div className="pct">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={action.pending}
                        onClick={async () => {
                          if ((await run('reopen', [s.id])) > 0) toast({ text: 'Sessão reaberta.', tone: 'ok' })
                        }}
                      >
                        Reabrir
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={action.pending}
                        title="Tirar da lista; a conversa continua salva na máquina"
                        onClick={() => saveLayout({ ...layout, dismissed: [...layout.dismissed, s.id] })}
                      >
                        Descartar
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        ) : null}
      </div>
    )

  let grid: ReactNode
  if (layout.sections.length === 0) {
    grid = (
      <div className="list grid" data-section="">
        {pendingIn(null)}
        {online.length > 0 ? (
          online.map(card)
        ) : visiblePending.length > 0 ? null : (
          // The P5-T60 catalog's Terminais rows: none ever opened, or only ended ones left.
          <EmptyState
            kind={all.length === 0 ? 'first' : 'offline'}
            art={all.length === 0 ? 'terminal' : 'offline'}
            title={all.length === 0 ? 'Nenhum terminal aberto' : 'Nenhum terminal online agora'}
            text={
              all.length === 0
                ? 'Um terminal é um agente do Claude Code trabalhando numa máquina sua. Abra um e acompanhe tudo daqui.'
                : 'Os terminais aparecem aqui assim que a máquina volta a responder.'
            }
            action={{ label: 'Novo terminal', icon: 'plus', onClick: () => void launch(null) }}
          />
        )}
      </div>
    )
  } else {
    const loose = online.filter((s) => !sectionOf.has(s.id))
    grid = (
      <>
        {layout.sections.map((s) =>
          sectionBlock(
            s,
            online.filter((x) => sectionOf.get(x.id) === s.id),
          ),
        )}
        {loose.length > 0 || dragging !== null || pendingIn(null).length > 0 ? sectionBlock(null, loose) : null}
      </>
    )
  }

  return (
    <>
      {grid}
      {closedFold}
      <V2Dialog
        open={naming !== null}
        onClose={() => setNaming(null)}
        title={naming?.kind === 'session' ? 'Renomear terminal' : naming?.section ? 'Renomear seção' : 'Nova seção'}
        sub={
          naming?.kind === 'session'
            ? `Só no painel; vazio volta para ${naming.fallback}`
            : naming?.section
              ? 'Só muda o título; os terminais e a rotina ficam.'
              : 'Um título para agrupar terminais. Arraste cards para dentro dela ou abra um terminal pelo «+».'
        }
        action={naming?.kind === 'section' && !naming.section ? 'Criar seção' : 'Salvar'}
        onSubmit={(form) => {
          const name = (form.elements.namedItem('name') as HTMLInputElement).value.trim()
          if (naming?.kind === 'session') {
            void names.set(renamed(names.value, naming.id, name)).catch((err: unknown) => {
              toast({ text: `Não salvou: ${errorText(err)}`, tone: 'danger' })
            })
            return
          }
          if (name === '') return
          const section = naming?.section
          if (section) {
            void saveLayout({
              ...layout,
              sections: layout.sections.map((x) => (x.id === section.id ? { ...x, name: name.slice(0, 40) } : x)),
            })
          } else if (layout.sections.length >= MAX_SECTIONS) {
            toast({ text: 'Seções: o limite é 20.', tone: 'warn' })
          } else {
            const created = { id: crypto.randomUUID(), name: name.slice(0, 40), sessions: [] }
            void saveLayout({ ...layout, sections: [...layout.sections, created] })
          }
        }}
      >
        <input
          className="dlg-input"
          name="name"
          defaultValue={
            naming?.kind === 'session'
              ? (names.value[naming.id] ?? '')
              : naming?.kind === 'section'
                ? (naming.section?.name ?? '')
                : ''
          }
          placeholder={naming?.kind === 'session' ? naming.fallback : 'Ex.: Rotina da manhã'}
          maxLength={naming?.kind === 'session' ? 60 : 40}
          autoComplete="off"
          required={naming?.kind === 'section'}
        />
      </V2Dialog>
      <V2Dialog
        open={ending !== null}
        onClose={() => setEnding(null)}
        title={ending?.state === 'ended' ? 'Remover do painel?' : 'Fechar a sessão?'}
        sub={ending ? v2Title(ending, names.value) : ''}
        action={ending?.state === 'ended' ? 'Remover' : 'Fechar sessão'}
        danger
        note={
          ending?.state === 'ended'
            ? 'O cartão some do painel; a sessão continua no histórico do projeto.'
            : 'Para o run da sessão na máquina. Dá para reabrir depois em «Fechados».'
        }
        onSubmit={() => {
          const s = ending
          if (!s) return
          if (s.state === 'ended') {
            void saveLayout({ ...layout, dismissed: [...layout.dismissed, s.id] })
            return
          }
          void run('close', [s.id]).then((done) => {
            if (done > 0) toast({ text: 'Sessão encerrada.', tone: 'ok' })
          })
        }}
      />
    </>
  )
}

/** cx-env's optimistic launch card (grid view): "Abrindo terminal…", then "Sem sinal" with Descartar after 60 s. */
function PendingCard({ launch: p, onDismiss }: { launch: PendingLaunch; onDismiss: () => void }) {
  const failed = Date.now() - p.at > LAUNCH_PENDING_MS
  return (
    <div className={`card tcard v2card glass pending${failed ? ' failed' : ''}`} aria-busy={!failed}>
      <div className="tc-head">
        <div className="ttl">{p.name}</div>
        <span className="spacer" />
        <span className={`dot ${failed ? 'down' : 'info'}`} />
      </div>
      <div className="tc-wait">
        {failed ? (
          <>
            <span className="icon">!</span>
            <strong>Sem sinal</strong>
            <span>
              O agente não reportou em 60 s. Se o terminal pede para confiar na pasta, aceite lá: o card volta sozinho.
            </span>
            <button type="button" className="btn sm" onClick={onDismiss}>
              Descartar
            </button>
          </>
        ) : (
          <>
            <span className="spinner" aria-hidden="true" />
            <strong>Abrindo terminal…</strong>
            <span>Preparando a sessão. Ela aparece aqui assim que conectar.</span>
          </>
        )}
      </div>
      <div className="tc-foot">
        <b className={`c-${failed ? 'bad' : 'info'}`}>{failed ? 'Sem sinal' : 'Iniciando'}</b>
        <span className="mono">novo terminal</span>
      </div>
    </div>
  )
}

type CardProps = {
  session: SessionJson
  title: string
  state: [string, string]
  footer: string
  agents: number
  selected: boolean
  dragging: boolean
  menuOpen: boolean
  onMenu: () => void
  onRename: () => void
  onEnd: () => void
  onGrip: (e: ReactPointerEvent) => void
}

/** One terminal card (cx-env `cardOf`, grid view): name, state dot and "…", the conversation preview, the footer. */
function Card({ session: s, title, state, footer, agents, selected, dragging, menuOpen, ...on }: CardProps) {
  const [label, cls] = state
  const waiting = label === 'Aguardando'
  const live = s.state !== 'ended' && s.state !== 'parked' && s.run.state === 'running'
  const progress = v2Progress(s)
  const asked = v2Asked(s)
  const answer = v2Answer(s)
  const preview = useMemo(() => (answer ? htmlOf(md(answer)) : null), [answer])
  const working = s.state === 'working' || s.state === 'stalled'
  const busy = !working && agents > 0
  return (
    <div
      className={`card click tcard v2card glass${waiting ? ' waiting' : ''}${selected ? ' sel' : ''}${dragging ? ' dragging' : ''}${menuOpen ? ' menu-open' : ''}`}
      data-task={s.id}
      data-go={`#terminal/${s.id}`}
      title={waiting ? 'Respondeu e espera você' : undefined}
    >
      <div className="tc-head">
        <div className="grip" data-grip={s.id} title="Arrastar para reordenar" onPointerDown={on.onGrip}>
          <V2Icon name="grip" />
        </div>
        <div className="ttl">{title}</div>
        <span className="spacer" />
        <span
          className={`dot ${cls === 'ok' ? 'live' : waiting ? 'v2wait' : cls === 'info' ? 'info' : ''}`}
          title={label}
        />
        <button
          type="button"
          className="tc-more"
          data-v2-menu={s.id}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Ações do terminal"
          onClick={on.onMenu}
        >
          <V2Icon name="dots" />
        </button>
        {menuOpen ? (
          <div className="v2menu glass" role="menu">
            <button type="button" role="menuitem" onClick={on.onRename}>
              <V2Icon name="pencil" />
              Renomear
            </button>
            <button type="button" role="menuitem" disabled={!live} onClick={() => go(`#/terminal/${s.id}`)}>
              <V2Icon name="target" />
              Trazer para frente
            </button>
            <button type="button" role="menuitem" className="bad" onClick={on.onEnd}>
              <V2Icon name="trash" />
              {s.state === 'ended' ? 'Remover do painel' : 'Fechar a sessão'}
            </button>
          </div>
        ) : null}
      </div>
      <div className="tc-prev scroll">
        {/* cx-env terminalPreview: the prompt line, the run line, the answer (stored turns only hold ended turns). */}
        <div>
          {asked ? (
            <div className="tc-you" title={asked.slice(asked.indexOf(': ') + 2)}>
              {asked}
            </div>
          ) : null}
          {working ? <div className="tc-run">Rodando…</div> : null}
          {busy ? (
            <div className="tc-run">{`${plural(agents, 'subagente trabalhando', 'subagentes trabalhando')} em segundo plano…`}</div>
          ) : null}
          {preview}
          {!asked && !working && !busy && !preview ? <div className="tc-none">Sem conversa ainda.</div> : null}
        </div>
      </div>
      <div className="tc-foot">
        <b className={`c-${cls || 'idle'}`}>{label}</b>
        <span className="mono">{footer}</span>
      </div>
      {s.task ? (
        <div className="v2chips">
          <div className="tchips">
            <button
              type="button"
              className="tchip cur"
              title={s.taskTitle ?? 'Em andamento'}
              onClick={() => go(`#/board/${encodeURIComponent(s.task ?? '')}`)}
            >
              {s.task}
            </button>
          </div>
        </div>
      ) : null}
      {progress !== null ? (
        <div className="edge" title={`${Math.round(progress)}%`}>
          <b style={{ width: `${progress}%` }} />
        </div>
      ) : null}
    </div>
  )
}
