import { getProject } from '../../data/prefs.ts'
import { useMemberPref, usePullRequestConflicts, usePullRequests, useRepos } from '../../data/resources.ts'
import { overlapsOf } from '../../lib/merge.ts'
import {
  Badge,
  EmptyState,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Section,
  Segmented,
  Select,
  Stack,
  Text,
  Time,
  Toolbar,
} from '../../ui/index.ts'
import { FOCUSES, type Focus, factsOf, matchesText, READY_LABEL_PREF, statusOf } from './pulls.ts'
import './pulls.css'

const STATES = [
  { value: 'open', label: 'Open' },
  { value: 'merged', label: 'Merged' },
  { value: 'closed', label: 'Closed' },
  { value: 'all', label: 'All' },
]
// The route's cap; the list is the most recently changed ones, so an older one is found by its state or repository.
const LIMIT = 200

// The project's pull requests as the code host's deliveries left them (GET /pull-requests, parity row 30), most
// recently changed first, live: a delivery or the reconciliation pass changing a row notifies `pull` and the list
// refetches. State and repository filter on the server; the focus chips and the text filter narrow what is loaded.
// Every filter lives in the hash (#/pulls?state=all&repo=acme/app&focus=failing), so the list beside an open pull
// request keeps them.
export function PullRequestsPage({ filters, selected }: { filters: URLSearchParams; selected?: string }) {
  const state = filters.get('state') ?? 'open'
  const repo = filters.get('repo') ?? ''
  const focus = (FOCUSES.find((f) => f.value === filters.get('focus'))?.value ?? 'all') as Focus
  const q = filters.get('q') ?? ''
  const readyLabel = useMemberPref<string>(READY_LABEL_PREF, '')
  const query = new URLSearchParams({ state, limit: String(LIMIT) })
  if (repo) query.set('repo', repo)
  const pulls = usePullRequests(query)
  const repos = useRepos()
  const project = getProject()
  const projectRepos = (repos.data?.repos ?? []).filter((r) => r.project === project).map((r) => r.repo)

  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/pulls${next.size > 0 ? `?${next}` : ''}`
  }
  const kept = filters.size > 0 ? `?${filters}` : ''
  const label = readyLabel.value
  const loaded = (pulls.data?.pullRequests ?? []).filter((pr) => matchesText(pr, q))
  const test = FOCUSES.find((f) => f.value === focus)?.test ?? (() => true)
  const rows = loaded.filter((pr) => test(pr, label))
  const focusOptions = FOCUSES.filter((f) => f.value !== 'ready' || label !== '').map((f) => ({
    value: f.value,
    label: pulls.data ? `${f.label} ${loaded.filter((pr) => f.test(pr, label)).length}` : f.label,
  }))

  return (
    <Stack>
      <Toolbar label="Pull request filters">
        <Segmented label="State" options={STATES} value={state} onChange={(next) => filter('state', next)} />
        <Field label="Repository">
          {({ id }) => (
            <Select
              id={id}
              value={repo}
              onChange={(e) => filter('repo', e.target.value)}
              options={[
                { value: '', label: 'All repositories' },
                ...[...new Set([...projectRepos, ...(repo ? [repo] : [])])].map((r) => ({ value: r, label: r })),
              ]}
            />
          )}
        </Field>
        <Field label="Find">
          {({ id }) => (
            <Input
              id={id}
              type="search"
              key={q}
              defaultValue={q}
              placeholder="number, title, branch, task"
              spellCheck={false}
              onKeyDown={(e) => e.key === 'Enter' && filter('q', e.currentTarget.value.trim())}
              onBlur={(e) => filter('q', e.currentTarget.value.trim())}
            />
          )}
        </Field>
        <Field label="Ready label" hint="The label a pull request gets once it is ready; yours, in every browser.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              key={label}
              defaultValue={label}
              placeholder="none"
              spellCheck={false}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              onBlur={(e) => {
                const next = e.currentTarget.value.trim()
                if (next !== label) readyLabel.set(next)
              }}
            />
          )}
        </Field>
      </Toolbar>
      <Segmented
        label="Needs attention"
        options={focusOptions}
        value={focus}
        onChange={(next) => filter('focus', next === 'all' ? '' : next)}
      />
      <Loading data={pulls.data} error={pulls.error}>
        {rows.length === 0 ? (
          filters.size > 0 ? (
            <EmptyState
              kind="filtered"
              title="Nenhum pull request com esses filtros"
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/pulls' }}
            />
          ) : (
            <EmptyState
              art="branch"
              title="Nenhum pull request aberto"
              text="Os pull requests abertos dos repositórios do projeto aparecem aqui, com CI, revisão e conflitos."
            />
          )
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((pr) => (
              <li key={pr.id}>
                <ListCard
                  href={`#/pulls/${pr.id}${kept}`}
                  selected={pr.id === selected}
                  status={statusOf(pr, label)}
                  title={
                    <>
                      <Mono muted>
                        {pr.repo}#{pr.number}
                      </Mono>{' '}
                      {pr.title ?? '(no title)'}
                    </>
                  }
                  meta={
                    <>
                      {pr.state}
                      {pr.headRef ? ` · ${pr.headRef}` : ''}
                      {pr.task ? ` · ${pr.task}` : ''}
                      {pr.flowRuns.length > 0
                        ? ` · ${pr.flowRuns[0].flow} ${pr.flowRuns[0].state}${pr.flowRuns.length > 1 ? ` +${pr.flowRuns.length - 1}` : ''}`
                        : ''}{' '}
                      · <Time at={pr.lastEventAt} />
                    </>
                  }
                  trailing={
                    <span className="pulls-facts">
                      {factsOf(pr, label).map((fact) => (
                        <Badge key={fact.key} tone={fact.tone} title={fact.title}>
                          {fact.label}
                        </Badge>
                      ))}
                    </span>
                  }
                />
              </li>
            ))}
          </Stack>
        )}
        {(pulls.data?.pullRequests.length ?? 0) >= LIMIT ? (
          <Text muted small>
            The {LIMIT} most recently changed; filter by state or repository for older ones.
          </Text>
        ) : null}
      </Loading>
      {state === 'open' ? <ConflictMapSection repo={repo || null} kept={kept} /> : null}
    </Stack>
  )
}

