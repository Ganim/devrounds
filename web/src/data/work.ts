import {
  type AnsweredJson,
  type AttachmentJson,
  endpoints,
  type FlowRunJson,
  type OpenedTaskJson,
  type PromotedJson,
  type ReviewRequestResultJson,
} from './contract.ts'
import { urlOf, write } from './http.ts'
import { queryKeyOf } from './query.tsx'
import { useWrite } from './resources.ts'

// Writes of the work board (P5-T18). Each calls the route the CLI calls (`task new|from-issue`, `flow run|cancel|
// resume|rerun`), so every rule (requires_link DR322, one live run per source DR314, human-only resume and rerun
// DR453, where a rerun may start DR318) is the server's; the page shows what it answers. No optimistic update: a
// flow run's next state is the engine's to decide, and the live `flow` topic brings it within a moment.

export type IssueLink = { kind: string; ref: string }

// The board reads the plan (task titles and links), the flows' runs and one run's node runs.
const refreshed = () => [
  queryKeyOf('plan').slice(0, 2),
  queryKeyOf('flowBoard').slice(0, 2),
  queryKeyOf('flowRuns').slice(0, 2),
  queryKeyOf('flowRun').slice(0, 2),
  queryKeyOf('triageBoard').slice(0, 2),
  queryKeyOf('triageItem').slice(0, 2),
  queryKeyOf('architectBoard').slice(0, 2),
]

/**
 * The Agentes board's own verbs (P5-T53, planning/architect.ts): drop an item, reopen the triager, the Auto switch,
 * discard and resolve. Answering ("Responder") and running a route ("Executar rota", "Virar tarefa") are the triage
 * writes above, so their rules stay the server's.
 */
export function useArchitectWrites() {
  const add = useWrite<
    { text: string; images: { name: string; mediaType: string; content: string }[] },
    { task: string; triageRun: string | null },
    never
  >({
    send: (body) => write(urlOf(endpoints.addBoardItem), { method: 'POST', action: 'board.add', body }),
    refresh: refreshed(),
  })
  const launch = useWrite<void, { started: string[] }, never>({
    send: () => write(urlOf(endpoints.launchTriager), { method: 'POST', action: 'board.launch' }),
    refresh: refreshed(),
  })
  const autoRun = useWrite<boolean, { autoRun: boolean }, never>({
    send: (on) => write(urlOf(endpoints.setAutoRun), { method: 'POST', action: 'board.auto-run', body: { on } }),
    refresh: refreshed(),
  })
  const close = useWrite<{ task: string; verb: 'discard' | 'resolve' }, unknown, never>({
    send: ({ task, verb }) =>
      write(urlOf(endpoints.closeBoardItem, { task, verb }), { method: 'POST', action: `board.${verb}` }),
    refresh: refreshed(),
  })
  // "Executar grupo": each member of the group starts its delivery flow, one after the other so the first refusal
  // (DR322, DR453) stops the rest and names the item.
  const runGroup = useWrite<{ tasks: string[]; flow: string }, { started: string[] }, never>({
    send: async ({ tasks, flow }) => {
      const started: string[] = []
      for (const task of tasks) {
        try {
          await write(urlOf(endpoints.promoteTask, { task }), {
            method: 'POST',
            action: 'triage.promote',
            body: { flow },
          })
        } catch (err) {
          throw Object.assign(err as Error, { message: `${task}: ${(err as Error).message}` })
        }
        started.push(task)
      }
      return { started }
    },
    refresh: refreshed(),
  })
  // "Anexar": the item goes as a prompt to the open session of the task its plan names, and its own task starts.
  const attach = useWrite<{ session: string; task: string; body: string }, unknown, never>({
    send: async ({ session, task, body }) => {
      await write(urlOf(endpoints.instructSession, { id: session }), {
        method: 'POST',
        action: 'session.send',
        body: { kind: 'prompt', body },
      })
      return write(urlOf(endpoints.transitionTask, { task }), {
        method: 'POST',
        action: 'task.transition',
        body: { to: 'in_progress', reason: 'Enviada a um terminal pelo quadro Agentes' },
      })
    },
    refresh: refreshed(),
  })
  return { add, launch, autoRun, close, runGroup, attach }
}

