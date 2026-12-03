import { type FormEvent, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useHubRead, useHubWrite, useProviders } from '../../data/resources.ts'
import {
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  ErrorBox,
  Field,
  Icon,
  Input,
  KeyValues,
  Loading,
  Mono,
  Section,
  Select,
  Spinner,
  Stack,
  Textarea,
  Time,
  useToast,
} from '../../ui/index.ts'
import {
  dispatchHref,
  formOf,
  type IssueForm,
  issueEdits,
  issueOf,
  issueTone,
  PRIORITIES,
  parseIssueId,
  safeLink,
  statusesOf,
  type Tracker,
  type TrackerIssue,
  trackersOf,
} from './integrations.ts'
import './integrations.css'

const refusal = (err: unknown): string => {
  const e = err as ApiError
  return [e.code, e.message].filter(Boolean).join(' ')
}

// One tracker issue beside the list, read fresh through the provider's get tool (one audited call when it opens).
// When the provider has write tools, a human edits its fields, assigns it, comments on it (POST /api/hub/writes, as
// the person whose key the vault holds), and "Start task" opens its T- task on the work board.
export function IssuePanel({ issueId }: { issueId: string }) {
  const providers = useProviders()
  const wanted = parseIssueId(issueId)
  const tracker = trackersOf(providers.data?.providers ?? []).find((t) => t.provider.provider === wanted?.provider)
  const read = useHubRead<unknown>(tracker?.get ?? '', tracker && wanted ? { id: wanted.identifier } : null)
  const issue = issueOf(read.data)
  const [editing, setEditing] = useState(false)
  return (
    <Loading data={providers.data} error={providers.error}>
      {!tracker || !wanted ? (
        <EmptyState
          size="section"
          kind="offline"
          art="plug"
          title="Issue não encontrada"
          text={`Nenhuma integração de issues se chama ${wanted?.provider ?? issueId}.`}
          action={{ label: 'Ver issues', href: '#/issues' }}
        />
      ) : read.error ? (
        <ErrorBox error={read.error} />
      ) : issue === null ? (
        <Spinner label="Reading the issue..." showLabel />
      ) : (
        <Stack gap="lg">
          <Section
            title={
              <>
                <Mono>{issue.identifier}</Mono> {issue.title}
              </>
            }
            meta={`${tracker.provider.provider}${issue.team ? ` · ${issue.team}` : ''}`}
            actions={
              <>
                <Button
                  size="sm"
                  variant="primary"
                  icon="play"
                  title="Open its T- task on the work board, then start or triage it"
                  onClick={() => {
                    location.hash = dispatchHref(tracker.provider.provider, issue)
                  }}
                >
                  Start task
                </Button>
                {tracker.save && !editing ? (
                  <Button size="sm" icon="pencil" onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                ) : null}
                <Button size="sm" icon="rotate-cw" variant="ghost" disabled={read.loading} onClick={read.refresh}>
                  Refresh
                </Button>
              </>
            }
          />
          {editing && tracker.save ? (
            <EditForm
              key={issue.id}
              tracker={tracker}
              save={tracker.save}
              issue={issue}
              onDone={() => setEditing(false)}
            />
          ) : (
            <IssueFacts tracker={tracker} issue={issue} />
          )}
          {issue.description && !editing ? (
            <Section title="Description" level={3}>
              <CodeBlock>{issue.description}</CodeBlock>
            </Section>
          ) : null}
          {tracker.comment ? <CommentForm key={issue.id} tool={tracker.comment} issue={issue} /> : null}
        </Stack>
      )}
    </Loading>
  )
}

function IssueFacts({ tracker, issue }: { tracker: Tracker; issue: TrackerIssue }) {
  const { write, pending } = useHubWrite()
  const toast = useToast()
  const assign = (assignee: 'me' | 'none') =>
    tracker.save &&
    write({ tool: tracker.save, args: { id: issue.identifier, assignee } }).then(
      () => toast({ text: assignee === 'me' ? `${issue.identifier} is yours.` : 'Unassigned.', tone: 'ok' }),
      (err) => toast({ text: refusal(err), tone: 'danger' }),
    )
  return (
    <KeyValues
      label="Issue"
      items={[
        {
          key: 'state',
          label: 'State',
          value: issue.state ? (
            <Badge tone={issueTone(issue.state.type)} dot>
              {issue.state.name}
            </Badge>
          ) : (
            ''
          ),
        },
        {
          key: 'assignee',
          label: 'Assignee',
          value: (
            <span className="int-assignee">
              {issue.assignee ?? 'unassigned'}
              {tracker.save ? (
                <span className="int-assign">
                  <Button size="sm" variant="ghost" disabled={pending} onClick={() => assign('me')}>
                    Assign to me
                  </Button>
                  {issue.assignee ? (
                    <Button size="sm" variant="ghost" disabled={pending} onClick={() => assign('none')}>
                      Unassign
                    </Button>
                  ) : null}
                </span>
              ) : null}
            </span>
          ),
        },
        { key: 'priority', label: 'Priority', value: issue.priority ?? '' },
        { key: 'project', label: 'Project', value: issue.project ?? '' },
        {
          key: 'labels',
          label: 'Labels',
          value:
            issue.labels.length > 0 ? (
              <span className="int-badges">
                {issue.labels.map((label) => (
                  <Badge key={label}>{label}</Badge>
                ))}
              </span>
            ) : (
              ''
            ),
        },
        { key: 'updated', label: 'Updated', value: <Time at={issue.updatedAt} /> },
        {
          key: 'link',
          label: 'Open',
          value: safeLink(issue.url) ? (
            <a href={safeLink(issue.url) as string} target="_blank" rel="noreferrer">
              in {tracker.provider.provider} <Icon name="external-link" />
            </a>
          ) : (
            ''
          ),
        },
      ]}
    />
  )
}

