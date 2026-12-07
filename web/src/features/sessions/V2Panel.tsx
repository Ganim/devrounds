import {
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { SessionDetailJson, SessionJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  mergePullRequestOf,
  requestReviewOf,
  startPullRequestRoundOf,
  uploadSessionFile,
  useAnswerQuestion,
  useForwardMessage,
  useInstructionAction,
  useInstructSession,
  useMemberPref,
  usePullRequests,
  useSession,
  useSessionAction,
  useSessionJobTypes,
  useSessions,
  useSessionTurns,
  useSpeech,
} from '../../data/resources.ts'
import { MERGE_METHOD_PREF, methodOf } from '../../lib/merge.ts'
import { taskStateWord } from '../../lib/tones.ts'
import { useToast } from '../../ui/index.ts'
import { V2Dialog } from '../../ui/v2/Dialog.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import { V2_ICONS } from '../../ui/v2/icons.ts'
import { prStrip, useMergeBox } from '../../ui/v2/merge-box.ts'
import { svgOf } from '../../ui/v2/svg.tsx'
import { attachmentLine, modelInstruction, renamed, type SessionNames, slashMatches, slashQuery } from './sessions.ts'
import { useVoice } from './useVoice.ts'
import { type SeenAnswers, v2State, v2Title } from './v2.ts'
import {
  type AskSlot,
  askAnswer,
  askReady,
  type Bubbles,
  contextMini,
  modelList,
  modelName,
  modelPick,
  panelBody,
  panelHead,
  questionCard,
  queueChip,
  STUCK_COPY,
  stuckReason,
  subtasksFold,
  thread,
  voiceOptions,
  voicePick,
} from './v2Panel.ts'

// cx-env V2's session modal (page-v2.html @7d69dd2: `terminalPanel` in `aside.panel` under body.v2-expanded, the
// composer form, `v2AnimateOpen` / `v2Collapse`): it grows from its card over the blurred grid and shrinks back into
// it. The conversation is the control plane's (sessions/turns.ts), a page at a time; the composer sends instructions,
// attaches files and dictates as the old session page did (SessionPanel), with the V2 markup.

const TURNS_PAGE = 40
const V2_RADIUS = 22
// One draft per session, kept in localStorage so a reload keeps what was typed, as cx-env does (`cx-env.drafts`).
const DRAFTS_KEY = 'devrounds.drafts'
const readDrafts = (): Record<string, string> => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}')
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}
const drafts = {
  get: (id: string): string | undefined => readDrafts()[id],
  set: (id: string, value: string) => {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify({ ...readDrafts(), [id]: value }))
    } catch {
      // Storage full or blocked: the draft lives only in the field.
    }
  },
  delete: (id: string) => {
    const { [id]: _gone, ...rest } = readDrafts()
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(rest))
    } catch {
      // As in set.
    }
  },
}

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const uiZoom = () => Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1
const cardOf = (id: string) =>
  [...document.querySelectorAll<HTMLElement>('.v2card[data-task]')].find((el) => el.dataset.task === id) ?? null

/** cx-env `v2ClipTo`: the clip-path that shows only the part of the panel over `rect` (its card). */
function clipTo(aside: HTMLElement, rect: DOMRect | null) {
  if (!rect) return `inset(4% 3% 4% 3% round ${V2_RADIUS}px)`
  const p = aside.getBoundingClientRect()
  const z = uiZoom()
  return `inset(${Math.max(0, rect.top - p.top) / z}px ${Math.max(0, p.right - rect.right) / z}px ${Math.max(0, p.bottom - rect.bottom) / z}px ${Math.max(0, rect.left - p.left) / z}px round ${V2_RADIUS}px)`
}

/** cx-env `autosize`: the field grows with its text up to 160 px, then scrolls. */
function autosize(el: HTMLTextAreaElement) {
  el.style.overflowY = 'hidden'
  el.style.height = 'auto'
  const want = el.scrollHeight + el.offsetHeight - el.clientHeight
  el.style.height = `${Math.min(160, want)}px`
  el.style.overflowY = want > 160 ? 'auto' : 'hidden'
}

/** cx-env `copyPlain`: the clipboard API, or a hidden textarea over plain http (the panel opened by LAN IP). */
export async function copyPlain(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
    ;(document.querySelector('dialog[open]:modal') ?? document.body).appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    return ok
  }
}

export const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}

type Ask = 'end' | 'rename' | 'model' | 'voice' | 'unstick' | { forward: string }

