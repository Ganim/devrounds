import { useHubRead, useProviders } from '../../data/resources.ts'
import {
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  ErrorBox,
  Icon,
  KeyValues,
  Loading,
  Mono,
  Section,
  Spinner,
  Stack,
  Time,
} from '../../ui/index.ts'
import { issueOf, issueTone, parseIssueId, safeLink, trackersOf } from './integrations.ts'
import './integrations.css'

// One tracker issue beside the list, read fresh through the provider's get tool (one audited call when it opens).
export function IssuePanel({ issueId }: { issueId: string }) {
  const providers = useProviders()
  const wanted = parseIssueId(issueId)
  const tracker = trackersOf(providers.data?.providers ?? []).find((t) => t.provider.provider === wanted?.provider)
  const read = useHubRead<unknown>(tracker?.get ?? '', tracker && wanted ? { id: wanted.identifier } : null)
  const issue = issueOf(read.data)
  return (
    <Loading data={providers.data} error={providers.error}>
      {!tracker || !wanted ? (
        <EmptyState title="Issue not found." icon="circle-dot">
          No issue tracker of this build is named <Mono>{wanted?.provider ?? issueId}</Mono>.
        </EmptyState>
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
              <Button size="sm" icon="rotate-cw" variant="ghost" disabled={read.loading} onClick={read.refresh}>
                Refresh
              </Button>
            }
          />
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
              { key: 'assignee', label: 'Assignee', value: issue.assignee ?? 'unassigned' },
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
          {issue.description ? (
            <Section title="Description" level={3}>
              <CodeBlock>{issue.description}</CodeBlock>
            </Section>
          ) : null}
        </Stack>
      )}
    </Loading>
  )
}