// The issue's fields as a form; Save sends only what changed (issueEdits). The states come from the provider's
// statuses tool for the issue's team, read when the form opens; without it the state is typed.
function EditForm({
  tracker,
  save,
  issue,
  onDone,
}: {
  tracker: Tracker
  save: string
  issue: TrackerIssue
  onDone: () => void
}) {
  const { write, pending, error } = useHubWrite()
  const toast = useToast()
  const [form, setForm] = useState<IssueForm>(formOf(issue))
  const statuses = useHubRead<unknown>(
    tracker.statuses ?? '',
    tracker.statuses && issue.team ? { team: issue.team } : null,
  )
  const states = statusesOf(statuses.data)
  const edits = issueEdits(issue, form)
  const set = (name: keyof IssueForm) => (value: string) => setForm((f) => ({ ...f, [name]: value }))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await write({ tool: save, args: { id: issue.identifier, ...edits } })
      toast({ text: `${issue.identifier} saved.`, tone: 'ok' })
      onDone()
    } catch {
      // Shown below from `error`.
    }
  }
  const stateOptions =
    states.some((s) => s.name === form.state) || form.state === ''
      ? states
      : [{ name: form.state, type: '' }, ...states]
  return (
    <form className="int-form" onSubmit={submit}>
      <Field label="Title">
        {({ id }) => (
          <Input id={id} value={form.title} maxLength={500} onChange={(e) => set('title')(e.target.value)} />
        )}
      </Field>
      <Field label="State" hint={tracker.statuses ? undefined : "A state name of the issue's team."}>
        {({ id, describedBy }) =>
          tracker.statuses && issue.team ? (
            <Select
              id={id}
              value={form.state}
              disabled={statuses.data === null}
              onChange={(e) => set('state')(e.target.value)}
              options={stateOptions.map((s) => ({ value: s.name, label: s.name }))}
            />
          ) : (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={form.state}
              onChange={(e) => set('state')(e.target.value)}
            />
          )
        }
      </Field>
      <Field label="Priority">
        {({ id }) => (
          <Select
            id={id}
            value={form.priority}
            onChange={(e) => set('priority')(e.target.value)}
            options={[...(form.priority === '' ? [{ value: '', label: '(not set)' }] : []), ...PRIORITIES]}
          />
        )}
      </Field>
      <Field label="Description">
        {({ id }) => (
          <Textarea
            id={id}
            rows={8}
            maxLength={100_000}
            value={form.description}
            onChange={(e) => set('description')(e.target.value)}
          />
        )}
      </Field>
      {statuses.error ? <ErrorBox error={statuses.error} /> : null}
      {error ? <ErrorBox error={error} /> : null}
      <div className="int-row">
        <Button type="submit" variant="primary" icon="check" disabled={pending || Object.keys(edits).length === 0}>
          Save
        </Button>
        <Button variant="ghost" disabled={pending} onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function CommentForm({ tool, issue }: { tool: string; issue: TrackerIssue }) {
  const { write, pending, error } = useHubWrite()
  const toast = useToast()
  const [body, setBody] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await write({ tool, args: { issue: issue.identifier, body: body.trim() } })
      setBody('')
      toast({ text: `Commented on ${issue.identifier}.`, tone: 'ok' })
    } catch {
      // Shown below from `error`.
    }
  }
  return (
    <Section title="Comment" level={3}>
      <form className="int-form" onSubmit={submit}>
        <Field label="New comment" hint="Markdown; posted under the name of the person whose key DevRounds holds.">
          {({ id, describedBy }) => (
            <Textarea
              id={id}
              aria-describedby={describedBy}
              rows={3}
              maxLength={100_000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          )}
        </Field>
        {error ? <ErrorBox error={error} /> : null}
        <div className="int-row">
          <Button type="submit" icon="message-square" disabled={pending || body.trim() === ''}>
            Comment
          </Button>
        </div>
      </form>
    </Section>
  )
}