export function useWorkWrites() {
  const openTask = useWrite<
    { title: string; description?: string; itemKind?: string; link?: IssueLink },
    OpenedTaskJson,
    never
  >({
    send: (body) => write<OpenedTaskJson>(urlOf(endpoints.openWorkTask), { method: 'POST', action: 'task.new', body }),
    refresh: refreshed(),
  })
  const start = useWrite<{ flow: string; task: string; input: Record<string, string> }, FlowRunJson, never>({
    send: ({ flow, task, input }) =>
      write<FlowRunJson>(urlOf(endpoints.startFlowRun, { flow }), {
        method: 'POST',
        action: 'flow.run',
        body: { task, input },
      }),
    refresh: refreshed(),
  })
  // A parked run is dismissed with a reason (F-0031: human only, reason required); a running one may say why.
  const cancel = useWrite<{ id: string; reason?: string }, FlowRunJson, never>({
    send: ({ id, reason }) =>
      write<FlowRunJson>(urlOf(endpoints.cancelFlowRun, { id }), {
        method: 'POST',
        action: 'flow.cancel',
        ...(reason ? { body: { reason } } : {}),
      }),
    refresh: refreshed(),
  })
  const resume = useWrite<{ id: string; answer: Record<string, unknown> }, FlowRunJson, never>({
    send: ({ id, answer }) =>
      write<FlowRunJson>(urlOf(endpoints.resumeFlowRun, { id }), {
        method: 'POST',
        action: 'flow.resume',
        body: { answer },
      }),
    refresh: refreshed(),
  })
  const rerun = useWrite<{ id: string; from: string; reason?: string }, FlowRunJson, never>({
    send: ({ id, from, reason }) =>
      write<FlowRunJson>(urlOf(endpoints.rerunFlowRun, { id }), {
        method: 'POST',
        action: 'flow.rerun',
        body: { from, ...(reason ? { reason } : {}) },
      }),
    refresh: refreshed(),
  })
  // The Tarefas bulk bar's "Publicar no Slack" (P5-T48): one review request per picked PR, to the project's channel.
  const requestReview = useWrite<{ id: string }, ReviewRequestResultJson, never>({
    send: ({ id }) =>
      write(urlOf(endpoints.requestReview, { id }), { method: 'POST', action: 'pulls.request-review', body: {} }),
    refresh: [queryKeyOf('reviewRequest').slice(0, 2)],
  })
  return { openTask, start, cancel, resume, rerun, requestReview }
}

/**
 * Writes of the triage column and modal (P5-T29), the routes of `devrounds triage kind|answer|promote|attach`. The
 * server keeps every rule: answers go to the newest version once (DR326), answers, promote and removing a file are a
 * person's (DR453), promote refuses a flow with requires_link on an unlinked task (DR322) and starts nothing then.
 */
export function useTriageWrites(task: string) {
  const setKind = useWrite<{ itemKind: string | null }, unknown, never>({
    send: (body) => write(urlOf(endpoints.setItemKind, { task }), { method: 'POST', action: 'triage.kind', body }),
    refresh: refreshed(),
  })
  const answer = useWrite<{ version: number; answers: string[]; input?: Record<string, string> }, AnsweredJson, never>({
    send: ({ version, ...body }) =>
      write<AnsweredJson>(urlOf(endpoints.answerPlan, { task, version }), {
        method: 'POST',
        action: 'triage.answer',
        body,
      }),
    refresh: refreshed(),
  })
  const promote = useWrite<{ flow: string; input?: Record<string, string>; link?: IssueLink }, PromotedJson, never>({
    send: (body) =>
      write<PromotedJson>(urlOf(endpoints.promoteTask, { task }), { method: 'POST', action: 'triage.promote', body }),
    refresh: refreshed(),
  })
  const attach = useWrite<{ name: string; mediaType: string; content: string }, AttachmentJson, never>({
    send: (body) =>
      write<AttachmentJson>(urlOf(endpoints.addAttachment, { task }), {
        method: 'POST',
        action: 'triage.attach',
        body,
      }),
    refresh: refreshed(),
  })
  const detach = useWrite<{ id: string }, unknown, never>({
    send: ({ id }) =>
      write(urlOf(endpoints.removeAttachment, { task, id }), { method: 'DELETE', action: 'triage.detach' }),
    refresh: refreshed(),
  })
  return { setKind, answer, promote, attach, detach }
}

/** Where the browser loads one attachment of `task` (an `<img>` or a download link). */
export const attachmentUrl = (task: string, id: string) => urlOf(endpoints.attachment, { task, id })