const sharedLabel = (files: number, number: number) =>
  `shares ${files} ${files === 1 ? 'file' : 'files'} with #${number}`

// The open pull requests that change the same files, and the order to merge them in per repository (cx-env "Conflitos
// entre PRs"): conflicting with the base last, ready ones first, then the fewest overlaps (engines/webhooks/merge.ts).
function ConflictMapSection({ repo, kept }: { repo: string | null; kept: string }) {
  const map = usePullRequestConflicts(repo)
  const data = map.data
  const byId = new Map((data?.pullRequests ?? []).map((p) => [p.id, p]))
  const repos = [...new Set((data?.order ?? []).map((id) => byId.get(id)?.repo ?? ''))].filter(Boolean)
  return (
    <Section
      title="Conflicts between pull requests"
      meta="Open pull requests that change the same files, and a merge order that lands the clean ones first."
    >
      <Loading data={data} error={map.error}>
        {data && data.overlaps.length === 0 ? <Text muted>No two open pull requests change the same file.</Text> : null}
        {data
          ? repos.map((r) => (
              <Section key={r} title={<Mono>{r}</Mono>} level={3}>
                <ol className="pulls-order">
                  {data.order
                    .filter((id) => byId.get(id)?.repo === r)
                    .map((id) => {
                      const pr = byId.get(id)
                      const overlaps = overlapsOf(data, id)
                      return pr ? (
                        <li key={id}>
                          <a href={`#/pulls/${id}${kept}`}>
                            <Mono muted>#{pr.number}</Mono> {pr.title ?? '(no title)'}
                          </a>{' '}
                          {pr.mergeable === false ? (
                            <Badge tone="danger" dot>
                              conflicts with its base
                            </Badge>
                          ) : null}{' '}
                          {overlaps.map((o) => (
                            <Badge key={o.id} tone="warn" title={[...o.files, o.more ? `+${o.more}` : ''].join(' ')}>
                              {sharedLabel(o.files.length + o.more, o.number)}
                            </Badge>
                          ))}
                        </li>
                      ) : null
                    })}
                </ol>
              </Section>
            ))
          : null}
        {data && data.skipped.length > 0 ? (
          <Text muted small>
            Left out: {data.skipped.map((s) => `#${byId.get(s.id)?.number ?? s.id} (${s.reason})`).join(', ')}.
          </Text>
        ) : null}
      </Loading>
    </Section>
  )
}
