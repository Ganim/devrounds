import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import type { SlotJson, SlotsJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { readSlotsHealth, slotWrites, useSlots } from '../../data/slots.ts'
import { useToast } from '../../ui/index.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { type SlotDialogKind, slDialogHtml, slotsScreen, slSetupHtml } from './slots-html.ts'
import './slots.css'

// Configurações › Slots de trabalho (P5-T63): prepared worktrees, each with its own devlanes lane, read and driven as
// cx-env V2's screen (page-v2.html @7d69dd2). The markup is slots-html.ts; this file holds the clicks, read off the
// panel's `data-sl-*` attributes, and the dialogs. Every verb is a run on the slot's machine (control-plane
// slots/service.ts), so a click only queues it and the card follows.

// The server's English for the cases a person meets here, in the panel's words (cx-env SL_ERRORS).
const SL_ERRORS: Record<string, string> = {
  DR340: 'O slot já está executando outra ação.',
  DR201: 'Esse slot não existe mais.',
  DR341: 'O projeto ainda não tem a pasta do repositório: escolha-a em Configurações › Projeto.',
  DR342: 'O slot tem mudanças não salvas.',
}
const failText = (e: unknown) => {
  const err = e as ApiError
  if (err?.code && SL_ERRORS[err.code]) return SL_ERRORS[err.code]
  if (err?.code === 'DR101' && /already exists/.test(err.message)) return 'Já existe um slot com esse nome.'
  return err instanceof Error && err.message ? err.message : 'Não deu certo. Tente de novo.'
}

// `dirty`: the delete modal drawn again with "Apagar mesmo assim", after the server or the machine found changes.
type Dialog = { kind: 'create' | 'configure' | SlotDialogKind; name: string | null; dirty?: boolean }

// The machine's refusal of a delete (slots/machine.ts), read off the card's failed action.
const DIRTY = /^SLOT_DIRTY\b/

export function SlotsSection(_: SettingsSectionProps) {
  const slots = useSlots()
  const toast = useToast()
  const [menu, setMenu] = useState<string | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const markup = slotsScreen(slots.data, slots.error?.message ?? null, menu)
  const body = useMemo(() => htmlOf(markup), [markup])

  // A click outside the open menu closes it, as the panel's menus do.
  useEffect(() => {
    if (menu === null) return
    const close = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest('[data-int-menu]') && !el?.closest('.v2menu')) setMenu(null)
    }
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [menu])

  // The panel's clicks are delegated `data-sl-*` attributes on markup it draws, so they are read off the section's
  // element as the panel reads them off the document.
  const screen = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = screen.current
    if (!root) return
    const fail = (err: unknown) => toast({ text: failText(err), tone: 'danger' })
    const click = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null
      if (!el) return
      const toggle = el.closest<HTMLElement>('[data-int-menu]')
      if (toggle) return setMenu((open) => (open === toggle.dataset.intMenu ? null : (toggle.dataset.intMenu ?? null)))
      if (el.closest('[data-sl-reload]')) return void readSlotsHealth().catch(fail)
      const open = el.closest<HTMLButtonElement>('[data-sl-open]')
      if (open && !open.disabled) {
        setMenu(null)
        return setDialog({ kind: open.dataset.slOpen as Dialog['kind'], name: open.dataset.slName || null })
      }
      const verb = el.closest<HTMLButtonElement>('[data-sl-do]')
      if (verb && !verb.disabled && verb.dataset.slName && verb.dataset.slDo) {
        verb.disabled = true
        void slotWrites.verb(verb.dataset.slName, verb.dataset.slDo).catch(fail)
      }
    }
    const change = (e: Event) => {
      const select = e.target instanceof HTMLSelectElement && e.target.matches('[data-sl-interval]') ? e.target : null
      if (!select) return
      slotWrites
        .interval(Number(select.value))
        .then(() => toast({ text: 'Intervalo da atualização automática salvo.', tone: 'ok' }))
        .catch(fail)
    }
    root.addEventListener('click', click)
    root.addEventListener('change', change)
    return () => {
      root.removeEventListener('click', click)
      root.removeEventListener('change', change)
    }
  }, [toast])

  // A delete queued over an old reading can still meet changes on the machine: when its run comes back refused, the
  // same modal opens again with the force box, as the panel does when its daemon answers SLOT_DIRTY.
  const [deleting, setDeleting] = useState<string | null>(null)
  const refused = deleting
    ? slots.data?.slots.find((s) => s.name === deleting && s.action?.action === 'delete' && s.action.ok === false)
    : undefined
  useEffect(() => {
    if (!refused) return
    setDeleting(null)
    if (DIRTY.test(refused.action?.detail ?? '')) setDialog({ kind: 'delete', name: refused.name, dirty: true })
  }, [refused])

  const slot = dialog?.name ? (slots.data?.slots.find((s) => s.name === dialog.name) ?? null) : null
  return (
    <>
      <div className="sl-screen" ref={screen}>
        {body}
      </div>
      {dialog && slots.data && (dialog.kind === 'create' || slot) ? (
        <SlotDialog
          key={`${dialog.kind}:${dialog.name}:${dialog.dirty ? 'dirty' : ''}`}
          dialog={dialog}
          slot={slot}
          data={slots.data}
          onClose={() => setDialog(null)}
          onDirty={(name) => setDialog({ kind: 'delete', name, dirty: true })}
          onDeleteQueued={setDeleting}
        />
      ) : null}
    </>
  )
}