// The session's PRs: every state, so a merged one still draws the stage line's Mergeada.
const PULLS = new URLSearchParams({ state: 'all', limit: '200' })
// Reiniciar waits up to ~30 s for the parked run to stop before resuming.
const RESTART_TRIES = 20
const RESTART_WAIT_MS = 1500
// cx-env openUnstick's buttons; V2Panel handles their data-unstick-do clicks (the dialog is outside the delegated area).
const UNSTICK_ACTIONS = `<div class="dlg-actions" style="flex-direction:column;align-items:stretch;gap:8px">
        <button type="button" class="btn cta" data-unstick-do="interrupt">Interromper (Esc)</button>
        <div class="sub2">Faz o que você faria apertando Esc na aba: corta o turno e devolve ao campo de digitação o que estava na fila.</div>
        <button type="button" class="btn danger" data-unstick-do="restart">Reiniciar a sessão (--resume)</button>
        <div class="sub2">Encerra o Claude e retoma a mesma sessão. Subagentes em segundo plano morrem e o painel reenvia o que estava entregue sem resposta. Flags de abertura (ex.: configuração de MCP) não voltam.</div>
      </div>`

/**
 * cx-env's delegated clicks on the panel markup (built as HTML strings, so its buttons carry data-* hooks instead of
 * handlers), bound natively on the aside. Clicks inside the composer and the dialogs are theirs.
 */
function useDelegatedClick(host: RefObject<HTMLElement | null>, handler: (e: globalThis.MouseEvent) => void) {
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => {
    const el = host.current
    if (!el) return
    const onClick = (e: globalThis.MouseEvent) => {
      if ((e.target as HTMLElement).closest('dialog, #composer')) return
      latest.current(e)
    }
    el.addEventListener('click', onClick)
    return () => el.removeEventListener('click', onClick)
  }, [host])
}

