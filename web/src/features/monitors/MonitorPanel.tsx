import { useState } from 'react'
import { usePatrolActions, usePatrolCompile, usePatrolLevel, usePatrolReview } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import { runTone, taskTone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
  ErrorBox,
  Field,
  Loading,
  Mono,
  Section,
  Segmented,
  Stack,
  Table,
  Text,
  Textarea,
  useToast,
} from '../../ui/index.ts'
import { useCompilerSettings } from './MonitorsPage.tsx'
import { armFlows, changeRequest, flowsChanged, hashWithCompile, LEVEL_TEXT, LEVELS, sweepCounts } from './monitors.ts'
import { PatrolSheet } from './PatrolSheet.tsx'

/**
 * One patrol beside the list (`patrol show`): its latest version as a person confirms it, pause and resume, the level
 * in one click, a change by text, and its last runs, findings with their pull requests, and versions.
 */
export function MonitorPanel({ patrol }: { patrol: string }) {
  const review = usePatrolReview(patrol)
  const actions = usePatrolActions()
  const level = usePatrolLevel()
  const toast = useToast()
  const r = review.data
  const armed = r?.armedVersion !== null && r?.armedVersion !== undefined
  // The latest version is not the one that runs: it waits for a person to read and arm it.
  const pending = r !== null && r.armedVersion !== r.version
  // A flow set after the arm: the pinned versions no longer run (DR330) until a person arms the latest ones.
  const changed = r ? flowsChanged(r) : false
  const flows = r ? armFlows(r.flows) : null
  const arm = () => {
    if (!r || !flows) return
    actions.arm({ patrol: r.key, version: r.version, sha: r.sha, ...flows }).then(
      () => toast({ text: `${r.key} armed at version ${r.version}.`, tone: 'ok' }),
      () => {},
    )
  }
  return (
    <Loading data={r} error={review.error}>
      {r ? (
        <Stack>
          <Section
            title={r.document.title}
            meta={
              <>
                <Mono muted>{r.key}</Mono>
                {armed ? ` · version ${r.armedVersion} armed ${when(r.armedAt)}` : ' · not armed'}
                {armed && r.schedule?.enabled
                  ? ` · next run ${when(r.schedule.nextDueAt)} (${r.schedule.timeZone})`
                  : ''}
                {r.task ? (
                  <>
                    {' · runs on '}
                    <a href={`#/board/${encodeURIComponent(r.task)}`}>{r.task}</a>
                  </>
                ) : null}
              </>
            }
            actions={
              armed ? (
                <>
                  <Button
                    size="sm"
                    icon="play"
                    disabled={actions.pending}
                    onClick={() =>
                      actions.runNow(r.key).then(
                        () => toast({ text: `A sweep of ${r.key} started.`, tone: 'ok' }),
                        () => {},
                      )
                    }
                  >
                    Run now
                  </Button>
                  <Button
                    size="sm"
                    icon="pause"
                    disabled={actions.pending}
                    onClick={() =>
                      actions.disarm(r.key).then(
                        () => toast({ text: `${r.key} paused.`, tone: 'ok' }),
                        () => {},
                      )
                    }
                  >
                    Pause
                  </Button>
                </>
              ) : null
            }
          >
            <ErrorBox error={actions.error ?? level.error} />
          </Section>

          <Section title="Permission level" meta={LEVEL_TEXT[r.document.level]}>
            <Segmented
              label="Permission level"
              value={r.document.level}
              options={LEVELS.map((l) => ({ value: l, label: l }))}
              onChange={(next) => {
                if (next === r.document.level || level.pending) return
                // Re-armed at once only when the version and flows on screen are the ones running; otherwise the
                // new version joins what already waits for a person.
                const rearm = armed && !pending && !changed ? flows : null
                level.setLevel({ document: r.document, level: next, rearm }).then(
                  (stored) =>
                    toast({
                      text: rearm
                        ? `${r.key} runs at ${next} (version ${stored.version}).`
                        : `Version ${stored.version} at ${next} waits for you to arm it.`,
                      tone: 'ok',
                    }),
                  () => {},
                )
              }}
            />
          </Section>

          <Section
            title={`Version ${r.version}`}
            meta={`Stored ${when(r.createdAt)}`}
            actions={
              pending || changed ? (
                <Button
                  size="sm"
                  variant="primary"
                  icon="shield-check"
                  disabled={actions.pending || flows === null}
                  onClick={arm}
                >
                  Arm version {r.version}
                </Button>
              ) : (
                <Badge tone="ok">armed</Badge>
              )
            }
          >
            {pending ? (
              <Banner tone="warn">
                {armed
                  ? `Version ${r.armedVersion} runs. Read version ${r.version} below; it runs once you arm it.`
                  : 'Nothing runs. Read the version below; it runs once you arm it.'}
              </Banner>
            ) : null}
            {changed ? (
              <Banner tone="warn">
                A flow changed since version {r.armedVersion} was armed, so its runs are refused. Read the flow versions
                below; arming again pins them.
              </Banner>
            ) : null}
            {flows === null ? (
              <Banner tone="danger">A flow of this patrol does not exist, so it cannot be armed.</Banner>
            ) : null}
            <PatrolSheet review={r} />
          </Section>

          <ChangeByText patrol={r.key} />

          <Section title="Last runs" meta={r.sweeps.length === 0 ? 'No sweep yet.' : undefined}>
            {r.sweeps.length > 0 ? (
              <Table>
                <thead>
                  <tr>
                    <th>Started</th>
                    <th>State</th>
                    <th>What it did</th>
                  </tr>
                </thead>
                <tbody>
                  {r.sweeps.map((s) => (
                    <tr key={s.flowRun}>
                      <td>
                        <a
                          href={`#/flows?${new URLSearchParams({ flow: r.resolved.flow, mode: 'observe', run: s.flowRun })}`}
                        >
                          {when(s.startedAt)}
                        </a>
                      </td>
                      <td>
                        <Badge tone={runTone(s.state)}>{s.outcome ?? s.state}</Badge>
                      </td>
                      <td>{sweepCounts(s.data)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            ) : null}
          </Section>

          <Section title="Findings" meta={r.findings.length === 0 ? 'None opened in the last runs.' : undefined}>
            {r.findings.length > 0 ? (
              <Stack gap="xs" as="ul">
                {r.findings.map((f) => (
                  <li key={f.task} className="monitors-finding">
                    <a href={`#/board/${encodeURIComponent(f.task)}`}>
                      <Mono>{f.task}</Mono>
                    </a>{' '}
                    <Badge tone={taskTone(f.state)}>{f.state}</Badge> {f.title}
                    {f.pullRequests.map((p) => (
                      <span key={`${p.repo}#${p.number}`}>
                        {' '}
                        <Badge tone={p.state === 'merged' ? 'ok' : p.state === 'open' ? 'info' : 'idle'}>
                          {p.repo}#{p.number} {p.state}
                        </Badge>
                      </span>
                    ))}
                  </li>
                ))}
              </Stack>
            ) : null}
          </Section>

          <Section title="Versions">
            <Stack gap="xs" as="ul">
              {r.versions.map((v) => (
                <li key={v.version}>
                  <Text small>
                    <Mono>v{v.version}</Mono>
                    {v.version === r.armedVersion ? ' (armed)' : ''} · {when(v.createdAt)} ·{' '}
                    {v.request ?? 'from a file'}
                  </Text>
                </li>
              ))}
            </Stack>
          </Section>
        </Stack>
      ) : null}
    </Loading>
  )
}

/** A change in words: the compiler stores a new version of this patrol, which the list shows for confirmation. */
function ChangeByText({ patrol }: { patrol: string }) {
  const [text, setText] = useState('')
  const compiler = usePatrolCompile()
  const settings = useCompilerSettings()
  const ready = settings.value.cwd.trim() !== ''
  const submit = () =>
    compiler.compile({ request: changeRequest(patrol, text), settings: settings.value }).then(
      (run) => {
        setText('')
        location.hash = hashWithCompile(location.hash, run.id)
      },
      () => {},
    )
  return (
    <Section title="Change by text">
      <Stack gap="sm">
        <Field
          label="What to change"
          hint={ready ? 'The new version shows in the list for you to confirm.' : 'Set the compiler checkout first.'}
        >
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={2}
              value={text}
              placeholder="Run at 8:00 instead, and only look at retries"
              onChange={(event) => setText(event.target.value)}
            />
          )}
        </Field>
        <ErrorBox error={compiler.error} />
        <div>
          <Button icon="pencil" disabled={!ready || text.trim() === '' || compiler.pending} onClick={submit}>
            Compile change
          </Button>
        </div>
      </Stack>
    </Section>
  )
}
