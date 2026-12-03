import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import type { SessionDetailJson, SessionJobTypeJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  type SessionVerb,
  uploadSessionFile,
  useInstructionAction,
  useInstructSession,
  useMemberPref,
  useSession,
  useSessionAction,
  useSessionJobTypes,
  useSessions,
  useSpeech,
} from '../../data/resources.ts'
import { formatTokens, formatUsd, shortId } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
  ComboList,
  ComposerShell,
  comboOptionId,
  EmptyState,
  IconButton,
  KeyValues,
  Loading,
  Mono,
  Section,
  SessionThread,
  Text,
  Time,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { ModelDialog } from './ModelDialog.tsx'
import {
  attachmentLine,
  currentModel,
  cwdTail,
  lastReportText,
  modelInstruction,
  type SessionNames,
  sessionTitle,
  slashMatches,
  slashQuery,
  stateOf,
} from './sessions.ts'
import { useVoice } from './useVoice.ts'
import { VoiceBar } from './VoiceBar.tsx'
import './sessions.css'

// Drafts per session for this page load (cx-env keeps a draft per session): switching sessions keeps what was typed.
const drafts = new Map<string, string>()

const DONE: Record<SessionVerb, string> = {
  close: 'Session closed.',
  resume: 'Session resumes on its machine.',
  interrupt: 'Esc pressed in its terminal: the agent stops its turn.',
  park: 'Session parked; its conversation stays on the machine.',
  reopen: 'Session reopens on its machine.',
  again: 'A fresh session opens with the same inputs.',
}

const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}

