import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionDetailJson, SessionJson } from '../../data/contract.ts'
import {
  useInstructSession,
  useMemberPref,
  useSession,
  useSessionAction,
  useSessionJobTypes,
  useSessions,
  useSessionTurns,
  useSpeech,
} from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { V2Dialog } from '../../ui/v2/Dialog.tsx'
import { dkCard } from '../../ui/v2/detail-kit.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { esc } from '../../ui/v2/md.ts'
import { svgOf } from '../../ui/v2/svg.tsx'
import type { SessionNames } from './sessions.ts'
import { ATTACH_ICON, Composer, copyPlain, errorText, MIC_ICON, SEND_ICON } from './V2Panel.tsx'
import { v2Title } from './v2.ts'
import { type Bubbles, contextMini, thread, voiceOptions, voicePick } from './v2Panel.ts'

// The Tarefas modal's terminal pieces (cx-env boardTaskPanel over `taskPanel(task).parts`): the task's terminals, its
// conversation and the composer under the third column. A task's terminals are the sessions opened on it; a message
// goes to the newest one still open, which plays cx-env's "terminal running the task" (DevRounds sessions carry their
// task, so no `[TAG]` prefix is needed). app/V2Shell.tsx hands these to features/work, which may not import a feature.

const TURNS_PAGE = 40

/** A native click listener on markup rendered by htmlOf (its buttons carry data-* hooks, not React handlers). Rebinds each
 * render: the host may mount later, inside a dialog that opens. */
function useHtmlClick<T extends HTMLElement>(handler: (target: HTMLElement) => void) {
  const ref = useRef<T>(null)
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onClick = (e: globalThis.MouseEvent) => latest.current(e.target as HTMLElement)
    el.addEventListener('click', onClick)
    return () => el.removeEventListener('click', onClick)
  })
  return ref
}

const NONE_ONLINE = 'Nenhum terminal online'

/** The sessions on task `tag`, newest first, and the one a message goes to: the newest still open. */
function taskSessions(all: SessionJson[], tag: string) {
  const mine = all.filter((s) => s.task === tag).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  return { mine, target: mine.find((s) => s.state !== 'ended') ?? null }
}

function useTaskSessions(tag: string) {
  const all = useSessions().data?.sessions ?? []
  const names = useMemberPref<SessionNames>('sessions.names', {})
  return { ...taskSessions(all, tag), names: names.value }
}

/** cx-env's "Terminais" card: one row per session on the task; a click opens its modal. */
export function TaskTerminals({ tag }: { tag: string }) {
  const { mine, names } = useTaskSessions(tag)
  if (mine.length === 0) return null
  const rows = mine
    .map((s) => {
      const online = s.state !== 'ended'
      const dot = online ? (s.state === 'working' ? 'live' : 'info') : ''
      return `<div class="row" data-key="tt-${esc(s.id)}" data-go="#terminal/${esc(s.id)}" title="Abrir a conversa do terminal"><span class="name"><span class="dot ${dot}" style="display:inline-block;margin-right:8px"></span>${esc(v2Title(s, names))}</span><span class="when">${online ? 'nesta task agora' : 'conversou sobre ela · offline'}</span></div>`
    })
    .join('')
  return htmlOf(dkCard({ key: 'bt-terms', title: 'Terminais', body: `<div class="rows">${rows}</div>` }))
}

/**
 * "Conversa da task": the offline banner, the presence line (`presence`, HTML from the task's runs), and the newest
 * session's turns with its terminal named on each bubble. `ran`: the task had flow runs (the empty line says so).
 */
export function TaskThread({ tag, presence, ran }: { tag: string; presence: string; ran: boolean }) {
  const { mine, target, names } = useTaskSessions(tag)
  const shown = target ?? mine[0] ?? null
  // cx-env's task agent: with no terminal open, the task's own agent resumes its session and answers here.
  const warn =
    target === null
      ? mine.length > 0
        ? `<div class="banner warn">${NONE_ONLINE}: a mensagem reabre a última sessão da task, que retoma a conversa e responde aqui.</div>`
        : `<div class="banner warn">${NONE_ONLINE}: abra uma sessão na task para conversar daqui.</div>`
      : ''
  const empty = `<div class="empty">${ran ? 'Nenhuma conversa de terminal: o trabalho foi feito pelas execuções.' : 'Nenhum turno sobre esta task ainda.'} ${target ? 'Escreva abaixo: vira um prompt no terminal da task, que responde aqui.' : mine.length > 0 ? 'Escreva abaixo: reabre a última sessão da task e vira um prompt nela.' : ''}</div>`
  return (
    <>
      {htmlOf(`<div class="groupname bt-convh">Conversa da task</div>${warn}${presence}`)}
      {shown ? (
        <ThreadOf key={shown.id} s={shown} title={v2Title(shown, names)} empty={empty} />
      ) : (
        <div className="bt-thread scroll" data-bt-thread="">
          {htmlOf(empty)}
        </div>
      )}
    </>
  )
}

