import { type ReactNode, useState } from 'react'
import type { PlanView, TaskView } from '../../data/contract.ts'
import { type Remote, useMemberPref } from '../../data/resources.ts'
import {
  BOARD_STATES,
  type BoardState,
  type CardOrder,
  type ColumnPrefs,
  columnOrder,
  DEFAULT_COLUMNS,
  moveCard,
  sortCards,
  toggleCollapsed,
} from '../../lib/board.ts'
import { taskTone } from '../../lib/tones.ts'
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Kanban,
  type KanbanColumn,
  ListCard,
  Loading,
  Menu,
  Mono,
  Select,
  SortableList,
  Stack,
  Text,
  Toggle,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { STATE_LABEL } from './TaskState.tsx'
import { refusal, useTaskMove } from './task-writes.tsx'

const ALL = 'all'
const UNPHASED = 'none'

/**
 * The phase shown when the URL names none: the first open phase with work in progress, else the first open one. The
 * board is for what is moving; `?phase=all` shows every task.
 */
function defaultScope(plan: PlanView): string {
  const open = plan.phases.filter((p) => p.state === 'open')
  return (open.find((p) => p.progress.inProgress > 0) ?? open[0])?.key ?? ALL
}

function tasksOf(plan: PlanView, scope: string): TaskView[] {
  if (scope === ALL) return [...plan.phases.flatMap((p) => p.tasks), ...plan.unphased]
  if (scope === UNPHASED) return plan.unphased
  return plan.phases.find((p) => p.key === scope)?.tasks ?? []
}

const boardHash = (query: URLSearchParams) => `#/board${query.size > 0 ? `?${query}` : ''}`

/**
 * The plan board (P5 design §2 row 25, cx-env `kanbanScreen`): one column per task state, cards dragged by their grip
 * (or moved with the arrow keys on it, or "Move to" in the card menu) to change state through the transition route.
 * Column order, collapsed columns and the card order inside a column are member prefs, so they follow the member to
 * every device; the state is the server's. A card opens the task panel beside the board (`#/board/<task>?<filters>`).
 */