/** The modal of session `id` (route `#terminal/<id>`), over the Terminais grid. */
export function V2Panel({ id }: { id: string }) {
  const aside = useRef<HTMLElement>(null)
  const detail = useSession(id)
  const s = detail.data
  const closing = useRef(false)

  // body.v2-expanded turns the aside into the modal (v2.css); the open grows it from its card.
  useLayoutEffect(() => {
    document.body.classList.add('v2-expanded')
    const el = aside.current
    const rect = cardOf(id)?.getBoundingClientRect() ?? null
    if (el && !calm()) {
      const fade = rect ? [{}, {}] : [{ opacity: 0 }, { opacity: 1 }]
      el.animate(
        [
          { clipPath: clipTo(el, rect), ...fade[0] },
          { clipPath: `inset(0 round ${V2_RADIUS}px)`, ...fade[1] },
        ],
        { duration: 340, easing: 'cubic-bezier(.2,.8,.2,1)' },
      )
    }
    return () => {
      document.body.classList.remove('v2-expanded', 'v2-closing')
      for (const a of el?.getAnimations() ?? []) a.cancel()
    }
  }, [id])

  /** cx-env `v2Collapse`: shrink into the card, then leave the route. */
  const close = () => {
    const el = aside.current
    if (closing.current) return
    if (!el || calm()) {
      location.hash = '#terminals'
      return
    }
    closing.current = true
    const rect = cardOf(id)?.getBoundingClientRect() ?? null
    document.body.classList.add('v2-closing')
    const anim = el.animate(
      [
        { clipPath: `inset(0 round ${V2_RADIUS}px)`, ...(rect ? {} : { opacity: 1 }) },
        { clipPath: clipTo(el, rect), ...(rect ? {} : { opacity: 0 }) },
      ],
      { duration: 260, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' },
    )
    anim.onfinish = () => {
      closing.current = false
      location.hash = '#terminals'
    }
  }
  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return
      if ((e.target as HTMLElement | null)?.closest('textarea, input, [contenteditable]')) return
      closeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useDelegatedClick(aside, (e) => {
    if ((e.target as HTMLElement).closest('[data-close]')) close()
  })

  const missing = detail.error?.code === 'DR201'
  return (
    <aside className="panel" id="aside" ref={aside}>
      <div className="resizer" id="resizer" title="Arraste para ajustar a largura · duplo clique restaura" />
      {s ? (
        <Session key={s.id} s={s} host={aside} onClose={close} />
      ) : (
        <>
          <div className="panel-head" id="aside-head">
            {missing
              ? htmlOf(
                  `<div style="flex:1"><h2>Terminal não encontrado</h2></div><button class="iconbtn" data-close>${V2_ICONS.close}</button>`,
                )
              : null}
          </div>
          <div id="aside-strip" />
          <div className="panel-body scroll" id="aside-body">
            {missing ? htmlOf('<div class="empty">Esse terminal já não reporta ao painel.</div>') : null}
          </div>
        </>
      )}
    </aside>
  )
}

function Session({
  s,
  host,
  onClose,
}: {
  s: SessionDetailJson
  host: RefObject<HTMLElement | null>
  onClose: () => void
}): ReactElement {
  const toast = useToast()
  const [limit, setLimit] = useState(TURNS_PAGE)
  const turns = useSessionTurns(s.id, limit)
  const all = useSessions().data?.sessions ?? []
  const names = useMemberPref<SessionNames>('sessions.names', {})
  const seen = useMemberPref<SeenAnswers>('sessions.seen', {})
  const jobType = useSessionJobTypes().data?.jobTypes.find((j) => j.key === s.jobType)
  const speech = useSpeech()
  const instruct = useInstructSession(s.id)
  const action = useSessionAction()
  const forward = useForwardMessage()
  const [ask, setAsk] = useState<Ask | null>(null)
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set())
  const queue = useInstructionAction(s.id)
  const [queueOpen, setQueueOpen] = useState(false)
  if (queueOpen && s.instructions.every((i) => i.delivered_at !== null)) setQueueOpen(false)
  const [wantedModel, setWantedModel] = useState<string | null>(null)
  if (wantedModel !== null && s.model === wantedModel) setWantedModel(null)
  const [modelQuery, setModelQuery] = useState('')
  const [modelTab, setModelTab] = useState<string | null>(null)
  const models = modelList(jobType?.models ?? [], wantedModel ?? s.model, modelQuery, modelTab)

  const children = all.filter((c) => c.parent === s.id)
  const state = v2State(s, children, seen.value)
  const title = v2Title(s, names.value)
  const bubbles: Bubbles = useMemo(() => new Map(), [])
  // A prompt the panel sent: the instructions delivered to the agent, matched by their text.
  const fromPanel = new Set(s.instructions.filter((i) => i.delivered_at !== null).map((i) => i.body.trim()))
  const stuck = stuckReason(s)
  const head = panelHead(s, title, state, names.value[s.id] !== undefined, stuck)
  // cx-env prStrip: the open PR cards of the session's task, else its stage line (the task's state and criteria).
  const pulls = (usePullRequests(PULLS).data?.pullRequests ?? []).filter((p) => s.task !== null && p.task === s.task)
  const mergedPr = pulls.find((p) => p.state === 'merged') ?? null
  const methodPref = useMemberPref<string>(MERGE_METHOD_PREF, 'squash')
  // The composer's text setter, for "Resolver no terminal".
  const fill = useRef<(text: string) => void>(() => undefined)
  const box = useMergeBox(pulls, {
    merge: async (pr) => {
      if (!pr.headSha) throw new Error('a PR ainda não tem head lido')
      const out = await mergePullRequestOf(pr.id, { method: methodOf(methodPref.value), sha: pr.headSha })
      if (!out.merged) throw new Error('o GitHub não mergeou')
      return `PR #${pr.number} mergeada.`
    },
    fix: async (pr) => {
      await startPullRequestRoundOf(pr.id)
      return `#${pr.number}: rodada aberta`
    },
    publish: async (pr) => {
      await requestReviewOf(pr.id)
      return `Review da #${pr.number} pedida no Slack.`
    },
    copy: copyPlain,
    resolve: (text) => fill.current(text),
    toast: (text, ok) => toast({ text, tone: ok ? 'ok' : 'danger' }),
  })
  const stage = s.task === null || s.taskState === null ? null : taskStateWord(s.taskState)
  const progress = s.progress === null ? null : (s.progress.done / s.progress.total) * 100
  const strip =
    prStrip(pulls, box.ui, s.state !== 'ended', { stage, progress, merged: mergedPr }) +
    subtasksFold(s.subagentList, children, openRows)
  // cx-env askDraft: the picks of the open question, kept per question id while its card is drawn.
  const [askSlots, setAskSlots] = useState<{ id: string; slots: AskSlot[] }>({ id: '', slots: [] })
  const slots = askSlots.id === s.question?.id ? askSlots.slots : []
  const answer = useAnswerQuestion(s.id)
  const body = panelBody(
    s,
    // cx-env `thinking`: the dots stand for a prompt still waiting for its answer, not for any work.
    thread(
      bubbles,
      turns.data?.turns ?? [],
      fromPanel,
      s.state === 'working' && turns.data?.turns.at(-1)?.role === 'user',
      turns.data?.more ?? false,
    ),
    state[0] === 'Aguardando',
    questionCard(s, slots),
  )
  const bar = `${modelPick(s, wantedModel)}${voicePick(speech.status?.transcribers ?? [], speech.transcriber)}${queueChip(s, queueOpen)}${contextMini(s)}`

  // A conversation opens at its last message and follows new ones until the person scrolls up to read. Every render:
  // a new turn, the typing dots and a late page all grow the body.
  const bodyRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  })

  const send = async (body: string) => {
    // While an AskUserQuestion waits, its card answers it; text typed here is the next prompt, not keys in its dialog.
    await instruct.send({ kind: s.state === 'question' && !s.question ? 'answer' : 'prompt', body })
  }

  // The card's "Outra resposta" field (cx-env's delegated input listener): free text replaces a single pick.
  useEffect(() => {
    const el = host.current
    if (!el) return
    const onInput = (e: Event) => {
      const field = (e.target as HTMLElement).closest?.<HTMLInputElement>('[data-ask-other]')
      const ask = s.question
      if (!field || !ask || field.dataset.askId !== ask.id) return
      const qi = Number(field.dataset.askOther)
      setAskSlots((now) => {
        const next = now.id === ask.id ? [...now.slots] : []
        const slot = next[qi] ?? { labels: [], other: '' }
        const single = !ask.questions[qi]?.multiSelect && field.value.trim() !== ''
        next[qi] = { labels: single ? [] : slot.labels, other: field.value }
        return { id: ask.id, slots: next }
      })
    }
    el.addEventListener('input', onInput)
    return () => el.removeEventListener('input', onInput)
  }, [host, s.question])

  // [data-close] is the panel's own handler (V2Panel), shared with the not-found state.
  useDelegatedClick(host, async (e) => {
    const t = e.target as HTMLElement
    if (box.click(t)) return
    const asking = s.question
    const opt = t.closest<HTMLElement>('[data-ask-opt]')
    if (opt && asking !== null && asking.id === opt.dataset.askId) {
      const qi = Number(opt.dataset.qi)
      const q = asking.questions[qi]
      const label = q?.options[Number(opt.dataset.askOpt)]?.label
      if (!q || label === undefined) return
      const next = [...slots]
      const slot = next[qi] ?? { labels: [], other: '' }
      next[qi] = q.multiSelect
        ? {
            ...slot,
            labels: slot.labels.includes(label) ? slot.labels.filter((x) => x !== label) : [...slot.labels, label],
          }
        : { labels: slot.labels[0] === label ? [] : [label], other: '' }
      return setAskSlots({ id: asking.id, slots: next })
    }
    const askSend = t.closest<HTMLButtonElement>('[data-ask-send]')
    if (askSend && asking !== null && asking.id === askSend.dataset.askSend) {
      const ask = asking
      if (!askReady(ask, slots)) return
      askSend.disabled = true
      try {
        const answers = Object.fromEntries(ask.questions.map((q, qi) => [q.question, askAnswer(q, slots[qi])]))
        await answer.send({ questionId: ask.id, answers })
      } catch (err) {
        toast({ text: `Resposta não enviada: ${errorText(err)}`, tone: 'danger' })
        askSend.disabled = false
      }
      return
    }
    const cp = t.closest<HTMLElement>('[data-cp-block], [data-cp]')
    if (cp) {
      if (!cp.hasAttribute('data-cp-block') && String(getSelection() ?? '') !== '') return
      e.preventDefault()
      e.stopPropagation()
      const text = cp.hasAttribute('data-cp-block')
        ? (cp.parentElement?.querySelector('pre')?.textContent ?? '')
        : (cp.textContent ?? '')
      if (!(await copyPlain(text))) return toast({ text: 'Não foi possível copiar.', tone: 'danger' })
      cp.classList.add('done')
      setTimeout(() => cp.classList.remove('done'), 1500)
      return
    }
    const hit = (sel: string) => t.closest<HTMLElement>(sel)
    // The queue chip toggles its popover; a click anywhere outside it closes it (X / Juntar inside run below).
    if (hit('[data-queue-open]')) return setQueueOpen((now) => !now)
    if (queueOpen && !hit('.qwrap')) setQueueOpen(false)
    const queued = hit('[data-queue-cancel], [data-queue-merge]')
    if (queued) {
      const cancel = queued.hasAttribute('data-queue-cancel')
      const instruction = (cancel ? queued.dataset.queueCancel : queued.dataset.queueMerge) ?? ''
      try {
        await queue.run({ instruction, verb: cancel ? 'cancel' : 'merge' })
      } catch (err) {
        toast({ text: `${cancel ? 'Cancelar' : 'Juntar'}: ${errorText(err)}`, tone: 'danger' })
      }
      return
    }
    if (hit('[data-queue-send-all]')) {
      // cx-env "Enviar tudo agora": one request from everything waiting but the commands, typed now.
      const prompts = s.instructions.filter((i) => i.delivered_at === null && !i.body.trim().startsWith('/'))
      try {
        for (const later of prompts.slice(1).reverse()) await queue.run({ instruction: later.id, verb: 'merge' })
        if (prompts[0]) await queue.run({ instruction: prompts[0].id, verb: 'now' })
        setQueueOpen(false)
      } catch (err) {
        toast({ text: `Enviar agora: ${errorText(err)}`, tone: 'danger' })
      }
      return
    }
    if (hit('[data-end-session]')) return setAsk('end')
    if (hit('[data-title-edit]')) return setAsk('rename')
    if (hit('[data-pick-model]')) {
      setModelQuery('')
      setModelTab(null)
      return setAsk('model')
    }
    if (hit('[data-pick-voice]')) return setAsk('voice')
    const tab = hit('[data-model-tab]')
    if (tab) return setModelTab(tab.dataset.modelTab ?? null)
    const picked = hit('[data-model-pick]')
    if (picked) {
      setAsk(null)
      const model = picked.dataset.modelPick ?? ''
      const command = modelInstruction(jobType, model)
      if (!command) return toast({ text: 'O runtime desta sessão não troca de modelo.', tone: 'warn' })
      setWantedModel(model)
      try {
        await send(command)
        toast({ text: `${command} enviado; a sessão troca assim que estiver ociosa.`, tone: 'ok' })
      } catch (err) {
        setWantedModel(null)
        toast({ text: `Modelo não trocado: ${errorText(err)}`, tone: 'danger' })
      }
      return
    }
    const voiceOpt = hit('[data-voice-pick]')
    if (voiceOpt && !(voiceOpt as HTMLButtonElement).disabled) {
      setAsk(null)
      try {
        await speech.setTranscriber(voiceOpt.dataset.voicePick ?? null)
      } catch (err) {
        toast({ text: `Não consegui trocar o Whisper: ${errorText(err)}`, tone: 'danger' })
      }
      return
    }
    const closeCmd = hit('[data-close-dialog]') as HTMLButtonElement | null
    if (closeCmd && !closeCmd.disabled) {
      // Esc in the session's terminal; the card goes when the mod reports the dialog closed.
      closeCmd.disabled = true
      try {
        await action.run({ id: s.id, verb: 'closeDialog' })
        toast({ text: 'Fechando o diálogo no terminal…', tone: 'ok' })
      } catch (err) {
        closeCmd.disabled = false
        toast({ text: `Fechar: ${errorText(err)}`, tone: 'danger' })
      }
      return
    }
    if (hit('[data-focus]')) {
      location.hash = `#/terminal/${s.id}`
      return
    }
    if (hit('[data-more-turns]')) return setLimit((n) => Math.min(200, n + TURNS_PAGE))
    if (hit('[data-unstick]')) return setAsk('unstick')
    const copy = hit('[data-copy]')
    if (copy) {
      const ok = await copyPlain(bubbles.get(copy.dataset.copy ?? '') ?? '')
      toast({ text: ok ? 'Mensagem copiada.' : 'Não foi possível copiar.', tone: ok ? 'ok' : 'danger' })
      return
    }
    const forwarded = hit('[data-forward]')
    if (forwarded) return setAsk({ forward: forwarded.dataset.forward ?? '' })
    const row = hit('[data-subtask]')
    if (row) {
      const key = row.dataset.subtask ?? ''
      setOpenRows((now) => {
        const next = new Set(now)
        if (!next.delete(key)) next.add(key)
        return next
      })
    }
  })

  // cx-env's unstick form: Esc in the terminal, or the agent ended and resumed on the same conversation (park, then
  // resume once the run has stopped: DR351 until it has).
  const unstick = async (how: 'interrupt' | 'restart') => {
    setAsk(null)
    try {
      if (how === 'interrupt') {
        await action.run({ id: s.id, verb: 'interrupt' })
        return toast({ text: 'Esc enviado ao terminal: o agente para o turno.', tone: 'ok' })
      }
      await action.run({ id: s.id, verb: 'park' })
      for (let tries = 0; ; tries++) {
        try {
          await action.run({ id: s.id, verb: 'resume' })
          break
        } catch (err) {
          if ((err as ApiError).code !== 'DR351' || tries >= RESTART_TRIES) throw err
          await new Promise((done) => setTimeout(done, RESTART_WAIT_MS))
        }
      }
      toast({ text: 'Sessão reiniciada com --resume.', tone: 'ok' })
    } catch (err) {
      toast({ text: `Destravar: ${errorText(err)}`, tone: 'danger' })
    }
  }
  const unstickRef = useRef(unstick)
  unstickRef.current = unstick
  useEffect(() => {
    const onClick = (e: globalThis.MouseEvent) => {
      const how = (e.target as HTMLElement).closest<HTMLElement>('dialog [data-unstick-do]')?.dataset.unstickDo
      if (how === 'interrupt' || how === 'restart') void unstickRef.current(how)
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])

  const others = all.filter((o: SessionJson) => o.id !== s.id && o.state !== 'ended')
  return (
    <>
      <div className="panel-head" id="aside-head">
        {htmlOf(head)}
      </div>
      <div id="aside-strip">{htmlOf(strip)}</div>
      <div
        className="panel-body scroll"
        id="aside-body"
        ref={bodyRef}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {htmlOf(body)}
      </div>
      <div className="panel-foot" id="aside-foot">
        <div className="compose-bar" id="compose-bar" hidden={bar === ''}>
          {htmlOf(bar)}
        </div>
        <Composer s={s} builtins={jobType?.commands ?? []} send={send} fill={fill} />
      </div>
      <V2Dialog
        open={ask === 'end'}
        onClose={() => setAsk(null)}
        title="Fechar a sessão?"
        sub={title}
        note="Envia /exit ao terminal. A conversa fica guardada e a sessão pode ser reaberta."
        action="Fechar sessão"
        danger
        onSubmit={() => {
          void action
            .run({ id: s.id, verb: 'close' })
            .then(onClose)
            .catch((err: unknown) => toast({ text: `Fechar: ${errorText(err)}`, tone: 'danger' }))
        }}
      >
        {null}
      </V2Dialog>
      <V2Dialog
        open={ask === 'unstick'}
        onClose={() => setAsk(null)}
        title="Destravar o terminal"
        sub={title}
        note={
          stuck
            ? STUCK_COPY[stuck]
            : 'O painel não vê sinal de trava neste terminal; use só se ele realmente não reage.'
        }
      >
        {htmlOf(UNSTICK_ACTIONS)}
      </V2Dialog>
      <V2Dialog
        open={ask === 'rename'}
        onClose={() => setAsk(null)}
        title="Renomear terminal"
        action="Salvar"
        onSubmit={(form) => {
          const name = String(new FormData(form).get('name') ?? '').trim()
          void names.set(renamed(names.value, s.id, name)).catch((err: unknown) => {
            toast({ text: `Renomear: ${errorText(err)}`, tone: 'danger' })
          })
        }}
      >
        <div className="dlg-body">
          <input name="name" defaultValue={names.value[s.id] ?? ''} placeholder={title} maxLength={60} />
        </div>
      </V2Dialog>
      <V2Dialog
        open={ask === 'model'}
        onClose={() => setAsk(null)}
        title="Modelo da sessão"
        sub={`${title} · agora em ${modelName(wantedModel ?? s.model)}`}
      >
        <input
          className="dlg-search"
          placeholder="Buscar modelo…"
          autoComplete="off"
          spellCheck={false}
          value={modelQuery}
          onChange={(e) => setModelQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            // cx-env: Enter picks the first (or highlighted) model; arrows move the highlight.
            const opts = [...(e.currentTarget.form?.querySelectorAll<HTMLElement>('[data-model-pick]') ?? [])]
            if (opts.length === 0) return
            let i = opts.findIndex((o) => o.classList.contains('on'))
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              i = e.key === 'ArrowDown' ? (i + 1) % opts.length : (i - 1 + opts.length) % opts.length
              for (const [n, o] of opts.entries()) o.classList.toggle('on', n === i)
              opts[i].scrollIntoView({ block: 'nearest' })
            } else if (e.key === 'Enter') {
              e.preventDefault()
              opts[i === -1 ? 0 : i].click()
            }
          }}
        />
        <div className="mtabs" role="tablist" aria-label="Provedor">
          {htmlOf(models.tabs)}
        </div>
        <div className="dlg-list scroll">{htmlOf(models.list)}</div>
      </V2Dialog>
      <V2Dialog
        open={ask === 'voice'}
        onClose={() => setAsk(null)}
        title="Whisper"
        sub="Quem transcreve a próxima gravação"
      >
        <div className="dlg-list scroll">
          {htmlOf(voiceOptions(speech.status?.transcribers ?? [], speech.transcriber))}
        </div>
      </V2Dialog>
      <V2Dialog
        open={typeof ask === 'object' && ask !== null}
        onClose={() => setAsk(null)}
        title="Encaminhar mensagem"
        sub="Vira um prompt no terminal escolhido"
        action="Encaminhar"
        onSubmit={(form) => {
          const to = String(new FormData(form).get('to') ?? '')
          const text = typeof ask === 'object' && ask ? (bubbles.get(ask.forward) ?? '') : ''
          if (!to || !text) return
          void forward.send({ to, body: text }).then(
            () => toast({ text: 'Mensagem encaminhada.', tone: 'ok' }),
            (err: unknown) => toast({ text: `Encaminhar: ${errorText(err)}`, tone: 'danger' }),
          )
        }}
      >
        <div className="dlg-body">
          <select name="to">
            {others.map((o) => (
              <option key={o.id} value={o.id}>
                {v2Title(o, names.value)}
              </option>
            ))}
          </select>
        </div>
      </V2Dialog>
    </>
  )
}

