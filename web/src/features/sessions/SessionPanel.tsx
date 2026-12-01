import { type KeyboardEvent, useId, useRef, useState } from 'react'
import type { SessionDetailJson, SessionJobTypeJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useInstructSession,
  useSession,
  useSessionAction,
  useSessionJobTypes,
  useSessions,
  useSpeech,
} from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Bubble,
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
  Text,
  Thread,
  Time,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { ModelDialog } from './ModelDialog.tsx'
import {
  currentModel,
  cwdTail,
  lastReportText,
  modelInstruction,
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
        <EmptyState title="Session not found." icon="square-terminal">
          It is not a session of this project.
        </EmptyState>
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

  const act = async (verb: 'close' | 'resume') => {
    try {
      await action.run({ id: s.id, verb })
      toast({ text: verb === 'close' ? 'Session closed.' : 'Session resumes on its machine.', tone: 'ok' })
    } catch (err) {
      toast({ text: errorText(err), tone: 'danger' })
    }
  }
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
            {sessionTitle(s)} <Badge tone={state.tone}>{state.label}</Badge>
          </>
        }
        meta={<Mono>{s.cwd}</Mono>}
      />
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
        {s.state === 'parked' ? (
          <Button size="sm" icon="play" disabled={action.pending} onClick={() => act('resume')}>
            Resume
          </Button>
        ) : null}
        {s.state !== 'ended' ? (
          <Button
            size="sm"
            variant="danger"
            icon="square"
            confirm="Close: stops its run"
            disabled={action.pending}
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

const VIA: Record<string, string> = { hook: 'delivered at the end of a turn', typed: 'typed', launch: 'sent at start' }

// What was sent to the session, oldest first, and what the agent last reported. The transcript stays on the machine
// (sessions keep the hook's message, never the conversation), so the agent's side is its last report.
function Conversation({ session: s }: { session: SessionDetailJson }) {
  const report = lastReportText(s)
  const sent = [...s.instructions].reverse()
  return (
    <div className="session-thread">
      <Thread label="Instructions" empty="Nothing sent to this session yet.">
        {sent.map((i) => (
          <Bubble
            key={i.id}
            from="me"
            pending={i.delivered_at === null}
            meta={
              <>
                {i.by_run_id ? 'parent session' : 'member'}
                {i.kind === 'answer' ? ' · answer' : ''} · <Time at={i.created_at} /> ·{' '}
                {i.delivered_via ? (VIA[i.delivered_via] ?? i.delivered_via) : 'waiting'}
              </>
            }
          >
            {i.body}
          </Bubble>
        ))}
        {report ? <Bubble from="system">{`${stateOf(s.state).label}: ${report}`}</Bubble> : null}
      </Thread>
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

  if (ended) return <Text muted>This session has ended; open a new one to go on.</Text>
  return (
    <div className="session-composer">
      <ComposerShell
        inputRef={inputRef}
        status={<VoiceBar voice={voice} />}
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