export function BoardPage({
  plan,
  filters,
  selected,
}: {
  plan: Remote<PlanView>
  filters: URLSearchParams
  selected?: string
}) {
  const columnsPref = useMemberPref<ColumnPrefs>('board.columns', DEFAULT_COLUMNS)
  const cardsPref = useMemberPref<CardOrder>('board.cards', {})
  const { move, dialog } = useTaskMove()
  const toast = useToast()
  const [editing, setEditing] = useState(false)
  const data = plan.data

  const scope = filters.get('phase') ?? (data ? defaultScope(data) : ALL)
  const tasks = data ? tasksOf(data, scope) : []
  const prefs = columnsPref.value
  const columns: KanbanColumn<TaskView>[] = columnOrder(prefs).map((state) => ({
    key: state,
    title: STATE_LABEL[state],
    tone: taskTone(state),
    collapsed: prefs.collapsed.includes(state),
    items: sortCards(
      tasks.filter((t) => t.state === state),
      cardsPref.value[state],
      (t) => t.key,
    ),
  }))
  const shown = Object.fromEntries(columns.map((c) => [c.key, c.items.map((t) => t.key)]))

  const savePref = <T,>(set: (value: T) => Promise<void>, value: T) =>
    set(value).catch((err) => toast({ text: `Board layout not saved: ${refusal(err)}`, tone: 'danger' }))

  const onMove = ({ key, from, to, index }: { key: string; from: string; to: string; index: number }) => {
    const before = cardsPref.value
    const placed = () => savePref(cardsPref.set, moveCard(before, shown, { key, from, to, index }))
    void placed()
    if (from === to) return
    void move(key, to as BoardState, { onFail: () => void savePref(cardsPref.set, before), onRetry: placed })
  }
  const moveToEnd = (task: TaskView, to: BoardState) =>
    onMove({ key: task.key, from: task.state, to, index: shown[to]?.length ?? 0 })

  const kept = new URLSearchParams(filters)
  const scopes = data
    ? [
        ...data.phases.map((p) => ({
          value: p.key,
          label: `${p.key} ${p.title}${p.state === 'open' ? '' : ' (delivered)'}`,
        })),
        ...(data.unphased.length > 0 ? [{ value: UNPHASED, label: 'Unphased (findings)' }] : []),
        { value: ALL, label: 'All phases' },
      ]
    : []

  return (
    <Loading data={data} error={plan.error}>
      <Stack>
        <Toolbar label="Board filters">
          <Field label="Phase">
            {({ id }) => (
              <Select
                id={id}
                options={scopes}
                value={scope}
                onChange={(e) => {
                  location.hash = boardHash(new URLSearchParams({ phase: e.target.value }))
                }}
              />
            )}
          </Field>
          <Button icon="kanban" onClick={() => setEditing(true)}>
            Columns
          </Button>
        </Toolbar>
        {tasks.length === 0 ? (
          <EmptyState
            art="board"
            title="Nenhuma tarefa nesta fase"
            text="As tarefas da fase aparecem aqui em colunas, do que falta ao que já foi entregue. Escolha outra fase acima."
          />
        ) : (
          <Kanban
            label="Tasks by state"
            columns={columns}
            keyOf={(t) => t.key}
            onMove={onMove}
            onToggle={(column) => void savePref(columnsPref.set, toggleCollapsed(prefs, column))}
            renderCard={(t, grip) => (
              <TaskCard
                task={t}
                grip={grip}
                selected={t.key === selected}
                href={`#/board/${encodeURIComponent(t.key)}${kept.size > 0 ? `?${kept}` : ''}`}
                onMoveTo={(to) => moveToEnd(t, to)}
              />
            )}
          />
        )}
      </Stack>
      <Dialog
        open={editing}
        onClose={() => setEditing(false)}
        title="Board columns"
        subtitle="Saved for you on every device."
      >
        <SortableList
          label="Column order"
          items={columnOrder(prefs)}
          keyOf={(s) => s}
          onReorder={(order) => void savePref(columnsPref.set, { ...prefs, order })}
          renderItem={(state, grip) => (
            <ListCard
              grip={grip}
              title={STATE_LABEL[state]}
              status={{ tone: taskTone(state), label: STATE_LABEL[state] }}
              meta={`${shown[state]?.length ?? 0} in this phase`}
              trailing={
                <Toggle
                  label={`${STATE_LABEL[state]} column open`}
                  checked={!prefs.collapsed.includes(state)}
                  onChange={() => void savePref(columnsPref.set, toggleCollapsed(prefs, state))}
                />
              }
            />
          )}
        />
      </Dialog>
      {dialog}
    </Loading>
  )
}

function TaskCard({
  task,
  grip,
  selected,
  href,
  onMoveTo,
}: {
  task: TaskView
  grip: ReactNode
  selected: boolean
  href: string
  onMoveTo: (to: BoardState) => void
}) {
  const checked = task.criteria.filter((c) => c.checked).length
  const meta = [
    task.assignee,
    task.criteria.length > 0 ? `${checked}/${task.criteria.length} criteria` : null,
    task.blockedBy.length > 0 ? `blocked by ${task.blockedBy.join(', ')}` : null,
  ].filter(Boolean)
  return (
    <ListCard
      grip={grip}
      href={href}
      selected={selected}
      wrap
      title={
        <>
          <Mono>{task.key}</Mono> {task.title}
        </>
      }
      meta={
        meta.length > 0 ? (
          <Text as="span" small muted>
            {meta.join(' · ')}
          </Text>
        ) : undefined
      }
      progress={task.criteria.length > 0 ? { value: checked / task.criteria.length, tone: 'ok' } : undefined}
      trailing={
        <Menu
          label={`Actions for ${task.key}`}
          items={BOARD_STATES.filter((s) => s !== task.state).map((s) => ({
            key: s,
            label: `Move to ${STATE_LABEL[s]}`,
          }))}
          onSelect={(key) => onMoveTo(key as BoardState)}
        />
      }
    />
  )
}
