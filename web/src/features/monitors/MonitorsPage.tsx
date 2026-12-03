import { useState } from 'react'
import {
  type CompilerSettings,
  useMachines,
  useMemberPref,
  usePatrolActions,
  usePatrolCompile,
  usePatrolMonitor,
  usePatrolReview,
  useRun,
} from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Section,
  Select,
  Spinner,
  Stack,
  Text,
  Textarea,
  useToast,
} from '../../ui/index.ts'
import {
  armFlows,
  cadenceText,
  compileStatus,
  flowsChanged,
  hashWithCompile,
  patrolState,
  spendText,
} from './monitors.ts'
import { PatrolSheet } from './PatrolSheet.tsx'
import './monitors.css'

// The compiler's checkout follows the member to every device (a member pref), so a phone compiles like the desktop.
const COMPILER_PREF = 'monitors.compiler'
// The live patrol-compiler fixture runs on queue agents (roadmap/fixtures/job-types/patrol-compiler.yaml).
const COMPILER_DEFAULTS: CompilerSettings = { cwd: '', queue: 'agents', machine: '' }

/** The compiler's settings as saved for this member, shared by the request box and a patrol's change-by-text. */
export function useCompilerSettings() {
  return useMemberPref<CompilerSettings>(COMPILER_PREF, COMPILER_DEFAULTS)
}

/**
 * Monitors (P5-T27): patrols armed in natural language. A sentence goes to the patrol compiler (an agent that stores
 * a patrol version and never arms it); the compiled version comes back as every field that drives a run, for one
 * confirmation by a person. Below, each patrol with its last run, findings, pull requests and agent spend; one opens
 * beside the list (#/monitors/<key>) to pause, change its level or change it by text.
 */
export function MonitorsPage({ filters, selected }: { filters: URLSearchParams; selected?: string }) {
  const compile = filters.get('compile')
  const monitor = usePatrolMonitor()
  const actions = usePatrolActions()
  const toast = useToast()
  const rows = monitor.data ?? []
  return (
    <Stack>
      <RequestBox />
      {compile ? <CompileCard runId={compile} /> : null}
      <ErrorBox error={actions.error} />
      <Loading data={monitor.data} error={monitor.error}>
        {rows.length === 0 ? (
          // The request box above is this screen's action: one sentence there creates the patrol.
          <EmptyState
            art="radar"
            title="Nenhuma ronda ainda"
            text="Uma ronda vigia algo para você no horário que você pedir. Descreva no campo acima o que olhar e com que frequência."
          />
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((p) => {
              const state = patrolState(p)
              return (
                <li key={p.key}>
                  <ListCard
                    href={`#/monitors/${encodeURIComponent(p.key)}`}
                    selected={p.key === selected}
                    status={{ ...state, live: p.lastSweep?.state === 'running' }}
                    title={
                      <>
                        {p.title} <Badge tone={state.tone}>{state.label}</Badge> <Badge>{p.level}</Badge>
                      </>
                    }
                    meta={
                      <>
                        <Mono muted>{p.key}</Mono> · {p.source} · {cadenceText(p.cadence)}
                        {p.lastSweep
                          ? ` · last run ${when(p.lastSweep.startedAt)} ${p.lastSweep.outcome ?? p.lastSweep.state}`
                          : ' · never ran'}
                        {` · ${p.findings} findings · ${p.pullRequests.total} PRs`}
                        {p.pullRequests.merged > 0 ? ` (${p.pullRequests.merged} merged)` : ''}
                        {` · ${spendText(p.spendUsd)}`}
                      </>
                    }
                    trailing={
                      p.armedVersion !== null ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="pause"
                          disabled={actions.pending}
                          onClick={() =>
                            actions.disarm(p.key).then(
                              () => toast({ text: `${p.key} paused.`, tone: 'ok' }),
                              () => {},
                            )
                          }
                        >
                          Pause
                        </Button>
                      ) : (
                        // Resuming is arming, which needs the version read first: the patrol opens with its sheet.
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="play"
                          onClick={() => {
                            location.hash = `#/monitors/${encodeURIComponent(p.key)}`
                          }}
                        >
                          Review and arm
                        </Button>
                      )
                    }
                  />
                </li>
              )
            })}
          </Stack>
        )}
      </Loading>
    </Stack>
  )
}

