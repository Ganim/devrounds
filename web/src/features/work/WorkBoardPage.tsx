import { useState } from 'react'
import type { PlanView, PullRequestJson, TaskView, TriageSummaryJson } from '../../data/contract.ts'
import { type Remote, useFlow, useFlowBoard, usePullRequests, useTriageBoard } from '../../data/resources.ts'
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  Kanban,
  type KanbanColumn,
  ListCard,
  Loading,
  Mono,
  Select,
  Stack,
  Text,
  Toolbar,
} from '../../ui/index.ts'
import { BoardTaskDialog } from './BoardTaskDialog.tsx'
import { BulkActions } from './BulkActions.tsx'
import { DispatchForm, StartForm } from './WorkForms.tsx'
import {
  type CardFilter,
  COLUMNS,
  cardsIn,
  ciOf,
  DEFAULT_FLOW,
  filterCards,
  filterOptions,
  inputNamesOf,
  kindTone,
  NO_ASSIGNEE,
  placeCards,
  roundFlowOf,
  shipNodes,
  TRIAGE_FLOW,
  triageState,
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
 * promotes one. A card opens the board-task modal (`?task=<key>`), so the open task is a link too; `?repo=` (the run's
 * repo input) and `?assignee=` narrow the cards. `?new=<kind>&ref=<identifier>&title=<title>` opens "New task" for
 * that issue (the issue panel's "Start task").
 */
export function WorkBoardPage({ plan, filters }: { plan: Remote<PlanView>; filters: URLSearchParams }) {
  const flow = filters.get('flow') ?? DEFAULT_FLOW
  const selected = filters.get('task')
  const fromIssue = filters.get('new')
    ? { kind: filters.get('new') ?? '', ref: filters.get('ref') ?? '', title: filters.get('title') ?? '' }
    : undefined
  const filter: CardFilter = { repo: filters.get('repo') ?? '', assignee: filters.get('assignee') ?? '' }
  const flowRead = useFlow(flow)
  const doc = flowRead.data?.document ?? null
  const round = doc ? roundFlowOf(doc) : null
  // Each task's newest run of the flow or its round flow, from one server read (P5-T28).
  const board = useFlowBoard(flow)
  const pulls = usePullRequests(PULLS)
  // Each triaged task's kind, plan state and triage run (P5-T29): extra chips only, so the board shows without it.
  const triage = useTriageBoard()
  const triageOf = new Map((triage.data?.items ?? []).map((s) => [s.task, s]))
  // The triage flow's run input (`repo`); null when the project has no triage flow (DR201), so nothing offers to ask.
  const triageDoc = useFlow(TRIAGE_FLOW).data?.document ?? null
  const triageInputs = triageDoc ? inputNamesOf(triageDoc) : null
  const [dispatching, setDispatching] = useState(false)
  const [starting, setStarting] = useState<string | null>(null)
  // The cards picked for the bulk bar, by task key; a card filtered out stays picked but the bar acts on shown ones only.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const toggle = (key: string, on: boolean) =>
    setPicked((current) => {
      const next = new Set(current)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })

  // The board's URL with `changes` applied (null or '' removes the parameter): the open card and the filters are links.
  const hrefWith = (changes: Record<string, string | null>) => {
    const query = new URLSearchParams(filters)
    for (const [name, value] of Object.entries(changes)) {
      if (value === null || value === '') query.delete(name)
      else query.set(name, value)
    }
    return `#/work${query.size > 0 ? `?${query}` : ''}`
  }

  if (flowRead.error?.code === 'DR201')
    return (
      <EmptyState
        kind="error"
        art="flow"
        title={`O flow ${flow} não existe neste projeto`}
        text="O quadro de trabalho mostra as tarefas de um flow. Crie esse flow ou abra o quadro de outro."
        action={{ label: 'Ver flows', icon: 'workflow', href: '#/flows' }}
      />
    )

  const data = plan.data && doc && board.data && pulls.data ? plan.data : null
  const tasks = data ? allTasks(data) : []
  const placed = doc
    ? placeCards({
        tasks,
        runs: board.data?.runs ?? [],
        pulls: pulls.data?.pullRequests ?? [],
        flow,
        ship: shipNodes(doc),
      })
    : []
  const options = filterOptions(placed)
  const cards = filterCards(placed, filter)
  const columns: KanbanColumn<WorkCard>[] = COLUMNS.map((c) => {
    const items = cardsIn(cards, c.key)
    return { key: c.key, title: c.title, tone: c.tone, items: c.key === 'done' ? items.slice(0, DONE_SHOWN) : items }
  })
  const inputs = doc ? inputNamesOf(doc) : []
  const open = selected ? (placed.find((c) => c.task.key === selected) ?? null) : null
  const startTask = starting ? (tasks.find((t) => t.key === starting) ?? null) : null
  const narrowed = filter.repo !== '' || filter.assignee !== ''

  return (
    <Loading data={data} error={plan.error ?? flowRead.error ?? board.error ?? pulls.error}>
      <Stack>
        <Toolbar label="Work board">
          <Button variant="primary" icon="plus" onClick={() => setDispatching(true)}>
            New task
          </Button>
          <Field label="Repository">
            {({ id }) => (
              <Select
                id={id}
                size="sm"
                value={filter.repo}
                onChange={(e) => {
                  location.hash = hrefWith({ repo: e.target.value })
                }}
                options={[
                  { value: '', label: 'All repositories' },
                  ...[...new Set([...options.repos, ...(filter.repo ? [filter.repo] : [])])].map((r) => ({
                    value: r,
                    label: r,
                  })),
                ]}
              />
            )}
          </Field>
          <Field label="Assignee">
            {({ id }) => (
              <Select
                id={id}
                size="sm"
                value={filter.assignee}
                onChange={(e) => {
                  location.hash = hrefWith({ assignee: e.target.value })
                }}
                options={[
                  { value: '', label: 'Anyone' },
                  { value: NO_ASSIGNEE, label: 'Unassigned' },
                  ...[...new Set([...options.assignees, ...(filter.assignee ? [filter.assignee] : [])])]
                    .filter((a) => a !== NO_ASSIGNEE)
                    .map((a) => ({ value: a, label: a })),
                ]}
              />
            )}
          </Field>
          <Text as="span" small muted>
            Following <Mono>{flow}</Mono>
            {round ? (
              <>
                {' '}
                and its pull request flow <Mono>{round}</Mono>
              </>
            ) : null}
            .{filter.repo ? ' Tasks not started yet have no repository, so they are hidden.' : ''}
          </Text>
        </Toolbar>
        {board.data?.nextCursor ? (
          <Banner tone="info">
            Showing the {board.data.runs.length} tasks with the newest runs; older ones are not on the board.
          </Banner>
        ) : null}
        {cards.length === 0 && narrowed ? (
          <EmptyState
            kind="filtered"
            title="Nenhuma tarefa com esses filtros"
            text="Escolha outro repositório ou responsável."
            action={{ label: 'Limpar filtros', icon: 'x', href: hrefWith({ repo: null, assignee: null }) }}
          />
        ) : cards.length === 0 ? (
          <EmptyState
            art="board"
            title="Nada em andamento"
            text={`Comece uma tarefa a partir de uma issue: o flow ${flow} leva ela até o pull request.`}
            action={{ label: 'Nova tarefa', icon: 'plus', onClick: () => setDispatching(true) }}
          />
        ) : (
          <Kanban
            label={`Tasks by where their ${flow} run is`}
            columns={columns}
            keyOf={(c) => c.task.key}
            renderCard={(card) => (
              <CardView
                card={card}
                triage={triageOf.get(card.task.key)}
                href={hrefWith({ task: card.task.key })}
                selected={card.task.key === selected}
                onStart={() => setStarting(card.task.key)}
                picked={picked.has(card.task.key)}
                onPick={(on) => toggle(card.task.key, on)}
              />
            )}
          />
        )}
        <BulkActions
          cards={columns.flatMap((c) => c.items)}
          picked={picked}
          flow={flow}
          inputs={inputs}
          onClear={() => setPicked(new Set())}
        />
      </Stack>
      {selected ? (
        <BoardTaskDialog
          taskKey={selected}
          task={open?.task ?? tasks.find((t) => t.key === selected) ?? null}
          flow={flow}
          doc={doc}
          inputs={inputs}
          triageInputs={triageInputs}
          flows={board.data?.flows ?? [flow]}
          pr={open?.pr ?? null}
          onClose={() => {
            location.hash = hrefWith({ task: null })
          }}
        />
      ) : null}
      <Dialog
        open={dispatching || fromIssue !== undefined}
        onClose={() => {
          setDispatching(false)
          if (fromIssue) location.hash = hrefWith({ new: null, ref: null, title: null })
        }}
        title="New task"
        subtitle={`A T- task, of an issue or not (devrounds task new|from-issue): triaged first, or started on ${flow}.`}
      >
        {dispatching || fromIssue ? (
          <DispatchForm
            key={fromIssue ? `${fromIssue.kind}:${fromIssue.ref}` : ''}
            flow={flow}
            inputs={inputs}
            triageInputs={triageInputs}
            linkKind={doc?.requires_link ?? 'linear'}
            issue={fromIssue}
            onOpened={(key) => {
              setDispatching(false)
              location.hash = hrefWith({ task: key, new: null, ref: null, title: null })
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
  triage,
  href,
  selected,
  onStart,
  picked,
  onPick,
}: {
  card: WorkCard
  triage: TriageSummaryJson | undefined
  href: string
  selected: boolean
  onStart: () => void
  picked: boolean
  onPick: (on: boolean) => void
}) {
  const { task, run, pr, column, note } = card
  const tone = COLUMNS.find((c) => c.key === column)?.tone ?? 'neutral'
  // The triager's state only matters before delivery starts; later the run's own status says more.
  const talk = column === 'triage' ? triageState(triage) : null
  return (
    <ListCard
      href={href}
      selected={selected}
      grip={<Checkbox checked={picked} onChange={onPick} label={`Select ${task.key}`} />}
      wrap
      status={{ tone, live: run?.state === 'running', label: run ? `${run.flow} ${run.state}` : 'not started' }}
      title={
        <>
          <Mono>{task.key}</Mono> {task.title}
        </>
      }
      meta={
        <span className="work-chips">
          {triage?.itemKind ? <Badge tone={kindTone(triage.itemKind)}>{triage.itemKind}</Badge> : null}
          {talk ? (
            <Badge tone={talk.tone} dot>
              {talk.label}
            </Badge>
          ) : null}
          {triage && triage.attachments > 0 ? (
            <Text as="span" small muted>
              {triage.attachments} {triage.attachments === 1 ? 'file' : 'files'}
            </Text>
          ) : null}
          {task.links.map((link) => (
            <Badge key={`${link.kind}:${link.ref}`} tone="info" mono truncate>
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
