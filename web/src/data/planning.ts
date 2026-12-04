import { endpoints, type MutationJson, type PlanView, type TaskView } from './contract.ts'
import { urlOf, write } from './http.ts'
import { getProject } from './prefs.ts'
import { queryKeyOf } from './query.tsx'
import { useWrite } from './resources.ts'

// Plan writes of the board and task panel (P5-T14). They call the routes the CLI calls, so every rule (allowed moves,
// DR303 open criteria, DR104 reasons, evidence shapes) is the server's; the page shows what the server answers. Each
// write updates the cached plan at once and puts it back when the server refuses.

type TaskTransition = { task: string; to: TaskView['state']; reason?: string }
type TaskRename = { task: string; title: string; reason: string }
// `null` clears the field; an omitted one stays (PATCH /tasks/:task).
type TaskEdit = {
  task: string
  phaseKey?: string | null
  assigneeName?: string | null
  estimateHours?: number | null
  reason: string
}
type CriterionCheck = { task: string; position: number; evidence: string }
type LinkAdd = { task: string; kind: string; ref: string; title?: string }
type TaskCreate = { key: string; title: string; phaseKey?: string }
type CriterionAdd = { task: string; text: string }
type FindingOpen = { sourceKey: string; title: string }
type DependencyChange = { task: string; blockedByKey: string }

const planKey = () => queryKeyOf('plan')
// The plan and a task's events and runs change with every write; the live stream refreshes them too, this covers a
// write made while it is down.
const refreshed = () => [planKey(), [getProject(), 'events'], [getProject(), 'runs']]

/** `plan` with task `key` replaced by `change(task)`, wherever it sits (a phase or unphased). */
function withTask(plan: PlanView | undefined, key: string, change: (task: TaskView) => TaskView): PlanView | undefined {
  if (!plan) return plan
  const map = (tasks: TaskView[]) => tasks.map((t) => (t.key === key ? change(t) : t))
  return { ...plan, phases: plan.phases.map((p) => ({ ...p, tasks: map(p.tasks) })), unphased: map(plan.unphased) }
}

const send =
  <T extends { task: string }>(endpoint: keyof typeof endpoints, action: string, body: (v: T) => unknown) =>
  (vars: T) => {
    const e = endpoints[endpoint]
    const method = e.method === 'GET' || e.method === 'PUT' ? 'POST' : e.method
    const url = urlOf(e, { task: vars.task })
    return write<MutationJson>(url, { method, action, body: body(vars) })
  }

export function usePlanWrites() {
  const transition = useWrite<TaskTransition, MutationJson, PlanView | undefined>({
    send: send('transitionTask', 'task.transition', ({ to, reason }) => ({ to, ...(reason ? { reason } : {}) })),
    optimistic: { key: planKey(), apply: (plan, v) => withTask(plan, v.task, (t) => ({ ...t, state: v.to })) },
    refresh: refreshed(),
  })
  const rename = useWrite<TaskRename, MutationJson, PlanView | undefined>({
    send: send('editTask', 'task.edit', ({ title, reason }) => ({ title, reason })),
    optimistic: { key: planKey(), apply: (plan, v) => withTask(plan, v.task, (t) => ({ ...t, title: v.title })) },
    refresh: refreshed(),
  })
  // A phase change moves the task between lists, so only the server's plan shows it; owner and estimate change in place.
  const edit = useWrite<TaskEdit, MutationJson, PlanView | undefined>({
    send: send('editTask', 'task.edit', ({ task: _task, ...body }) => body),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({
          ...t,
          ...(v.assigneeName !== undefined ? { assignee: v.assigneeName } : {}),
          ...(v.estimateHours !== undefined ? { estimateHours: v.estimateHours } : {}),
        })),
    },
    refresh: refreshed(),
  })
  const check = useWrite<CriterionCheck, MutationJson, PlanView | undefined>({
    send: send('checkCriterion', 'criterion.check', ({ task, position, evidence }) => ({
      taskKey: task,
      position,
      evidence,
    })),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({
          ...t,
          criteria: t.criteria.map((c) =>
            c.position === v.position ? { ...c, checked: true, evidence: v.evidence } : c,
          ),
        })),
    },
    refresh: refreshed(),
  })
  const addLink = useWrite<LinkAdd, MutationJson, PlanView | undefined>({
    send: send('addLink', 'link.add', ({ task, kind, ref, title }) => ({
      taskKey: task,
      kind,
      ref,
      ...(title ? { title } : {}),
    })),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({
          ...t,
          links: [...t.links, { kind: v.kind, ref: v.ref, title: v.title ?? null }],
        })),
    },
    refresh: refreshed(),
  })
  const create = useWrite<TaskCreate, MutationJson, PlanView | undefined>({
    send: (v) => write<MutationJson>(urlOf(endpoints.createTask), { method: 'POST', action: 'task.add', body: v }),
    refresh: refreshed(),
  })
  const addCriterion = useWrite<CriterionAdd, MutationJson, PlanView | undefined>({
    send: send('addCriterion', 'criterion.add', ({ task, text }) => ({ taskKey: task, text })),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({
          ...t,
          criteria: [
            ...t.criteria,
            {
              position: t.criteria.length + 1,
              text: v.text,
              checked: false,
              checkedAt: null,
              checkedBy: null,
              evidence: null,
            },
          ],
        })),
    },
    refresh: refreshed(),
  })
  const openFinding = useWrite<FindingOpen, MutationJson, PlanView | undefined>({
    send: (v) =>
      write<MutationJson>(urlOf(endpoints.openFinding), { method: 'POST', action: 'task.open-finding', body: v }),
    refresh: refreshed(),
  })
  const addDependency = useWrite<DependencyChange, MutationJson, PlanView | undefined>({
    send: send('addTaskDependency', 'dep.add', ({ blockedByKey }) => ({ blockedByKey })),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({ ...t, blockedBy: [...new Set([...t.blockedBy, v.blockedByKey])].sort() })),
    },
    refresh: refreshed(),
  })
  const removeDependency = useWrite<DependencyChange, MutationJson, PlanView | undefined>({
    send: send('removeTaskDependency', 'dep.rm', ({ blockedByKey }) => ({ blockedByKey })),
    optimistic: {
      key: planKey(),
      apply: (plan, v) =>
        withTask(plan, v.task, (t) => ({ ...t, blockedBy: t.blockedBy.filter((k) => k !== v.blockedByKey) })),
    },
    refresh: refreshed(),
  })
  const checkPhase = useWrite<
    { phase: string; position: number; evidence: string },
    MutationJson,
    PlanView | undefined
  >({
    send: ({ phase, position, evidence }) =>
      write<MutationJson>(urlOf(endpoints.checkCriterion), {
        method: 'POST',
        action: 'criterion.check',
        body: { phaseKey: phase, position, evidence },
      }),
    refresh: refreshed(),
  })
  return {
    transition,
    rename,
    edit,
    check,
    checkPhase,
    addLink,
    create,
    addCriterion,
    openFinding,
    addDependency,
    removeDependency,
  }
}