/** The sentence box: one request becomes one compile run, followed below until its version is confirmed. */
function RequestBox() {
  const [text, setText] = useState('')
  const compiler = usePatrolCompile()
  const settings = useCompilerSettings()
  const ready = settings.value.cwd.trim() !== ''
  const submit = () =>
    compiler.compile({ request: text.trim(), settings: settings.value }).then(
      (run) => {
        setText('')
        location.hash = hashWithCompile(location.hash, run.id)
      },
      () => {},
    )
  return (
    <Card>
      <Stack gap="sm">
        <Field
          label="New patrol"
          hint="Say what to watch, how often and how far it may go. You confirm what it understood before it runs."
        >
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={2}
              value={text}
              placeholder="Every morning look at yesterday's metrics and fix what got worse"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                // Ctrl/Cmd+Enter sends, Enter alone breaks the line (cx-env composer rule on touch keyboards).
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && ready && text.trim()) submit()
              }}
            />
          )}
        </Field>
        <ErrorBox error={compiler.error ?? settings.error} />
        <div className="monitors-row">
          <CompilerSettingsForm />
          <Button
            variant="primary"
            icon="workflow"
            disabled={!ready || text.trim() === '' || compiler.pending}
            onClick={submit}
          >
            Compile
          </Button>
        </div>
      </Stack>
    </Card>
  )
}

/** Where the compiler runs, folded: set once, then only its summary shows. */
function CompilerSettingsForm() {
  const saved = useCompilerSettings()
  const machines = useMachines()
  const [draft, setDraft] = useState<CompilerSettings | null>(null)
  const value = draft ?? saved.value
  const edit = (change: Partial<CompilerSettings>) => setDraft({ ...value, ...change })
  const clear = () => setDraft(null)
  const save = () => {
    // A failed save puts the saved value back (useMemberPref) and shows under the request box.
    if (draft) saved.set(draft).then(clear, clear)
  }
  return (
    <details className="monitors-settings" open={saved.value.cwd === '' || undefined}>
      <summary>
        <Text as="span" small muted>
          Compiler: {saved.value.cwd ? <Mono>{saved.value.cwd}</Mono> : 'set the checkout it reads'}
          {saved.value.queue ? ` · queue ${saved.value.queue}` : ''}
          {saved.value.machine ? ` · ${saved.value.machine}` : ''}
        </Text>
      </summary>
      <ErrorBox error={saved.error} />
      <div className="monitors-settings__fields">
        <Field label="Checkout" hint="A DevRounds checkout on the machine that runs the compiler.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={value.cwd}
              spellCheck={false}
              placeholder="C:\work\devrounds"
              onChange={(event) => edit({ cwd: event.target.value })}
              onBlur={save}
            />
          )}
        </Field>
        <Field label="Queue">
          {({ id }) => (
            <Input
              id={id}
              value={value.queue}
              spellCheck={false}
              onChange={(event) => edit({ queue: event.target.value })}
              onBlur={save}
            />
          )}
        </Field>
        <Field label="Machine">
          {({ id }) => (
            <Select
              id={id}
              value={value.machine}
              onChange={(event) => {
                const next = { ...value, machine: event.target.value }
                clear()
                saved.set(next).catch(() => {})
              }}
              options={[
                { value: '', label: 'Any machine with room' },
                ...(machines.data ?? []).map((m) => ({ value: m.name, label: m.name })),
              ]}
            />
          )}
        </Field>
      </div>
    </details>
  )
}

