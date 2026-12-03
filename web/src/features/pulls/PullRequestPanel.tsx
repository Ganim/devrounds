import type { PullRequestJson } from '../../data/contract.ts'
import { useMemberPref, useMergeBox, usePullRequest, usePullRequestConflicts } from '../../data/resources.ts'
import { orderOf, overlapsOf } from '../../lib/merge.ts'
import { taskTone } from '../../lib/tones.ts'
import {
  Badge,
  EmptyState,
  Icon,
  KeyValues,
  Loading,
  MergeBox,
  Mono,
  PullConflicts,
  Section,
  Stack,
  Text,
  Time,
} from '../../ui/index.ts'
import {
  ciFact,
  conflictFact,
  type Fact,
  flowRunTone,
  hasReadyLabel,
  READY_LABEL_PREF,
  reviewFact,
  safeHostLink,
} from './pulls.ts'
import './pulls.css'
import { ReviewRequest } from './ReviewRequest.tsx'

const badge = (fact: Fact) => (
  <Badge tone={fact.tone} title={fact.title} dot>
    {fact.label}
  </Badge>
)

// One pull request beside the list (GET /pull-requests/:id): its checks, branch, labels, linked task and flow runs,
// and the event that last changed it, its conflicts with the other open ones, and the merge box. The writes here are
// asking for review on chat (ReviewRequest, P5-T23) and merging (P5-T31, as the member whose login DevRounds holds).
export function PullRequestPanel({ pullId }: { pullId: string }) {
  const read = usePullRequest(pullId)
  const readyLabel = useMemberPref<string>(READY_LABEL_PREF, '').value
  const pr = read.data?.pullRequest
  const link = safeHostLink(pr?.url ?? null)
  return (
    <Loading data={read.data} error={read.error}>
      {!pr ? (
        <EmptyState
          size="section"
          art="branch"
          title="Pull request não encontrado"
          text="Ele não é de um repositório ligado a este projeto."
          action={{ label: 'Ver pull requests', href: '#/pulls' }}
        />
      ) : (
        <Stack gap="lg">
          <Section
            title={
              <span className="pulls-wrap">
                <Mono muted>#{pr.number}</Mono> {pr.title ?? '(no title)'}
              </span>
            }
            meta={`${pr.repo} · ${pr.state}${pr.draft ? ' · draft' : ''}`}
            actions={
              link ? (
                <a href={link} target="_blank" rel="noreferrer">
                  Open on {pr.provider} <Icon name="external-link" />
                </a>
              ) : null
            }
          />
          <KeyValues
            label="Checks"
            items={[
              {
                key: 'ci',
                label: 'CI',
                value: (
                  <>
                    {badge(ciFact(pr))}{' '}
                    <Text as="span" muted small>
                      {pr.checks.success} passed · {pr.checks.failure} failed · {pr.checks.pending} running
                    </Text>
                  </>
                ),
              },
              { key: 'review', label: 'Review', value: badge(reviewFact(pr)) },
              { key: 'conflict', label: 'Conflict', value: badge(conflictFact(pr)) },
              {
                key: 'behind',
                label: 'Behind base',
                value:
                  pr.behind === null ? (
                    <Text as="span" muted>
                      not told
                    </Text>
                  ) : pr.behind ? (
                    <Badge tone="warn" dot>
                      behind, needs its base
                    </Badge>
                  ) : (
                    'no'
                  ),
              },
              {
                key: 'ready',
                label: 'Ready label',
                value: readyLabel ? (
                  hasReadyLabel(pr, readyLabel) ? (
                    <Badge tone="ok" dot>
                      {readyLabel}
                    </Badge>
                  ) : (
                    <Text as="span" muted>{`not labelled ${readyLabel}`}</Text>
                  )
                ) : (
                  <Text as="span" muted>
                    set one in the list's filters
                  </Text>
                ),
              },
            ]}
          />
          <KeyValues
            label="Pull request"
            items={[
              {
                key: 'branch',
                label: 'Branch',
                value: pr.headRef ? (
                  <span className="pulls-wrap">
                    <Mono>{pr.headRef}</Mono>
                    {pr.baseRef ? (
                      <>
                        {' '}
                        into <Mono>{pr.baseRef}</Mono>
                      </>
                    ) : null}
                  </span>
                ) : (
                  ''
                ),
              },
              { key: 'head', label: 'Head', value: pr.headSha ? <Mono>{pr.headSha.slice(0, 12)}</Mono> : '' },
              {
                key: 'labels',
                label: 'Labels',
                value:
                  pr.labels.length > 0 ? (
                    <span className="pulls-badges">
                      {pr.labels.map((label) => (
                        <Badge key={label} tone={label === readyLabel ? 'ok' : 'neutral'}>
                          {label}
                        </Badge>
                      ))}
                    </span>
                  ) : (
                    ''
                  ),
              },
              {
                key: 'task',
                label: 'Task',
                value: pr.task ? (
                  <span className="pulls-wrap">
                    <a href={`#/board/${encodeURIComponent(pr.task)}`}>
                      <Mono>{pr.task}</Mono>
                    </a>{' '}
                    {pr.taskTitle}{' '}
                    {pr.taskState ? (
                      <Badge tone={taskTone(pr.taskState)} dot>
                        {pr.taskState.replace('_', ' ')}
                      </Badge>
                    ) : null}
                  </span>
                ) : (
                  <Text as="span" muted>
                    none linked
                  </Text>
                ),
              },
              {
                key: 'event',
                label: 'Last event',
                value: (
                  <>
                    {pr.lastEvent ? (
                      <>
                        <Mono>
                          {pr.lastEvent.event}
                          {pr.lastEvent.action ? `.${pr.lastEvent.action}` : ''}
                        </Mono>
                        {pr.lastEvent.origin === 'reconcile' ? ' (reconciliation) ' : ' '}
                      </>
                    ) : null}
                    <Time at={pr.lastEventAt} />
                  </>
                ),
              },
              {
                key: 'updated',
                label: `Changed on ${pr.provider}`,
                value: pr.sourceUpdatedAt ? <Time at={pr.sourceUpdatedAt} /> : '',
              },
            ]}
          />
          {pr.state === 'open' ? (
            <>
              <ConflictsSection pr={pr} />
              <MergeSection pr={pr} />
            </>
          ) : null}
          <ReviewRequest pr={pr} />
          <Section title="Flow runs" level={3} meta="This pull request's and its task's, newest first.">
            {pr.flowRuns.length === 0 ? (
              <Text muted>No flow run yet.</Text>
            ) : (
              <KeyValues
                label="Flow runs"
                items={pr.flowRuns.map((run) => ({
                  key: run.id,
                  label: run.flow,
                  value: (
                    <>
                      <Badge tone={flowRunTone(run.state)} dot>
                        {run.state}
                      </Badge>{' '}
                      <Text as="span" muted small>
                        started <Time at={run.startedAt} />
                        {run.endedAt ? (
                          <>
                            {' '}
                            · ended <Time at={run.endedAt} />
                          </>
                        ) : null}
                      </Text>
                    </>
                  ),
                }))}
              />
            )}
          </Section>
        </Stack>
      )}
    </Loading>
  )
}

// The conflict map of the pull request's repository (GET /pull-request-conflicts?repo); each read of a pull request's
// files is an audited call to the host, cached per head on the server.
function ConflictsSection({ pr }: { pr: PullRequestJson }) {
  const map = usePullRequestConflicts(pr.repo)
  return (
    <Section title="Conflicts" level={3} meta="With its base, and the open pull requests that change the same files.">
      <Loading data={map.data} error={map.error}>
        {map.data ? (
          <PullConflicts
            base={pr.mergeable}
            overlaps={overlapsOf(map.data, pr.id)}
            order={orderOf(map.data, pr.id)}
            hrefOf={(id) => `#/pulls/${encodeURIComponent(id)}`}
          />
        ) : null}
      </Loading>
    </Section>
  )
}

function MergeSection({ pr }: { pr: PullRequestJson }) {
  const box = useMergeBox(pr)
  return (
    <Section title="Merge" level={3} meta={`Merges on ${pr.provider} as you, at the head shown here.`}>
      <MergeBox {...box} />
    </Section>
  )
}
