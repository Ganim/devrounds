import { useState } from 'react'
import type { PlanView, PullRequestJson, TaskView } from '../../data/contract.ts'
import { type Remote, useFlow, useFlowRuns, usePullRequests } from '../../data/resources.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorBox,
  IconButton,
  Kanban,
  type KanbanColumn,
  ListCard,
  Loading,
  Mono,
  Stack,
  Text,
  Toolbar,
} from '../../ui/index.ts'
import { BoardTaskDialog } from './BoardTaskDialog.tsx'
import { DispatchForm, StartForm } from './WorkForms.tsx'
import {
  COLUMNS,
  cardsIn,
  ciOf,
  DEFAULT_FLOW,
  inputNamesOf,
  placeCards,
  roundFlowOf,
  shipNodes,
  type WorkCard,
} from './work.ts'
import './work.css'

// Done cards stay on the board this many at a time, newest first: the column is the recent wins, not the archive.
const DONE_SHOWN = 20
// Every pull request, any state: a merged one is what moves a card to Done.
const PULLS = new URLSearchParams({ state: 'all', limit: '200' })

const allTasks = (plan: PlanView): TaskView[] => [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased]

/**
 * The work board (P5 design §2.3 rows 26 and 28; cx-env `kanbanScreen` for task-to-pr and `architectScreen`): each
 * task the delivery flow (`?flow=`, task-to-pr by default) or its pull request flow ran on, in the column of its newest
 * run, live through the `flow`, `plan` and `pull` topics; the T- tasks no run picked up wait in Triage, where Start
 * promotes one. A card opens the board-task modal (`?task=<key>`), so the open task is a link too.
 */
export function WorkBoardPage({ plan, filters }: { plan: Remote<PlanView>; filters: URLSearchParams }) {
  const flow = filters.get('flow') ?? DEFAULT_FLOW
  const selected = filters.get('task')
  const flowRead = useFlow(flow)
  const doc = flowRead.data?.document ?? null
  const round = doc ? roundFlowOf(doc) : null
  const runs = useFlowRuns(flow)
  // The same query as above while the round flow is unknown, so the hook count stays fixed and nothing extra is fetched.
  const roundRuns = useFlowRuns(round ?? flow)
  const pulls = usePullRequests(PULLS)
  const [dispatching, setDispatching] = useState(false)
  const [starting, setStarting] = useState<string | null>(null)

  const hrefWith = (task: string | null) => {
    const query = new URLSearchParams(filters)
    if (task === null) query.delete('task')
    else query.set('task', task)
    return `#/work${query.size > 0 ? `?${query}` : ''}`
  }

  if (flowRead.error?.code === 'DR201')
    return (
      <EmptyState title={`No ${flow} flow in this project.`} icon="play">
        Store one with <Mono>devrounds flow set &lt;file&gt;</Mono> (key <Mono>{flow}</Mono>), or open another flow's
        board with <Mono>?flow=&lt;key&gt;</Mono>.
      </EmptyState>
    )

  const data = plan.data && doc && runs.data && roundRuns.data && pulls.data ? plan.data : null
  const allRuns = [...(runs.data ?? []), ...(round && round !== flow ? (roundRuns.data ?? []) : [])]
  const tasks = data ? allTasks(data) : []
  const cards = doc
    ? placeCards({ tasks, runs: allRuns, pulls: pulls.data?.pullRequests ?? [], flow, ship: shipNodes(doc) })
    : []
  const columns: KanbanColumn<WorkCard>[] = COLUMNS.map((c) => {
    const items = cardsIn(cards, c.key)
    return { key: c.key, title: c.title, tone: c.tone, items: c.key === 'done' ? items.slice(0, DONE_SHOWN) : items }
  })
  const inputs = doc ? inputNamesOf(doc) : []
  const open = selected ? (cards.find((c) => c.task.key === selected) ?? null) : null
  const startTask = starting ? (tasks.find((t) => t.key === starting) ?? null) : null

  return (
    <Loading data={data} error={plan.error ?? flowRead.error ?? runs.error ?? pulls.error}>
      <Stack>
        <Toolbar label="Work board">
          <Button variant="primary" icon="plus" onClick={() => setDispatching(true)}>
            New task
          </Button>
          <Text as="span" small muted>
            Following <Mono>{flow}</Mono>
            {round ? (
              <>
                {' '}
                and its pull request flow <Mono>{round}</Mono>
              </>
            ) : null}
            .
          </Text>
        </Toolbar>
        <ErrorBox error={roundRuns.error} />
        {cards.length === 0 ? (
          <EmptyState title="Nothing in flight." icon="play">
            New task opens a T- task from an issue and starts {flow} on it.
          </EmptyState>
        ) : (
          <Kanban
            label={`Tasks by where their ${flow} run is`}
            columns={columns}
            keyOf={(c) => c.task.key}
            renderCard={(card) => (
              <CardView
                card={card}
                href={hrefWith(card.task.key)}
                selected={card.task.key === selected}
                onStart={() => setStarting(card.task.key)}
              />
            )}
          />
        )}
      </Stack>
      {selected ? (
        <BoardTaskDialog
          taskKey={selected}
          task={open?.task ?? tasks.find((t) => t.key === selected) ?? null}
          flow={flow}
          inputs={inputs}
          runs={allRuns.filter((r) => r.task === selected).sort((a, b) => b.startedAt.localeCompare(a.startedAt))}
          pr={open?.pr ?? null}
          onClose={() => {
            location.hash = hrefWith(null)
          }}
        />
      ) : null}
      <Dialog
        open={dispatching}
        onClose={() => setDispatching(false)}
        title="New task"
        subtitle={`A T- task of an issue (devrounds task from-issue), started on ${flow}.`}
      >
        {dispatching ? (
          <DispatchForm
            flow={flow}
            inputs={inputs}
            linkKind={doc?.requires_link ?? 'linear'}
            onOpened={(key) => {
              setDispatching(false)
              location.hash = hrefWith(key)
            }}
          />
        ) : null}
      </Dialog>
      <Dialog
        open={startTask !== null}
        onClose={() => setStarting(null)}
        title={startTask ? `Start ${flow} for ${startTask.key}` : ''}
        subtitle={startTask?.title}
      >
        {startTask ? (
          <StartForm task={startTask.key} flow={flow} inputs={inputs} onDone={() => setStarting(null)} />
        ) : null}
      </Dialog>
    </Loading>
  )
}