const PENDING_TEXT: Partial<Record<Dialog['kind'], string>> = {
  create: 'Slot criado. O preparo começou.',
  configure: 'Configuração salva.',
  rename: 'Slot renomeado.',
}

/** One of the panel's slot modals (cx-env `openSlDialog`): the form is drawn once, and submit sends its verb. */
function SlotDialog(props: {
  dialog: Dialog
  slot: SlotJson | null
  data: SlotsJson
  onClose: () => void
  onDirty: (name: string) => void
  onDeleteQueued: (name: string) => void
}) {
  const { dialog, slot, data, onClose, onDirty, onDeleteQueued } = props
  const ref = useRef<HTMLDialogElement>(null)
  const toast = useToast()
  const [error, setError] = useState<string | null>(null)
  // Drawn once when it opens (the slot as it was then): a poll under it must not reset what is being typed.
  const [form] = useState(() =>
    htmlOf(
      dialog.kind === 'create' || dialog.kind === 'configure'
        ? slSetupHtml(data.options, slot)
        : slDialogHtml(dialog.kind, slot as SlotJson, data.settings.branchPrefix, { dirty: dialog.dirty }),
      { form: true },
    ),
  )
  useEffect(() => {
    const dlg = ref.current
    if (!dlg || dlg.open) return
    dlg.showModal()
    const focus =
      dialog.kind === 'create'
        ? '[name=name]'
        : dialog.kind === 'rename'
          ? '[name=to]'
          : dialog.kind === 'handoff'
            ? '[name=slug]'
            : null
    if (focus) dlg.querySelector<HTMLInputElement>(focus)?.focus()
  }, [dialog.kind])
  useEffect(() => {
    const box = ref.current?.querySelector<HTMLElement>('[data-sl-err]')
    if (!box) return
    box.textContent = error ?? ''
    box.hidden = error === null
  }, [error])

  const submit = async (e: FormEvent<HTMLDialogElement>) => {
    const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
    if (submitter?.value !== 'go') return
    e.preventDefault()
    const f = (e.target as HTMLFormElement).elements
    const field = (name: string) => f.namedItem(name) as HTMLInputElement | null
    const value = (name: string) => String(field(name)?.value ?? '').trim()
    const name = dialog.name ?? ''
    submitter.disabled = true
    try {
      if (dialog.kind === 'create' || dialog.kind === 'configure') {
        const other = value('other')
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean)
        const checked = [...(e.target as HTMLFormElement).querySelectorAll<HTMLInputElement>('[name=unit]:checked')]
        const setup = {
          profile: (f.namedItem('profile') as HTMLSelectElement).value,
          units: checked.map((i) => i.value).concat(other),
          autoRefresh: field('autoRefresh')?.checked ?? true,
        }
        if (dialog.kind === 'create') await slotWrites.create({ name: value('name'), ...setup })
        else await slotWrites.verb(name, 'configure', setup)
      } else if (dialog.kind === 'rename') await slotWrites.verb(name, 'rename', { to: value('to') })
      else if (dialog.kind === 'handoff') {
        const tag = value('tag')
        await slotWrites.verb(name, 'handoff', { slug: value('slug'), ...(tag ? { tag } : {}) })
      } else if (dialog.kind === 'reset') await slotWrites.verb(name, 'reset-db')
      else {
        const force = field('force')?.checked === true
        await slotWrites.verb(name, 'delete', force ? { force: true } : {})
        if (!force) onDeleteQueued(name)
      }
      const done = PENDING_TEXT[dialog.kind]
      if (done) toast({ text: done, tone: 'ok' })
      if (dialog.kind === 'create') void readSlotsHealth().catch(() => undefined)
      onClose()
    } catch (err) {
      // The server's last reading has changes the card did not show yet: the same modal comes back with the force box.
      if (dialog.kind === 'delete' && (err as ApiError)?.code === 'DR342' && !field('force')) return onDirty(name)
      submitter.disabled = false
      setError(failText(err))
    }
  }

  return (
    <dialog
      ref={ref}
      className="dlg sl-wide"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) return onClose()
        const el = e.target instanceof Element ? e.target : null
        if (el?.closest('[data-dlg-cancel]')) onClose()
      }}
      // Esc closes this dialog only, not the Configurações modal under it.
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
      onChange={(e) => {
        const select = e.target as unknown as HTMLSelectElement
        if (!select.matches?.('[data-sl-profile]')) return
        const include = select.selectedOptions[0]?.dataset.include ?? ''
        const hint = ref.current?.querySelector('[data-sl-include]')
        if (hint) hint.textContent = include ? `Sobe ${include}` : ''
      }}
      onSubmit={(e) => void submit(e)}
    >
      {form}
    </dialog>
  )
}

/** The list's right side: slots whose last verb failed, else how many there are. */
export function SlotsBadge() {
  const slots = useSlots().data?.slots ?? []
  const failed = slots.filter((s) => s.state === 'failed' || s.action?.ok === false).length
  if (failed > 0) return <SettingsBadge tone="bad">{failed} com erro</SettingsBadge>
  return slots.length > 0 ? <SettingsBadge>{slots.length}</SettingsBadge> : null
}
