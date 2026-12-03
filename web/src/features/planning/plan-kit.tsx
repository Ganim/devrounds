import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { type Progress, segments } from '../../lib/segments.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'

// Shared pieces of the Plano screen (P5-T73, P5 IA spec §5): state words and colors, the hash of the open item, the
// one-line inline adder, the stacked progress bar and the V2 detail modal. Plano's tabs import them; no other feature.

export type TaskState = TaskView['state']

export const TASK_STATE: Record<TaskState, string> = {
  todo: 'A fazer',
  in_progress: 'Em andamento',
  blocked: 'Bloqueada',
  done: 'Feita',
  cancelled: 'Cancelada',
}

/** A state's color as a V2 token, for a column's `--kc` or a dot. */
export const STATE_COLOR: Record<TaskState, string> = {
  todo: 'var(--v2-dim)',
  in_progress: 'var(--info)',
  blocked: 'var(--bad)',
  done: 'var(--ok)',
  cancelled: 'var(--v2-hair)',
}

// In the bar, what is still to do is the track itself and cancelled is a faint grey, so neither reads as progress.
const BAR_COLOR: Record<TaskState, string> = {
  ...STATE_COLOR,
  todo: 'var(--v2-hair)',
  cancelled: 'transparent',
}

export const OPEN_STATES: TaskState[] = ['todo', 'in_progress', 'blocked']

/** Every task of the plan with the phase it sits in (`null`: unphased). */
export function allTasks(plan: PlanView): { task: TaskView; phase: string | null }[] {
  return [
    ...plan.phases.flatMap((p) => p.tasks.map((task) => ({ task, phase: p.key }))),
    ...plan.unphased.map((task) => ({ task, phase: null })),
  ]
}

export const findTask = (plan: PlanView, key: string) => allTasks(plan).find((t) => t.task.key === key) ?? null

export const isFinding = (t: TaskView) => t.sourceKey !== null && t.key.startsWith('F-')

// ISO timestamps, so the last one in sort order is the newest.
const lastTouch = (p: PlanView['phases'][number]) =>
  p.tasks
    .map((t) => t.finishedAt ?? t.startedAt ?? '')
    .sort()
    .at(-1) ?? ''

/**
 * The phase being worked on: the open one whose tasks moved last. The first open one is not it, since a phase can stay
 * open for weeks waiting on one review while the work moved on (P2 open, P5 in progress).
 */
export function currentPhase(plan: PlanView) {
  const open = plan.phases.filter((p) => p.state !== 'delivered')
  if (open.length === 0) return plan.phases[plan.phases.length - 1] ?? null
  return open.reduce((best, p) => (lastTouch(p) > lastTouch(best) ? p : best))
}

/** The next free key of a phase, in the plan's own shape (P5-T07 -> P5-T76). */
export function nextTaskKey(plan: PlanView, phase: string, skip = 0): string {
  const re = new RegExp(`^${phase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-T(\\d+)$`)
  const used = allTasks(plan)
    .map((t) => re.exec(t.task.key)?.[1])
    .filter((n): n is string => n !== undefined)
  const width = Math.max(2, ...used.map((n) => n.length))
  const next = Math.max(0, ...used.map(Number)) + 1 + skip
  return `${phase}-T${String(next).padStart(width, '0')}`
}

/**
 * The evidence a person types, in the shape the server takes (planning/service.ts EVIDENCE): a sha is a commit, a link
 * a url, a typed `gate:`/`note:` stays as it is, and anything else is a note.
 */
export function evidenceOf(text: string): string {
  const t = text.trim()
  if (/^(commit:|gate:|url:|note:)/.test(t)) return t
  if (/^[0-9a-f]{7,40}$/.test(t)) return `commit:${t}`
  if (/^https?:\/\/\S+$/.test(t)) return `url:${t}`
  return `note:${t}`
}

/** The server's refusal in plain words (its message and hint), without the code. */
export const refusalText = (err: unknown) => {
  const e = err as ApiError
  return [e.message, e.hint].filter(Boolean).join(' ') || 'O servidor recusou.'
}

/** `#plano/<tab>/<item>`: the item open over the tab, read from the hash so a link or Back opens and closes it. */
function readPlanItem(): string | null {
  const m = /^#plano\/[a-z]+\/([^?]+)/.exec(location.hash)
  if (!m) return null
  try {
    return decodeURIComponent(m[1])
  } catch {
    return null
  }
}

export function usePlanItem(): string | null {
  const [item, setItem] = useState(readPlanItem)
  useEffect(() => {
    const on = () => setItem(readPlanItem())
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return item
}

export const openItem = (tab: string, key: string) => {
  location.hash = `#plano/${tab}/${encodeURIComponent(key)}`
}
export const closeItem = (tab: string) => {
  location.hash = `#plano/${tab}`
}

/**
 * A one-click "+ <label>" that turns into a one-line field in place: Enter saves and keeps the field open for the next
 * one, Esc or an empty blur closes it. No dialog before the action.
 */
export function InlineAdd(props: {
  label: string
  placeholder: string
  onAdd: (text: string) => Promise<unknown> | unknown
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  if (!open)
    return (
      <button type="button" className={`pl-add ${props.className ?? ''}`} onClick={() => setOpen(true)}>
        <V2Icon name="plus" />
        {props.label}
      </button>
    )
  const save = async () => {
    const text = value.trim()
    if (text === '' || busy) return
    setBusy(true)
    try {
      await props.onAdd(text)
      setValue('')
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className={`pl-addform ${props.className ?? ''}`}
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <input
        // The field opens because the person just clicked "+", so it takes the focus.
        ref={(el) => el?.focus()}
        value={value}
        disabled={busy}
        placeholder={props.placeholder}
        aria-label={props.label}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            setOpen(false)
          }
        }}
        onBlur={() => {
          if (value.trim() === '') setOpen(false)
        }}
      />
      <button type="submit" className="btn sm cta" disabled={busy || value.trim() === ''}>
        Salvar
      </button>
    </form>
  )
}

/** The phase's tasks by state, as a bar of the V2 tones (done, in progress, blocked, to do; cancelled greyed). */
export function PlanBar({ progress }: { progress: Progress }) {
  const parts = segments(progress)
  return (
    <div
      className="pl-bar"
      role="img"
      aria-label={parts.map((s) => `${TASK_STATE[s.state]}: ${s.count}`).join(', ') || 'Sem tarefas'}
    >
      {parts.map((s) => (
        <i
          key={s.state}
          ref={(el) => {
            cssVar('--w', `${s.widthPct}%`)(el)
            cssVar('--c', BAR_COLOR[s.state])(el)
          }}
        />
      ))}
    </div>
  )
}

/** The V2 detail modal (`.dlg.prs-wide`): a sheet from the bottom on a phone, by v2.css. */
export function PlanDialog(props: { title: ReactNode; sub?: ReactNode; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dlg = ref.current
    if (dlg && !dlg.open) {
      dlg.showModal()
      // showModal focuses the first control (the title); nothing is being edited yet, so no ring on it.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className="dlg prs-wide pl-dlg"
      onClose={props.onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose()
      }}
      onKeyDown={(e) => {
        // Esc closes this modal only, not the screen under it.
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <div className="dlg-form">
        <div className="dlg-head">
          <div className="pl-dlg-title">
            <h3>{props.title}</h3>
            {props.sub ? <div className="sub2">{props.sub}</div> : null}
          </div>
          <button type="button" className="iconbtn" title="Fechar (Esc)" aria-label="Fechar" onClick={props.onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        <div className="pl-dlg-body scroll">{props.children}</div>
      </div>
    </dialog>
  )
}