export const MIC_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>'
const STOP_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>'
const SPINNER =
  '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.6"/></svg>'
export const ATTACH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.4 11.1-9.2 9.2a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.7 3.7 0 0 1 5.2 5.2l-9.2 9.2a1.8 1.8 0 0 1-2.6-2.6l8.5-8.5"/></svg>'
export const SEND_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>'

const SOURCE: Record<string, string> = { plugin: 'plugin', user: 'seu', builtin: 'claude' }

/** cx-env's `#composer` form: slash list, voice bar, attachments, attach, the field, mic and send. */
export function Composer({
  s,
  builtins,
  send,
  fill,
  clear,
  placeholder,
  reopens,
}: {
  s: SessionDetailJson
  builtins: { name: string; description: string }[]
  /** An ended session still takes a message: `send` reopens it first (the task panel's agent with no terminal open). */
  reopens?: boolean
  /** false: not sent and not an error (a busy agent held it), so the text goes back to the field without a toast. */
  send: (body: string) => Promise<unknown>
  fill: RefObject<(text: string) => void>
  /** Empties the field once a held text went out, unless something else was typed meanwhile (cx-env clearComposerAfterAsk). */
  clear?: RefObject<(sent: string) => void>
  placeholder?: string
}) {
  const toast = useToast()
  const speech = useSpeech()
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [text, setTextState] = useState(drafts.get(s.id) ?? '')
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [uploading, setUploading] = useState(0)
  const ended = s.state === 'ended' && !reopens
  const setText = (value: string) => {
    setTextState(value)
    setActive(0)
    if (value === '') drafts.delete(s.id)
    else drafts.set(s.id, value)
  }
  // "Resolver no terminal" (cx-env): the request joins the draft for the person to read, adjust and send.
  fill.current = (request: string) => {
    setText(
      text.trim() === ''
        ? request
        : `${text.trimEnd()}
${request}`,
    )
    ref.current?.focus()
  }
  if (clear)
    clear.current = (sent: string) => {
      if (text.trim() === sent) setText('')
    }
  // Every render, so a draft restored, a pick or a dictation resizes it as typing does.
  useLayoutEffect(() => {
    if (ref.current) autosize(ref.current)
  })
  // Ready to type on open, on a mouse screen only (on a phone it would pop the keyboard over the messages).
  useEffect(() => {
    if (!ended && matchMedia('(pointer: fine)').matches) ref.current?.focus({ preventScroll: true })
  }, [ended])

  // The checkout's, the member's and the plugins' commands (read at the agent's start), then the runtime's own.
  const commands = [...(s.slashCommands ?? []), ...builtins.map((c) => ({ ...c, source: 'builtin' }))]
  const query = slashQuery(text)
  const matches = query === null || text === dismissed ? null : (slashMatches(commands, query) as typeof commands)
  const pick = (name: string) => setText(`/${name} `)

  const submit = async () => {
    const body = text.trim()
    if (body === '' || ended) return
    setText('')
    try {
      if ((await send(body)) === false) setText(body)
    } catch (err) {
      setText(body)
      toast({ text: `Não enviado: ${errorText(err)}`, tone: 'danger' })
    }
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches && matches.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const step = e.key === 'ArrowDown' ? 1 : -1
        setActive((at) => (at + step + matches.length) % matches.length)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(matches[Math.min(active, matches.length - 1)].name)
        return
      }
    }
    if (e.key === 'Escape' && matches) {
      e.preventDefault()
      e.stopPropagation()
      setDismissed(text)
      return
    }
    // As cx-env: Enter sends, Shift+Enter breaks the line. A touch keyboard has no Shift, so there Enter stays a line
    // break and the send button sends; Ctrl/Cmd+Enter sends everywhere. Never during IME composition.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      if (e.ctrlKey || e.metaKey || !matchMedia('(pointer: coarse) and (hover: none)').matches) {
        e.preventDefault()
        void submit()
      }
    }
  }

  const attach = async (files: File[]) => {
    if (files.length === 0) return
    setUploading((n) => n + files.length)
    const lines: string[] = []
    for (const file of files) {
      try {
        lines.push(attachmentLine(s.id, await uploadSessionFile(s.id, file)))
      } catch (err) {
        toast({ text: `${file.name || 'Arquivo'} não anexado: ${errorText(err)}`, tone: 'danger' })
      } finally {
        setUploading((n) => n - 1)
      }
    }
    if (lines.length === 0) return
    const draft = drafts.get(s.id) ?? ''
    setText(draft.trim() === '' ? lines.join('\n') : `${draft.replace(/\s+$/, '')}\n${lines.join('\n')}`)
  }

  const insertDictation = (sessionId: string, dictated: string) => {
    const join = (draft: string) => (draft.trim() === '' ? dictated : `${draft.replace(/\s+$/, '')}\n\n${dictated}`)
    if (sessionId !== s.id) {
      drafts.set(sessionId, join(drafts.get(sessionId) ?? ''))
      return
    }
    setText(join(text))
    requestAnimationFrame(() => ref.current?.focus())
  }
  const voice = useVoice({ target: s.id, polishReady: speech.status?.polish.ready ?? false, onText: insertDictation })
  const phase = voice.state.phase
  const recording = phase === 'recording'
  const busy = phase === 'transcribing' || phase === 'polishing'
  const onMic = () => {
    if (recording) return voice.stop()
    const stt = speech.status?.transcribe
    if (stt && !stt.ready) {
      toast({ text: `Ditado sem transcritor: ${stt.reason ?? 'nenhum provedor'}.`, tone: 'warn' })
      return
    }
    void voice.start()
  }

  return (
    <form
      className="composer"
      id="composer"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onPaste={(e) => {
        const files = e.clipboardData?.files
        if (files && files.length > 0) {
          e.preventDefault()
          void attach([...files])
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return
        e.preventDefault()
        void attach([...e.dataTransfer.files])
      }}
    >
      <div className="suggest scroll" id="suggest" role="listbox" hidden={matches === null}>
        {matches === null ? null : matches.length === 0 ? (
          <div className="none">Nenhum comando com esse nome.</div>
        ) : (
          matches.map((c, i) => (
            // Picked on mousedown so the field keeps focus; the keyboard picks through the field (arrows, Enter).
            <div
              key={c.name}
              className={`opt${i === active ? ' on' : ''}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              data-pick={c.name}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(c.name)
              }}
            >
              <span className="n">
                /{c.name}
                <span className="src">{SOURCE[c.source] ?? 'projeto'}</span>
              </span>
              <span className="d">{c.description ?? ''}</span>
            </div>
          ))
        )}
      </div>
      <div
        className={`voicebar${phase === 'error' ? ' err' : ''}${recording && voice.state.silent ? ' vsilent' : ''}`}
        id="voicebar"
        role="status"
        aria-live="polite"
        hidden={phase === 'idle'}
      >
        {recording ? (
          <div className="vrow">
            <span className="vdot" />
            <span className="vwavebox">
              <span className="vwarn">Não estou ouvindo nada — confira o microfone</span>
            </span>
            <span className="vclock">{`${Math.floor(voice.state.seconds / 60)}:${String(Math.floor(voice.state.seconds % 60)).padStart(2, '0')}`}</span>
            <button
              type="button"
              className="vicon"
              aria-label="Cancelar gravação"
              title="Cancelar gravação"
              onClick={voice.cancel}
            >
              {svgOf(V2_ICONS.close)}
            </button>
          </div>
        ) : busy ? (
          <div className="vstate">
            <span className="vbars" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
              <i />
            </span>
            <span className="vtxt">{phase === 'transcribing' ? 'Transcrevendo o áudio…' : 'Polindo o texto…'}</span>
          </div>
        ) : phase === 'error' ? (
          <div className="vstate">
            <span className="vtxt">{voice.state.error}</span>
            {voice.state.raw ? (
              <button type="button" className="primary" onClick={voice.takeRaw}>
                Usar a transcrição crua
              </button>
            ) : null}
            {voice.canRetry ? (
              <button type="button" onClick={voice.retry}>
                Tentar de novo
              </button>
            ) : null}
            <button type="button" onClick={voice.discard}>
              Descartar
            </button>
          </div>
        ) : null}
      </div>
      <div className="attach" id="attach" hidden={uploading === 0}>
        {uploading > 0 ? <span className="dim">{`Anexando ${uploading}…`}</span> : null}
      </div>
      <button
        type="button"
        id="composer-attach"
        className="attachbtn"
        aria-label="Anexar arquivo"
        title="Anexar arquivo (ou cole / arraste aqui)"
        disabled={ended}
        onClick={() => fileRef.current?.click()}
      >
        {svgOf(ATTACH_ICON)}
      </button>
      <input
        ref={fileRef}
        type="file"
        id="composer-file"
        multiple
        hidden
        onChange={(e) => {
          void attach([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
      <textarea
        ref={ref}
        id="composer-text"
        className="scroll"
        rows={1}
        placeholder={ended ? 'Terminal offline' : (placeholder ?? 'Envie textos e comandos')}
        autoComplete="off"
        disabled={ended}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        id="composer-mic"
        className={`micbtn${recording ? ' rec' : ''}${busy ? ' busy' : ''}`}
        aria-label={recording ? 'Parar gravação' : 'Gravar áudio'}
        title={recording ? 'Parar gravação' : 'Gravar áudio (toque para começar e de novo para parar)'}
        disabled={phase === 'idle' && ended}
        onClick={onMic}
      >
        {svgOf(recording ? STOP_ICON : busy ? SPINNER : MIC_ICON)}
      </button>
      <button type="submit" id="composer-send" aria-label="Enviar" disabled={ended}>
        {svgOf(SEND_ICON)}
      </button>
    </form>
  )
}
