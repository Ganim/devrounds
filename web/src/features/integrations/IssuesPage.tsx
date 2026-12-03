import { type FormEvent, useState } from 'react'
import { useHubRead, useHubWrite, useProviders } from '../../data/resources.ts'
import {
  Badge,
  Banner,
  Button,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Section,
  Segmented,
  Select,
  Spinner,
  Stack,
  Text,
  Textarea,
  Time,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import {
  byProject,
  issueIdOf,
  issueOf,
  issuesOf,
  issueTone,
  PRIORITIES,
  providerState,
  type Tracker,
  type TrackerIssue,
  trackersOf,
} from './integrations.ts'
import './integrations.css'

const FILTERS = ['team', 'state', 'assignee', 'query'] as const

// The issues an issue-tracking provider reaches (parity row 29), read as the signed-in member through the hub's read
// tool (POST /api/hub/reads): the same provider code, policy and audit as a run's call, with the vault value staying in
// the control plane. DevRounds's own plan is the task model; this page shows the tracker's side for the work that
// still lives there. Each read is a real call to the tracker, so the list is read on demand, never polled. A tracker
// with a save tool also takes new issues from here (POST /api/hub/writes); `?group=project` groups the list by its
// tracker project, the issues with none last.
export function IssuesPage({ filters, selected }: { filters: URLSearchParams; selected?: string }) {
  const providers = useProviders()
  const trackers = trackersOf(providers.data?.providers ?? [])
  const tracker = trackers.find((t) => t.provider.provider === filters.get('provider')) ?? trackers[0]
  const ready = tracker !== undefined && providerState(tracker.provider).tone !== 'warn' && tracker.provider.enabled
  const args: Record<string, unknown> = { limit: 50 }
  for (const name of FILTERS) {
    const value = filters.get(name)
    if (value) args[name] = value
  }
  const issues = useHubRead<unknown>(tracker?.list ?? '', ready ? args : null)
  const [creating, setCreating] = useState(false)
  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/issues${next.size > 0 ? `?${next}` : ''}`
  }
  const text = (name: string, label: string, placeholder: string) => (
    <Field label={label}>
      {({ id }) => (
        <Input
          id={id}
          key={filters.get(name) ?? ''}
          defaultValue={filters.get(name) ?? ''}
          placeholder={placeholder}
          spellCheck={false}
          onKeyDown={(e) => e.key === 'Enter' && filter(name, e.currentTarget.value.trim())}
          onBlur={(e) => filter(name, e.currentTarget.value.trim())}
        />
      )}
    </Field>
  )
  const kept = new URLSearchParams(filters).toString()
  const list = issuesOf(issues.data)
  const grouped = filters.get('group') === 'project'
  const card = (provider: string, issue: TrackerIssue) => {
    const id = issueIdOf(provider, issue.identifier)
    return (
      <li key={issue.id}>
        <ListCard
          href={`#/issues/${encodeURIComponent(id)}${kept ? `?${kept}` : ''}`}
          selected={id === selected}
          status={{ tone: issueTone(issue.state?.type), label: issue.state?.name ?? 'no state' }}
          title={
            <>
              <Mono>{issue.identifier}</Mono> {issue.title}
            </>
          }
          meta={
            <>
              {issue.state?.name ?? 'no state'}
              {issue.team ? ` · ${issue.team}` : ''}
              {issue.assignee ? ` · ${issue.assignee}` : ' · unassigned'}
              {issue.priority ? ` · ${issue.priority}` : ''}
              {issue.updatedAt ? (
                <>
                  {' '}
                  · updated <Time at={issue.updatedAt} />
                </>
              ) : null}
            </>
          }
          trailing={
            issue.labels.length > 0 ? (
              <span className="int-badges">
                {issue.labels.slice(0, 2).map((label) => (
                  <Badge key={label}>{label}</Badge>
                ))}
                {issue.labels.length > 2 ? <Text as="span" muted small>{`+${issue.labels.length - 2}`}</Text> : null}
              </span>
            ) : null
          }
        />
      </li>
    )
  }
  return (
    <Loading data={providers.data} error={providers.error}>
      {tracker === undefined ? (
        <EmptyState
          art="plug"
          title="Nenhum gerenciador de issues ligado"
          text="Conecte o Linear ou o GitHub Issues para ver, criar e começar tarefas a partir das issues aqui."
          action={{ label: 'Ver integrações', icon: 'plug', href: '#/integrations' }}
        />
      ) : (
        <Stack>
          <Toolbar label="Issue filters">
            {tracker.save ? (
              <Button variant="primary" icon="plus" disabled={!ready} onClick={() => setCreating(true)}>
                New issue
              </Button>
            ) : null}
            {trackers.length > 1 ? (
              <Field label="Tracker">
                {({ id }) => (
                  <Select
                    id={id}
                    value={tracker.provider.provider}
                    onChange={(e) => filter('provider', e.target.value)}
                    options={trackers.map((t) => ({ value: t.provider.provider, label: t.provider.provider }))}
                  />
                )}
              </Field>
            ) : null}
            {text('team', 'Team', 'any')}
            {text('state', 'State', 'any')}
            {text('query', 'Title has', 'any')}
            <Segmented
              label="Assignee"
              value={filters.get('assignee') === 'me' ? 'me' : 'anyone'}
              onChange={(value) => filter('assignee', value === 'me' ? 'me' : '')}
              options={[
                { value: 'anyone', label: 'Anyone' },
                { value: 'me', label: 'Mine' },
              ]}
            />
            <Segmented
              label="Group"
              value={grouped ? 'project' : 'none'}
              onChange={(value) => filter('group', value === 'project' ? 'project' : '')}
              options={[
                { value: 'none', label: 'List' },
                { value: 'project', label: 'By project' },
              ]}
            />
            <Button size="sm" icon="rotate-cw" disabled={!ready || issues.loading} onClick={issues.refresh}>
              Refresh
            </Button>
          </Toolbar>
          {!ready ? (
            <Banner tone="warn">
              <Mono>{tracker.provider.provider}</Mono>: {providerState(tracker.provider).label}.{' '}
              <a href={settingsHref('provedores', tracker.provider.provider)}>Configure o provedor</a> para ler as
              issues.
            </Banner>
          ) : issues.error ? (
            <ErrorBox error={issues.error} />
          ) : issues.data === null ? (
            <Spinner label="Reading issues..." showLabel />
          ) : list.length === 0 ? (
            !['team', 'state', 'query', 'assignee'].some((name) => filters.get(name)) ? (
              <EmptyState
                art="check"
                title="Nenhuma issue aberta"
                text={`O ${tracker.provider.provider} não tem nenhuma issue para mostrar agora.`}
              />
            ) : (
              <EmptyState
                kind="filtered"
                title="Nenhuma issue com esses filtros"
                text="Tente outro time, outro estado ou outro trecho do título."
                action={{
                  label: 'Limpar filtros',
                  icon: 'x',
                  href: `#/issues?${new URLSearchParams({ provider: tracker.provider.provider })}`,
                }}
              />
            )
          ) : grouped ? (
            byProject(list).map((group) => (
              <Section
                key={group.project ?? ''}
                level={3}
                title={group.project ?? 'No project'}
                meta={`${group.issues.length} issue${group.issues.length === 1 ? '' : 's'}`}
              >
                <Stack gap="sm" as="ul">
                  {group.issues.map((issue) => card(tracker.provider.provider, issue))}
                </Stack>
              </Section>
            ))
          ) : (
            <Stack gap="sm" as="ul">
              {list.map((issue) => card(tracker.provider.provider, issue))}
            </Stack>
          )}
          {tracker.save ? (
            <Dialog
              open={creating}
              onClose={() => setCreating(false)}
              title="New issue"
              subtitle={`In ${tracker.provider.provider}, under the name of the person whose key DevRounds holds.`}
            >
              {creating ? (
                <NewIssueForm
                  tracker={tracker}
                  save={tracker.save}
                  team={filters.get('team') ?? ''}
                  onCreated={(issue) => {
                    setCreating(false)
                    const next = new URLSearchParams(filters)
                    location.hash = `#/issues/${encodeURIComponent(issueIdOf(tracker.provider.provider, issue.identifier))}${next.size > 0 ? `?${next}` : ''}`
                  }}
                />
              ) : null}
            </Dialog>
          ) : null}
        </Stack>
      )}
    </Loading>
  )
}