function CardView({
  card,
  href,
  selected,
  onStart,
}: {
  card: WorkCard
  href: string
  selected: boolean
  onStart: () => void
}) {
  const { task, run, pr, column, note } = card
  const tone = COLUMNS.find((c) => c.key === column)?.tone ?? 'neutral'
  return (
    <ListCard
      href={href}
      selected={selected}
      wrap
      status={{ tone, live: run?.state === 'running', label: run ? `${run.flow} ${run.state}` : 'not started' }}
      title={
        <>
          <Mono>{task.key}</Mono> {task.title}
        </>
      }
      meta={
        <span className="work-chips">
          {task.links.map((link) => (
            <Badge key={`${link.kind}:${link.ref}`} tone="info" mono>
              {link.kind} {link.ref}
            </Badge>
          ))}
          {pr ? <PullChip pr={pr} /> : null}
          {note ? (
            <Text as="span" small muted>
              {note}
            </Text>
          ) : null}
        </span>
      }
      trailing={
        column === 'triage' ? (
          // Icon only: a labelled button takes half a narrow column from the title.
          <IconButton size="sm" icon="play" label={`Start ${task.key}`} onClick={onStart} />
        ) : undefined
      }
    />
  )
}

function PullChip({ pr }: { pr: PullRequestJson }) {
  if (pr.state !== 'open')
    return (
      <Badge tone={pr.state === 'merged' ? 'ok' : 'idle'} mono>
        #{pr.number} {pr.state}
      </Badge>
    )
  const ci = ciOf(pr)
  return (
    <Badge tone={ci.tone} dot mono title={ci.label}>
      #{pr.number} {ci.label}
    </Badge>
  )
}