function ThreadOf({ s, title, empty }: { s: SessionJson; title: string; empty: string }) {
  const toast = useToast()
  const [limit, setLimit] = useState(TURNS_PAGE)
  const turns = useSessionTurns(s.id, limit)
  const bubbles: Bubbles = useMemo(() => new Map(), [])
  const rows = turns.data?.turns ?? []
  const html =
    thread(
      bubbles,
      rows,
      new Set(),
      s.state === 'working' && rows.at(-1)?.role === 'user',
      turns.data?.more ?? false,
      ` · ${esc(title)}`,
    ) || empty
  // cx-env btFollow: pinned to the last message until the person scrolls up to read.
  const onClick = async (t: HTMLElement) => {
    if (t.closest('[data-more-turns]')) return setLimit((n) => Math.min(200, n + TURNS_PAGE))
    const copy = t.closest<HTMLElement>('[data-copy]')
    if (copy) {
      const ok = await copyPlain(bubbles.get(copy.dataset.copy ?? '') ?? '')
      return toast({ text: ok ? 'Mensagem copiada.' : 'Não foi possível copiar.', tone: ok ? 'ok' : 'danger' })
    }
    // Forwarding picks another terminal: the session's own modal has that dialog.
    if (t.closest('[data-forward]')) location.hash = `#terminal/${s.id}`
  }
  const ref = useHtmlClick<HTMLDivElement>((t) => void onClick(t))
  const follow = useRef(true)
  useLayoutEffect(() => {
    const el = ref.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  })
  return (
    <div
      className="bt-thread scroll"
      data-bt-thread=""
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
      }}
    >
      {htmlOf(html)}
    </div>
  )
}

/**
 * The composer under the third column: to the task's open session; with none open, to the newest ended one, which the
 * message reopens (the agent resumes its own conversation); a disabled field when the task never had a session.
 */
export function TaskComposer({ tag, fill }: { tag: string; fill: RefObject<(text: string) => void> }) {
  const { mine, target, names } = useTaskSessions(tag)
  const to = target ?? mine[0] ?? null
  if (!to) return <OfflineComposer />
  return <TargetLoader key={to.id} id={to.id} title={v2Title(to, names)} fill={fill} />
}

function TargetLoader({ id, title, fill }: { id: string; title: string; fill: RefObject<(text: string) => void> }) {
  const detail = useSession(id).data
  return detail ? <TargetComposer s={detail} title={title} fill={fill} /> : <OfflineComposer />
}

function OfflineComposer() {
  return (
    <form className="composer" id="composer" onSubmit={(e) => e.preventDefault()}>
      <button type="button" id="composer-attach" className="attachbtn" aria-label="Anexar arquivo" disabled>
        {svgOf(ATTACH_ICON)}
      </button>
      <textarea id="composer-text" className="scroll" rows={1} placeholder={NONE_ONLINE} disabled />
      <button type="button" id="composer-mic" className="micbtn" aria-label="Gravar áudio" disabled>
        {svgOf(MIC_ICON)}
      </button>
      <button type="submit" id="composer-send" aria-label="Enviar" disabled>
        {svgOf(SEND_ICON)}
      </button>
    </form>
  )
}

function TargetComposer({
  s,
  title,
  fill,
}: {
  s: SessionDetailJson
  title: string
  fill: RefObject<(text: string) => void>
}) {
  const toast = useToast()
  const speech = useSpeech()
  const jobType = useSessionJobTypes().data?.jobTypes.find((j) => j.key === s.jobType)
  const instruct = useInstructSession(s.id)
  const action = useSessionAction()
  const clear = useRef<(sent: string) => void>(() => undefined)
  const [voiceOpen, setVoiceOpen] = useState(false)
  // cx-env askTaskAgent: a busy agent asks first; Esperar keeps the text in the field.
  const [held, setHeld] = useState<string | null>(null)
  const reopens = s.state === 'ended'
  const send = async (body: string) => {
    if (s.state === 'working') {
      setHeld(body)
      return false as const
    }
    // An ended session takes no instruction: reopen it first, in a new run that resumes the agent's conversation.
    if (reopens) await action.run({ id: s.id, verb: 'reopen' })
    await instruct.send({ kind: 'prompt', body })
  }
  const interruptAndSend = async (body: string) => {
    try {
      await action.run({ id: s.id, verb: 'interrupt' })
      await instruct.send({ kind: 'prompt', body })
      clear.current(body)
    } catch (err) {
      toast({ text: `Enviar: ${errorText(err)}`, tone: 'danger' })
    }
  }
  const barRef = useHtmlClick<HTMLDivElement>((t) => {
    if (t.closest('[data-pick-voice]')) setVoiceOpen(true)
  })
  const voiceRef = useHtmlClick<HTMLDivElement>((t) => {
    const opt = t.closest<HTMLButtonElement>('[data-voice-pick]')
    if (!opt || opt.disabled) return
    setVoiceOpen(false)
    speech.setTranscriber(opt.dataset.voicePick ?? null).catch((err: unknown) => {
      toast({ text: `Não consegui trocar o Whisper: ${errorText(err)}`, tone: 'danger' })
    })
  })
  const bar = `<span class="to">para <b>${esc(title)}</b>${reopens ? ' (reabre a sessão)' : ''}</span>${voicePick(speech.status?.transcribers ?? [], speech.transcriber)}${contextMini(s)}`
  return (
    <>
      <div className="compose-bar" id="compose-bar" ref={barRef}>
        {htmlOf(bar)}
      </div>
      <Composer
        s={s}
        builtins={jobType?.commands ?? []}
        send={send}
        fill={fill}
        clear={clear}
        reopens={reopens}
        placeholder={reopens ? 'Reabre a sessão do agente da task e envia' : undefined}
      />
      <V2Dialog
        open={held !== null}
        onClose={() => setHeld(null)}
        title={`${title} trabalhando agora`}
        sub="A sessão está ocupada. Interromper corta o turno atual dela (Esc) e envia a sua mensagem."
        action="Interromper e enviar agora"
        cancel="Esperar"
        danger
        onSubmit={() => {
          if (held !== null) void interruptAndSend(held)
        }}
      />
      <V2Dialog
        open={voiceOpen}
        onClose={() => setVoiceOpen(false)}
        title="Whisper"
        sub="Quem transcreve a próxima gravação"
      >
        <div className="dlg-list scroll" ref={voiceRef}>
          {htmlOf(voiceOptions(speech.status?.transcribers ?? [], speech.transcriber))}
        </div>
      </V2Dialog>
    </>
  )
}
