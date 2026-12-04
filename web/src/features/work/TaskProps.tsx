import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { taskStateWord } from '../../lib/tones.ts'
import { useToast } from '../../ui/index.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'

// Column 1's property boxes (cx-env linearControls in the Tarefas modal) over the plan task: each box opens the same
// searchable list and a pick is one write, the route its CLI command calls (`task start|done|block`, `task edit`,
// `dep add|rm`). The server's rules hold (allowed moves, reasons); a refusal comes back as a toast.

type Prop = 'state' | 'assignee' | 'estimate' | 'phase' | 'blocked'
type Option = { v: string; label: string }

const LABEL: Record<Prop, string> = {
  state: 'Estado',
  assignee: 'Responsável',
  estimate: 'Estimativa',
  phase: 'Fase',
  blocked: 'Bloqueada por',
}
const SEARCH: Record<Prop, string> = {
  state: 'Buscar estado…',
  assignee: 'Buscar pessoa…',
  estimate: 'Buscar estimativa…',
  phase: 'Buscar fase…',
  blocked: 'Buscar task…',
}
const STATES: TaskView['state'][] = ['todo', 'in_progress', 'blocked', 'done', 'cancelled']
// The sizes a plan task is usually given; the CLI takes any other.
const ESTIMATES = [0.5, 1, 2, 4, 8, 16]
const REASON = 'pelo quadro de Tarefas'

const hours = (h: number) => `${String(h).replace('.', ',')} h`
/** Search ignores case and accents, as cx-env's linearNorm. */
const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
const errorText = (err: unknown) => {
  const e = err as { code?: string; message?: string }
  return e.code ? `${e.code} ${e.message ?? ''}` : String(e.message ?? err)
}

/** The title, a click away from editing it (cx-env linearIssueBody): Enter or leaving the field saves, Esc drops it. */
export function TaskTitle({ task }: { task: TaskView }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [editing, setEditing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])
  const done = (save: boolean) => {
    if (!editing) return
    setEditing(false)
    const next = (input.current?.value ?? '').replace(/\s+/g, ' ').trim()
    if (!save || next === '' || next === task.title) return
    writes.rename
      .write({ task: task.key, title: next, reason: REASON })
      .then(() => toast({ text: 'Título alterado.', tone: 'ok' }))
      .catch((err: unknown) => toast({ text: `Título: ${errorText(err)}`, tone: 'danger' }))
  }
  if (editing)
    return (
      <input
        ref={input}
        className="ltitle-in"
        defaultValue={task.title}
        maxLength={255}
        aria-label="Título da task"
        autoComplete="off"
        onBlur={() => done(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            done(true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            done(false)
          }
        }}
      />
    )
  return (
    <button type="button" className="ltitle edit" title="Clique para editar o título" onClick={() => setEditing(true)}>
      {task.title}
    </button>
  )
}