// A new issue through the tracker's save tool (team and title, the rest optional); the list re-reads once it is made.
function NewIssueForm({
  tracker,
  save,
  team: initialTeam,
  onCreated,
}: {
  tracker: Tracker
  save: string
  team: string
  onCreated: (issue: TrackerIssue) => void
}) {
  const { write, pending, error } = useHubWrite()
  const toast = useToast()
  const [team, setTeam] = useState(initialTeam)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [priority, setPriority] = useState('0')
  const [state, setState] = useState('')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const answer = await write({
        tool: save,
        args: {
          team: team.trim(),
          title: title.trim(),
          priority: Number(priority),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(state.trim() ? { state: state.trim() } : {}),
        },
      })
      const issue = issueOf(answer)
      toast({ text: issue ? `Opened ${issue.identifier}.` : `Opened in ${tracker.provider.provider}.`, tone: 'ok' })
      if (issue) onCreated(issue)
    } catch {
      // Shown below from `error`.
    }
  }
  return (
    <form className="int-form" onSubmit={submit}>
      <Field label="Team" hint="The team key, e.g. ENG.">
        {({ id, describedBy }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            value={team}
            spellCheck={false}
            autoFocus={initialTeam === ''}
            onChange={(e) => setTeam(e.target.value)}
          />
        )}
      </Field>
      <Field label="Title">
        {({ id }) => (
          <Input
            id={id}
            value={title}
            maxLength={500}
            autoFocus={initialTeam !== ''}
            onChange={(e) => setTitle(e.target.value)}
          />
        )}
      </Field>
      <Field label="Description">
        {({ id }) => (
          <Textarea
            id={id}
            rows={5}
            maxLength={100_000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        )}
      </Field>
      <Field label="Priority">
        {({ id }) => (
          <Select id={id} value={priority} onChange={(e) => setPriority(e.target.value)} options={PRIORITIES} />
        )}
      </Field>
      <Field label="State" hint="Empty: the team's default.">
        {({ id, describedBy }) => (
          <Input id={id} aria-describedby={describedBy} value={state} onChange={(e) => setState(e.target.value)} />
        )}
      </Field>
      {error ? <ErrorBox error={error} /> : null}
      <div className="int-row">
        <Button
          type="submit"
          variant="primary"
          icon="plus"
          disabled={pending || team.trim() === '' || title.trim() === ''}
        >
          Open issue
        </Button>
      </div>
    </form>
  )
}