/** The compile run of `?compile=`: waiting, the version it stored for confirmation, or why it made none. */
function CompileCard({ runId }: { runId: string }) {
  const run = useRun(runId)
  const close = () => {
    location.hash = hashWithCompile(location.hash, null)
  }
  const status = run.data ? compileStatus(run.data) : null
  const runLink = (
    <a href={`#/runs/${runId}`}>
      <Mono>compiler run</Mono>
    </a>
  )
  if (run.error) return <ErrorBox error={run.error} />
  if (status === null) return null
  if (status.kind === 'compiled')
    return <ConfirmVersion patrol={status.patrol} version={status.version} onClose={close} />
  return (
    <Card>
      <div className="monitors-row">
        {status.kind === 'waiting' ? (
          <Stack gap="xs">
            <Spinner label="Compiling the request..." showLabel />
            <Text small muted>
              The {runLink} is <Badge tone={runTone(status.state)}>{status.state}</Badge>. Its version shows here for
              you to confirm.
            </Text>
          </Stack>
        ) : (
          <Banner tone={status.kind === 'unclear' ? 'warn' : 'danger'}>
            {status.kind === 'unclear'
              ? `The compiler made no patrol of it: ${status.reason}`
              : `The compile failed: ${status.summary}`}{' '}
            {runLink}
          </Banner>
        )}
        <Button size="sm" variant="ghost" icon="x" onClick={close}>
          Close
        </Button>
      </div>
    </Card>
  )
}

/**
 * The one confirmation: what the compiler understood, every field a run uses, and Arm with this version, its sha and
 * the sweep and act flow versions shown. A version stored after it (by the compiler again, or a level change) makes
 * the arm fail with DR329, and the screen says so instead of arming something else; a flow set after the sheet loaded
 * fails it with DR330.
 */
function ConfirmVersion({ patrol, version, onClose }: { patrol: string; version: number; onClose: () => void }) {
  const review = usePatrolReview(patrol, version)
  const actions = usePatrolActions()
  const toast = useToast()
  const r = review.data
  const armed = r?.armedVersion === version
  const latest = r?.versions[0]?.version ?? version
  const flows = r ? armFlows(r.flows) : null
  // Confirmed: the card folds to one line instead of staying open above the list (the list keeps `?compile=` while a
  // patrol is open beside it).
  if (r && armed && !flowsChanged(r)) {
    return (
      <Card>
        <div className="monitors-row">
          <Banner tone="ok">
            {r.key} runs version {r.version}. <a href={`#/monitors/${encodeURIComponent(r.key)}`}>Open it</a>.
          </Banner>
          <Button size="sm" variant="ghost" icon="x" onClick={onClose}>
            Close
          </Button>
        </div>
      </Card>
    )
  }
  return (
    <Loading data={r} error={review.error}>
      {r ? (
        <Section
          title={`Confirm patrol ${r.key}`}
          meta={`Version ${r.version}, stored ${when(r.createdAt)}. This is what the compiler understood.`}
          actions={
            <>
              <Button variant="ghost" onClick={onClose}>
                Not now
              </Button>
              <Button
                variant="primary"
                icon="shield-check"
                disabled={latest > r.version || flows === null || actions.pending}
                onClick={() =>
                  flows &&
                  actions.arm({ patrol: r.key, version: r.version, sha: r.sha, ...flows }).then(
                    () => {
                      toast({ text: `${r.key} armed at version ${r.version}.`, tone: 'ok' })
                      location.hash = `#/monitors/${encodeURIComponent(r.key)}`
                    },
                    () => {},
                  )
                }
              >
                Arm version {r.version}
              </Button>
            </>
          }
        >
          <ErrorBox error={actions.error} />
          {latest > r.version ? (
            <Banner tone="warn">
              Version {latest} was stored after this one, so this one can no longer be armed.{' '}
              <a href={`#/monitors/${encodeURIComponent(r.key)}`}>Read version {latest}</a>.
            </Banner>
          ) : null}
          {flows === null ? (
            <Banner tone="danger">A flow of this patrol does not exist, so it cannot be armed.</Banner>
          ) : null}
          <Card>
            <PatrolSheet review={r} />
          </Card>
        </Section>
      ) : null}
    </Loading>
  )
}