export function TaskProps({ task, plan }: { task: TaskView; plan: PlanView | null | undefined }) {
  const writes = usePlanWrites()
  const toast = useToast()
  const [open, setOpen] = useState<Prop | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  // An opened list takes the typing, as cx-env focuses its search.
  useEffect(() => {
    if (open !== null) search.current?.focus()
  }, [open])

  // A click outside or Esc closes the open list, as on cx-env.
  useEffect(() => {
    if (open === null) return
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(null)
      }
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  const tasks = plan ? [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased] : []
  const phase = plan?.phases.find((p) => p.tasks.some((t) => t.key === task.key)) ?? null
  const people = [...new Set(tasks.flatMap((t) => (t.assignee ? [t.assignee] : [])))].sort((a, b) => a.localeCompare(b))
  const lists: Record<Prop, Option[]> = {
    state: STATES.map((s) => ({ v: s, label: taskStateWord(s) })),
    assignee: [{ v: '', label: 'Ninguém' }, ...people.map((p) => ({ v: p, label: p }))],
    estimate: [{ v: '', label: 'Sem estimativa' }, ...ESTIMATES.map((h) => ({ v: String(h), label: hours(h) }))],
    phase: [{ v: '', label: 'Sem fase' }, ...(plan?.phases ?? []).map((p) => ({ v: p.key, label: p.title }))],
    blocked: tasks.filter((t) => t.key !== task.key).map((t) => ({ v: t.key, label: `${t.key} ${t.title}` })),
  }
  const picked: Record<Prop, string[]> = {
    state: [task.state],
    assignee: [task.assignee ?? ''],
    estimate: [task.estimateHours === null ? '' : String(task.estimateHours)],
    phase: [phase?.key ?? ''],
    blocked: task.blockedBy,
  }

  const none = (text: string) => <span className="lv none">{text}</span>
  const value = (text: string | null, empty: string) => (text ? <span className="lv">{text}</span> : none(empty))
  const shown: Record<Prop, ReactNode> = {
    state: value(taskStateWord(task.state), ''),
    assignee: value(task.assignee, 'Ninguém'),
    estimate: value(task.estimateHours === null ? null : hours(task.estimateHours), 'Sem estimativa'),
    phase: value(phase?.title ?? null, 'Sem fase'),
    blocked: task.blockedBy.length ? (
      <span className="lchips">
        {task.blockedBy.map((k) => (
          <span key={k} className="chip">
            {k}
          </span>
        ))}
      </span>
    ) : (
      none('Nenhuma')
    ),
  }

  const pick = async (name: Prop, v: string) => {
    // Blockers are several at once: the list stays open on each toggle.
    if (name !== 'blocked') setOpen(null)
    if (name !== 'blocked' && picked[name][0] === v) return
    setBusy(true)
    const t = task.key
    try {
      if (name === 'state') await writes.transition.write({ task: t, to: v as TaskView['state'], reason: REASON })
      else if (name === 'assignee') await writes.edit.write({ task: t, assigneeName: v || null, reason: REASON })
      else if (name === 'estimate')
        await writes.edit.write({ task: t, estimateHours: v ? Number(v) : null, reason: REASON })
      else if (name === 'phase') await writes.edit.write({ task: t, phaseKey: v || null, reason: REASON })
      else if (task.blockedBy.includes(v)) await writes.removeDependency.write({ task: t, blockedByKey: v })
      else await writes.addDependency.write({ task: t, blockedByKey: v })
    } catch (err) {
      toast({ text: `${LABEL[name]}: ${errorText(err)}`, tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }

  const pop = (name: Prop) => {
    const q = norm(query)
    const rows = lists[name].filter((x) => q === '' || norm(x.label).includes(q))
    const empty = lists[name].length ? 'Nada encontrado.' : 'Nenhuma opção.'
    return (
      <div className="lpop">
        <label className="lpop-q">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" />
          </svg>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={SEARCH[name]}
            aria-label={SEARCH[name]}
            autoComplete="off"
            spellCheck={false}
            ref={search}
          />
        </label>
        <div className="lpop-sep" />
        <div
          className="lpop-list scroll"
          role="listbox"
          aria-label={LABEL[name]}
          aria-multiselectable={name === 'blocked' ? true : undefined}
        >
          {rows.length === 0 ? <div className="lpop-empty">{empty}</div> : null}
          {rows.map((x) => {
            const on = picked[name].includes(x.v)
            return (
              <button
                key={x.v}
                type="button"
                className={`lopt${on ? ' on' : ''}`}
                role="option"
                aria-selected={on}
                disabled={busy}
                onClick={() => void pick(name, x.v)}
              >
                <span className="ln">{x.label}</span>
                {on ? (
                  <span className="ltick">
                    <V2Icon name="tick" />
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  const prop = (name: Prop, cls = '') => {
    const on = open === name
    return (
      <div className={`lprop${cls}`}>
        <span className="lk">{LABEL[name]}</span>
        <button
          type="button"
          className={`lsel${on ? ' on' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={on}
          aria-label={LABEL[name]}
          disabled={busy || !plan}
          onClick={() => {
            setQuery('')
            setOpen(on ? null : name)
          }}
        >
          {shown[name]}
          <V2Icon name="chevron" />
        </button>
        {on ? pop(name) : null}
      </div>
    )
  }

  return (
    <div className="lprops" ref={root}>
      {prop('state')}
      {prop('assignee')}
      {prop('estimate', ' end')}
      {prop('phase', ' wide')}
      {prop('blocked', ' wide end')}
    </div>
  )
}
