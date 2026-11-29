import { useHubRead, useProviders } from '../../data/resources.ts'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Segmented,
  Select,
  Spinner,
  Stack,
  Text,
  Time,
  Toolbar,
} from '../../ui/index.ts'
import { issueIdOf, issuesOf, issueTone, providerState, trackersOf } from './integrations.ts'
import './integrations.css'

const FILTERS = ['team', 'state', 'assignee', 'query'] as const

// The issues an issue-tracking provider reaches (parity row 29), read as the signed-in member through the hub's read
// tool (POST /api/hub/reads): the same provider code, policy and audit as a run's call, with the vault value staying in
// the control plane. DevRounds's own plan is the task model; this page shows the tracker's side for the work that
// still lives there. Each read is a real call to the tracker, so the list is read on demand, never polled.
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
  return (
    <Loading data={providers.data} error={providers.error}>
      {tracker === undefined ? (
        <EmptyState title="No issue tracker in this build." icon="circle-dot">
          An issue-tracking provider with list and get read tools shows its issues here.
        </EmptyState>
      ) : (
        <Stack>
          <Toolbar label="Issue filters">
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
            <Button size="sm" icon="rotate-cw" disabled={!ready || issues.loading} onClick={issues.refresh}>
              Refresh
            </Button>
          </Toolbar>
          {!ready ? (
            <Banner tone="warn">
              <Mono>{tracker.provider.provider}</Mono> is {providerState(tracker.provider).label}.{' '}
              <a href={`#/integrations/${encodeURIComponent(tracker.provider.provider)}`}>Set it up</a> to read its
              issues.
            </Banner>
          ) : issues.error ? (
            <ErrorBox error={issues.error} />
          ) : issues.data === null ? (
            <Spinner label="Reading issues..." showLabel />
          ) : list.length === 0 ? (
            <EmptyState title="No issues match." icon="circle-dot" />
          ) : (
            <Stack gap="sm" as="ul">
              {list.map((issue) => {
                const id = issueIdOf(tracker.provider.provider, issue.identifier)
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
                            {issue.labels.length > 2 ? (
                              <Text as="span" muted small>{`+${issue.labels.length - 2}`}</Text>
                            ) : null}
                          </span>
                        ) : null
                      }
                    />
                  </li>
                )
              })}
            </Stack>
          )}
        </Stack>
      )}
    </Loading>
  )
}