// One session beside the list (cx-env `terminalPanel`): its state, what it last reported, the instructions sent to it
// as a thread, and the composer that sends the next one (`devrounds session send`). Close and resume are the CLI's.
export function SessionPanel({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const jobTypes = useSessionJobTypes()
  const s = session.data
  const jobType = jobTypes.data?.jobTypes.find((t) => t.key === s?.jobType)
  return (
    <Loading data={session.data} error={session.error?.code === 'DR201' ? null : session.error}>
      {s ? (
        <SessionView session={s} jobType={jobType} />
      ) : (
        <EmptyState
          kind="error"
          size="section"
          art="terminal"
          title="Terminal não encontrado"
          text="Ele foi fechado ou é de outro projeto."
          action={{ label: 'Ver terminais', href: '#terminals' }}
        />
      )}
    </Loading>
  )
}

function SessionView({ session: s, jobType }: { session: SessionDetailJson; jobType: SessionJobTypeJson | undefined }) {
  const state = stateOf(s.state)
  const report = lastReportText(s)
  const sessions = useSessions()
  const children = (sessions.data?.sessions ?? []).filter((c) => c.parent === s.id)
  const action = useSessionAction()
  const toast = useToast()
  const [picking, setPicking] = useState(false)
  const instruct = useInstructSession(s.id)
  const model = currentModel(s, jobType)

  const names = useMemberPref<SessionNames>('sessions.names', {}).value
  const [restarting, setRestarting] = useState(false)

  const act = async (verb: SessionVerb) => {
    try {
      const opened = (await action.run({ id: s.id, verb })) as { id?: string } | undefined
      toast({ text: DONE[verb], tone: 'ok' })
      // A fresh session is a new card: show it.
      if (verb === 'again' && opened?.id) location.hash = `#/sessions/${opened.id}`
    } catch (err) {
      toast({ text: errorText(err), tone: 'danger' })
    }
  }
  // Restart (cx-env "Reiniciar"): park, which stops the run and keeps the conversation, then resume once that stop has
  // landed; the server refuses the resume (DR351) while the parked run is still stopping.
  const restart = async () => {
    setRestarting(true)
    try {
      await action.run({ id: s.id, verb: 'park' })
      for (let attempt = 0; ; attempt++) {
        await new Promise((done) => setTimeout(done, 1000))
        try {
          await action.run({ id: s.id, verb: 'resume' })
          toast({ text: 'Session restarted on its machine.', tone: 'ok' })
          return
        } catch (err) {
          if ((err as ApiError).code !== 'DR351' || attempt >= 20) throw err
        }
      }
    } catch (err) {
      toast({ text: `Not restarted: ${errorText(err)}`, tone: 'danger' })
    } finally {
      setRestarting(false)
    }
  }
  const live = s.state !== 'ended' && s.state !== 'parked' && s.run.state === 'running'
  const busy = action.pending || restarting
  const pickModel = async (id: string) => {
    const body = modelInstruction(jobType, id)
    if (!body) return
    try {
      await instruct.send({ kind: 'prompt', body })
      toast({ text: `${body} sent; the agent switches when it is idle.`, tone: 'ok' })
    } catch (err) {
      toast({ text: `Model not switched: ${errorText(err)}`, tone: 'danger' })
    }
  }

  return (
    <div className="session-panel">
      <Section
        title={
          <>
            {sessionTitle(s, names)} <Badge tone={state.tone}>{state.label}</Badge>
          </>
        }
        meta={
          <>
            {s.taskTitle ? <Text as="span">{s.taskTitle} · </Text> : null}
            <Mono>{s.cwd}</Mono>
          </>
        }
      />
      <div className="session-chips">
        {s.taskState ? <Badge>{`task ${s.taskState.replace('_', ' ')}`}</Badge> : null}
        {s.progress ? (
          <Badge tone={s.progress.done === s.progress.total ? 'ok' : 'info'}>
            {`${s.progress.done}/${s.progress.total} criteria`}
          </Badge>
        ) : null}
        {s.costUsd !== null ? (
          <Badge title="What this session's runs reported spending">{`${formatUsd(s.costUsd)} · ${formatTokens(s.tokens)} tokens`}</Badge>
        ) : null}
        {s.pullRequest ? (
          <a href={`#/pulls/${encodeURIComponent(s.pullRequest.id)}`}>
            <Badge tone={s.pullRequest.state === 'merged' ? 'ok' : s.pullRequest.draft ? 'neutral' : 'info'}>
              {`#${s.pullRequest.number} ${s.pullRequest.state}${s.pullRequest.ci ? ` · CI ${s.pullRequest.ci}` : ''}`}
            </Badge>
          </a>
        ) : null}
      </div>
      <Toolbar label="Session actions">
        {s.state !== 'ended' && s.state !== 'parked' ? (
          <Button
            size="sm"
            icon="terminal"
            onClick={() => {
              location.hash = `#/terminal/${s.id}`
            }}
          >
            Terminal
          </Button>
        ) : null}
        <Button
          size="sm"
          icon="layers"
          disabled={s.state === 'ended' || !jobType?.modelCommand}
          title="Change the model"
          aria-label={`Model: ${model ?? 'runtime default'}. Change the model`}
          onClick={() => setPicking(true)}
        >
          {model ?? 'Model'}
        </Button>
        {live ? (
          <Button
            size="sm"
            icon="square"
            title="Press Esc in its terminal: the agent stops its turn and waits"
            disabled={busy}
            onClick={() => act('interrupt')}
          >
            Interrupt
          </Button>
        ) : null}
        {live ? (
          <Button
            size="sm"
            icon="rotate-cw"
            title="Park and resume: a new run that continues the conversation"
            confirm="Restart: stops its run, then resumes"
            disabled={busy}
            onClick={restart}
          >
            Restart
          </Button>
        ) : null}
        {s.state !== 'ended' && s.state !== 'parked' ? (
          <Button
            size="sm"
            icon="pause"
            title="Stop its run and keep the conversation; an instruction resumes it"
            disabled={busy}
            onClick={() => act('park')}
          >
            Park
          </Button>
        ) : null}
        {s.state === 'parked' ? (
          <Button size="sm" icon="play" disabled={busy} onClick={() => act('resume')}>
            Resume
          </Button>
        ) : null}
        {s.state === 'ended' ? (
          <Button size="sm" icon="play" disabled={busy} onClick={() => act('reopen')}>
            Reopen
          </Button>
        ) : null}
        <Button
          size="sm"
          icon="plus"
          title="Open a fresh session with the same job type, directory, task and inputs"
          disabled={busy}
          onClick={() => act('again')}
        >
          Open again
        </Button>
        {s.state !== 'ended' ? (
          <Button
            size="sm"
            variant="danger"
            icon="square"
            confirm="Close: stops its run"
            disabled={busy}
            onClick={() => act('close')}
          >
            Close
          </Button>
        ) : null}
      </Toolbar>
      {s.state === 'question' ? (
        <Banner tone="warn">
          <strong>The agent asks:</strong> {report ?? 'a question in its terminal.'} Your reply is typed as an answer.
        </Banner>
      ) : null}
      {s.state === 'stalled' ? (
        <Banner tone="danger">
          No hook since its run started: the agent is stuck before it came up, likely on a question in its terminal.
          Attach with <Mono>{`devrounds session attach ${s.id} --tab`}</Mono> to see it.
        </Banner>
      ) : null}
      <KeyValues
        label="Session"
        items={[
          { key: 'job', label: 'Job type', value: <Mono>{s.jobType}</Mono> },
          { key: 'task', label: 'Task', value: s.task ? <a href={`#/board/${s.task}`}>{s.task}</a> : '' },
          {
            key: 'run',
            label: 'Run',
            value: (
              <a href={`#/runs/${s.run.id}`}>
                <Mono>{shortId(s.run.id)}</Mono> <Badge tone={runTone(s.run.state)}>{s.run.state}</Badge>
              </a>
            ),
          },
          { key: 'machine', label: 'Machine', value: s.run.machine ?? '' },
          {
            key: 'report',
            label: 'Last report',
            value: report ? (
              <>
                {report} · <Time at={(s.lastReport as { at?: string } | null)?.at ?? s.stateAt} />
              </>
            ) : (
              ''
            ),
          },
          { key: 'waiting', label: 'Waiting', value: s.pending > 0 ? `${s.pending} not delivered` : 'none' },
          {
            key: 'parent',
            label: 'Parent',
            value: s.parent ? (
              <a href={`#/sessions/${s.parent}`}>
                <Mono>{shortId(s.parent)}</Mono>
              </a>
            ) : (
              ''
            ),
          },
          {
            key: 'children',
            label: 'Children',
            value:
              children.length > 0 ? (
                <span className="session-links">
                  {children.map((c) => (
                    <a key={c.id} href={`#/sessions/${c.id}`}>
                      {cwdTail(c.cwd)} <Badge tone={stateOf(c.state).tone}>{stateOf(c.state).label}</Badge>
                    </a>
                  ))}
                </span>
              ) : (
                ''
              ),
          },
          { key: 'opened', label: 'Opened', value: <Time at={s.createdAt} /> },
        ]}
      />
      <Conversation session={s} />
      <Composer session={s} jobType={jobType} send={instruct.send} />
      <ModelDialog
        open={picking}
        onClose={() => setPicking(false)}
        jobType={jobType}
        current={model}
        subtitle={`${sessionTitle(s)} · now ${model ?? 'the runtime default'}; the switch is typed when the agent is idle`}
        onPick={pickModel}
      />
    </div>
  )
}

// What was sent to the session and what the agent last reported (ui/patterns/SessionThread, shared with the work board).
// A waiting instruction carries the composer's queue (cx-env X / Juntar / Enviar agora): cancel it, merge it into the
// one queued before it, or type it now instead of at the end of the agent's turn.
function Conversation({ session: s }: { session: SessionDetailJson }) {
  const report = lastReportText(s)
  const queue = useInstructionAction(s.id)
  const toast = useToast()
  const waiting = s.instructions.filter((i) => i.delivered_at === null)
  // Newest first: the oldest waiting one has nothing queued before it to merge into.
  const oldest = waiting.at(-1)?.id
  const live = s.state !== 'ended' && s.state !== 'parked' && s.run.state === 'running'
  const run = async (i: { id: string }, verb: 'cancel' | 'merge' | 'now') => {
    try {
      await queue.run({ instruction: i.id, verb })
    } catch (err) {
      toast({ text: errorText(err), tone: 'danger' })
    }
  }
  return (
    <div className="session-thread">
      <SessionThread
        instructions={s.instructions}
        report={report ? `${stateOf(s.state).label}: ${report}` : null}
        waitingActions={(i) => (
          <>
            {live && !i.body.startsWith('/') ? (
              <Button size="sm" icon="arrow-up" disabled={queue.pending} onClick={() => run(i, 'now')}>
                Send now
              </Button>
            ) : null}
            {i.id !== oldest ? (
              <Button
                size="sm"
                icon="layers"
                title="Join it to the instruction queued before it"
                disabled={queue.pending}
                onClick={() => run(i, 'merge')}
              >
                Merge
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" icon="x" disabled={queue.pending} onClick={() => run(i, 'cancel')}>
              Cancel
            </Button>
          </>
        )}
      />
    </div>
  )
}

/**
 * The composer: a prompt, or an answer while the agent asks a question. Typing `/` opens the slash list of the
 * runtime's commands, filtered as you type (prefix first, cx-env src/ui/commands.ts); ArrowUp/Down move, Enter or Tab
 * puts the command in the box, Esc closes the list. The sent text clears at once and comes back if the server refuses.
 */
function Composer({
  session: s,
  jobType,
  send,
}: {
  session: SessionDetailJson
  jobType: SessionJobTypeJson | undefined
  send: (input: { kind: 'prompt' | 'answer'; body: string }) => Promise<unknown>
}) {
  const listId = useId()
  const toast = useToast()
  const speech = useSpeech()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [text, setTextState] = useState(drafts.get(s.id) ?? '')
  const [active, setActive] = useState(0)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const setText = (value: string) => {
    setTextState(value)
    setActive(0)
    if (value === '') drafts.delete(s.id)
    else drafts.set(s.id, value)
  }
  const query = slashQuery(text)
  const matches = query === null || text === dismissed ? [] : slashMatches(jobType?.commands ?? [], query)
  const listOpen = matches.length > 0
  const pick = (name: string) => setText(`/${name} `)
  const kind = s.state === 'question' ? 'answer' : 'prompt'
  const ended = s.state === 'ended'

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!listOpen) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((at) => (at + step + matches.length) % matches.length)
    } else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault()
      pick(matches[Math.min(active, matches.length - 1)].name)
    } else if (event.key === 'Escape') {
      // The list closes; the Esc stops here so the panel under it stays open.
      event.preventDefault()
      event.stopPropagation()
      setDismissed(text)
    }
  }

  const submit = async () => {
    const body = text.trim()
    if (body === '') return
    setText('')
    try {
      await send({ kind, body })
    } catch (err) {
      setText(body)
      toast({ text: `Not sent: ${errorText(err)}`, tone: 'danger' })
    }
  }

  // A dictated note is appended to the draft it was recorded for (a blank line apart, as cx-env does) and the field is
  // focused for review: it is never sent from here.
  const insertDictation = (sessionId: string, dictated: string) => {
    const join = (draft: string) => (draft.trim() === '' ? dictated : `${draft.replace(/\s+$/, '')}\n\n${dictated}`)
    if (sessionId !== s.id) {
      drafts.set(sessionId, join(drafts.get(sessionId) ?? ''))
      return
    }
    setText(join(text))
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
  }
  // Attached files (cx-env uploads: picker, paste, drop) are stored on the control plane first; the draft then names
  // each one with the command the agent runs to fetch it on its machine, so the person sees and sends it with the text.
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(0)
  const attach = async (files: File[]) => {
    if (files.length === 0) return
    setUploading((n) => n + files.length)
    const lines: string[] = []
    for (const file of files) {
      try {
        lines.push(attachmentLine(s.id, await uploadSessionFile(s.id, file)))
      } catch (err) {
        toast({ text: `${file.name || 'File'} not attached: ${errorText(err)}`, tone: 'danger' })
      } finally {
        setUploading((n) => n - 1)
      }
    }
    if (lines.length === 0) return
    const draft = drafts.get(s.id) ?? ''
    setText(draft.trim() === '' ? lines.join('\n') : `${draft.replace(/\s+$/, '')}\n${lines.join('\n')}`)
  }
  // Paste and drop land on the composer as a whole (the picker button is the keyboard path). Native listeners on the
  // box, so the box stays a plain container for assistive tech; `attachNow` keeps them on the current draft.
  const zoneRef = useRef<HTMLDivElement>(null)
  const attachNow = useRef(attach)
  attachNow.current = attach
  useEffect(() => {
    const zone = zoneRef.current
    if (!zone || ended) return
    const take = (event: Event, files: FileList | undefined) => {
      if (!files || files.length === 0) return
      event.preventDefault()
      void attachNow.current([...files])
    }
    const onPaste = (event: ClipboardEvent) => take(event, event.clipboardData?.files)
    const onDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    const onDrop = (event: DragEvent) => take(event, event.dataTransfer?.files)
    zone.addEventListener('paste', onPaste)
    zone.addEventListener('dragover', onDragOver)
    zone.addEventListener('drop', onDrop)
    return () => {
      zone.removeEventListener('paste', onPaste)
      zone.removeEventListener('dragover', onDragOver)
      zone.removeEventListener('drop', onDrop)
    }
  }, [ended])

  const voice = useVoice({ target: s.id, polishReady: speech.status?.polish.ready ?? false, onText: insertDictation })
  const recording = voice.state.phase === 'recording'
  const busy = voice.state.phase === 'transcribing' || voice.state.phase === 'polishing'
  const onMic = () => {
    if (recording) return voice.stop()
    const stt = speech.status?.transcribe
    if (stt && !stt.ready) {
      toast({ text: `Voice input is not configured: ${stt.reason ?? 'no transcription provider'}.`, tone: 'warn' })
      return
    }
    void voice.start()
  }

  if (ended) return <Text muted>This session has ended; reopen it or open it again to go on.</Text>
  return (
    <div ref={zoneRef} className="session-composer">
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          void attach([...(event.target.files ?? [])])
          event.target.value = ''
        }}
      />
      <ComposerShell
        inputRef={inputRef}
        onAttach={() => fileRef.current?.click()}
        status={
          <>
            {uploading > 0 ? (
              <Text small muted>
                {`Attaching ${uploading} ${uploading === 1 ? 'file' : 'files'}…`}
              </Text>
            ) : null}
            <VoiceBar voice={voice} />
          </>
        }
        tools={
          <IconButton
            icon={recording ? 'square' : 'mic'}
            label={recording ? 'Stop recording' : 'Dictate'}
            className={recording ? 'session-mic--live' : undefined}
            aria-pressed={recording}
            disabled={busy}
            onClick={onMic}
          />
        }
        label={kind === 'answer' ? 'Answer' : 'Instruction'}
        value={text}
        onChange={setText}
        onSend={submit}
        onKeyDown={onKeyDown}
        placeholder={
          kind === 'answer'
            ? 'Answer the question (typed as keys)'
            : s.state === 'parked'
              ? 'Instruction (resumes the session)'
              : 'Instruction, or / for commands'
        }
        listbox={listOpen ? { id: listId, active: comboOptionId(listId, active) } : undefined}
        suggestions={
          listOpen ? (
            <ComboList
              id={listId}
              label="Commands"
              items={matches.map((c) => ({ value: c.name, label: `/${c.name}`, hint: c.description }))}
              active={Math.min(active, matches.length - 1)}
              onActive={setActive}
              onSelect={pick}
            />
          ) : undefined
        }
      />
      <Text small muted>
        {s.state === 'working'
          ? 'The agent is working: a prompt goes out when its turn ends, a command when it is idle.'
          : kind === 'answer'
            ? 'Enter sends the answer to the question in front of the agent.'
            : 'Enter sends; Shift+Enter breaks the line.'}
      </Text>
    </div>
  )
}
