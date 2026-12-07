// Pixel diff of the DevRounds shell against cx-env's V2 panel (P5 V2 shell spec, "harness"): the same fixture drawn by both,
// screenshotted at 1280×800 and 390×844 in light and dark, compared with pixelmatch.
// `node scripts/v2-diff.ts --cx-env <cx-env checkout> [--out <dir>] [--hash terminals]` after `node web/build.ts`.
// - cx-env: its own page builder (src/ui/page-source.ts) over src/ui/page-v2.html, with the fixture as the `/events` snapshot;
// - DevRounds: web/dist with the API answered from the same fixture (no control plane, no database: the shell reads
//   only the session, the projects, the machines and the dock, and a fixture at this layer keeps both sides in one file);
// - the whole page is compared, screen body and both corners (projects, notification dock) included: no mask;
// - headless Chrome through playwright-core (`channel: 'chrome'`), as cx-env's own preview script.
// Exits 1 when a variant differs by more than LIMIT_PCT.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import pixelmatch from 'pixelmatch'
import { chromium, type Page } from 'playwright-core'
import { PNG } from 'pngjs'

const LIMIT_PCT = 0.5
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
] as const
const THEMES = ['light', 'dark'] as const

const { values } = parseArgs({
  options: {
    'cx-env': { type: 'string' },
    out: { type: 'string', default: '.shots/v2-diff' },
    hash: { type: 'string', default: 'terminals' },
    // Projetos' open controls (P5-T66): `picker` the card's Estado picker, `pop` a row's state menu, `new` "Nova task".
    act: { type: 'string' },
  },
})
if (!values['cx-env']) throw new Error('--cx-env <path of the cx-env checkout> is required')
const CX_UI = resolve(values['cx-env'], 'src/ui')
const DIST = resolve(import.meta.dirname, '../web/dist')
const OUT = resolve(values.out)
mkdirSync(OUT, { recursive: true })

// One fixture, two shapes. Values chosen so both sides round the same: 23% CPU, 45% of 16 GiB in use.
const GIB = 1024 ** 3
const FIXTURE = { project: 'DevRounds', key: 'devrounds', cpuPct: 23, cpuCount: 8, total: 16 * GIB, used: 7.2 * GIB }

// Three terminals, as the Terminais screen shows them: one running in no section ("Avulsos"), one idle with an answer
// in the "Revisão" section, one waiting on the person in the "Manhã" routine. Online and timeless (no "visto há"), so
// nothing in them moves between the two shots.
const NOW = Date.now()
const CWD = 'C:/Users/fixture/devrounds'

// The header's project dialogs (P5-T124, `--act projects|projects-create|projects-list|projects-edit|projects-remove`):
// three projects, the shown one the default with the terminals' folder. Only under those acts, so every other shot
// keeps cx-env's single-project panel (no project avatars, nothing scoped by folder).
const PROJECT_ACT = values.act?.startsWith('projects') ?? false
// The modal's open-dialog card (P5-T126, `--act mcp` on terminal/<MODAL>): /mcp open for 3 min with one server in
// each state the card colours. Only under that act: every other shot keeps a terminal at its input box.
const OPEN_COMMAND =
  values.act === 'mcp'
    ? {
        command: 'mcp',
        since: NOW - 3 * 60_000,
        servers: [
          { name: 'devrounds-hub', scope: 'user', state: 'connected' },
          { name: 'linear', scope: 'plugin', state: 'needs-auth' },
          { name: 'sentry', scope: 'plugin', state: 'failed' },
          { name: 'playwright', scope: 'project', state: 'pending' },
        ],
      }
    : null
const LAUNCHER = [
  { key: FIXTURE.key, name: FIXTURE.project, path: CWD, skipPermissions: false, startCommands: ['/reload-plugins'] },
  { key: 'clickmax', name: 'Clickmax', path: 'C:/Users/fixture/monorepo', skipPermissions: true, startCommands: [] },
  { key: 'site', name: 'Site', path: 'C:/Users/fixture/site', skipPermissions: false, startCommands: ['/clear'] },
]
const ANSWER =
  'Revisei o **diff** da migração: os índices estão certos e os testes passam.\n\n- `sessions` ok\n- `prefs` ok'
const QUESTION = 'Posso seguir com a migração no banco de produção?'
// The card's "você:" line (F-0054): the running one shows it over "Rodando…", the idle one over its answer (the last
// exchange of the modal's conversation); the waiting one has no stored prompt, so its hook question reads alone.
const LAST_PROMPT = 'Revise de novo o diff da migração depois do rebase e confira se os índices continuam certos.'
const TERMINALS = [
  {
    id: 'ses-run-0001',
    name: 'Migração do banco',
    state: 'working',
    prompt: 'Aplique a migração 0060 no banco de staging.',
    answer: null,
    ctx: null,
    cost: null,
  },
  {
    id: 'ses-idle-002',
    name: 'Revisão da PR',
    state: 'waiting_input',
    prompt: LAST_PROMPT,
    answer: ANSWER,
    ctx: 42,
    cost: 1.23,
  },
  {
    id: 'ses-wait-003',
    name: 'Deploy do painel',
    state: 'question',
    prompt: null,
    answer: QUESTION,
    ctx: 18,
    cost: 0.4,
  },
] as const

// The session modal (`--hash terminal/ses-idle-002`, P5-T46): a long conversation with lists, inline code and a fenced
// block, two subagents done and one still running (the "Subtarefas" fold), on the Claude model, as both sides draw it.
const MODAL = 'ses-idle-002'
const MODEL = 'claude-opus-5-5'
// The modal's strip, question card and unstick dialog (P5-T119): `--act pr` gives its session a task with an open PR
// (one failed check, two kody threads, one approval still needed; `pr-checks` also opens its Checks column), `--act ask`
// an AskUserQuestion dialog waiting (one pick already chosen), `--act unstick` opens the unstick dialog.
const SESSION_ACT = values.hash === `terminal/${MODAL}` ? values.act : undefined
const PANEL_PR = SESSION_ACT === 'pr' || SESSION_ACT === 'pr-checks'
const PANEL_TASK = { key: 'P5-T119', title: 'Terminais session panel at V2 parity', n: 52 }
// The Tarefas modal (`--hash tarefas/P5-T45`, P5-T120): the modal session works on the card's task, which has the two
// Atividade tries of DR-198 (the newer one with steps). cx-env's TASK_TAG takes `P5-T45` here, as DevRounds keys go.
const BOARD_TASK = 'P5-T45'
const IS_BOARD_TASK = values.hash === `tarefas/${BOARD_TASK}`
const BOARD_TASK_TRACE = 'DR-198'
const PANEL_QUESTION = {
  id: 'toolu_01AskFixture',
  questions: [
    {
      question: 'Qual banco a migração deve usar no staging?',
      header: 'Banco',
      multiSelect: false,
      options: [
        { label: 'Réplica de leitura', description: 'Sem lock na escrita; o backfill roda mais devagar.' },
        { label: 'Primário', description: 'Mais rápido, segura as escritas por uns segundos.' },
      ],
    },
    {
      question: 'Quais checagens rodam depois?',
      header: 'Checagens',
      multiSelect: true,
      options: [{ label: 'Contagem de linhas' }, { label: 'Índices' }, { label: 'Smoke da API' }],
    },
  ],
}
// The model picker's list (P5-T47, `--act model`): cx-env reads the gateway's `/api/models`, DevRounds the job type's
// catalog; two providers so the tabs draw, and an older Opus for "Versões anteriores".
const MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
  { id: 'gpt-6', name: 'GPT-6' },
]
// The "/" list (`--act slash`): the checkout's, the member's and a plugin's commands, then the runtime's own. cx-env
// gets them in one `/api/commands` answer; DevRounds splits them into the session's slashCommands and the job type's.
const SLASH = [
  { name: 'ship', description: 'Gate antes da PR: lint, tipos, build e testes', source: 'project' },
  { name: 'work', description: 'Começa uma task do Linear', source: 'project' },
  { name: 'note', description: 'Quadro para ajustes rápidos', source: 'user' },
  { name: 'review', description: 'Revisa a camada atual', source: 'plugin' },
]
const BUILTINS = [
  { name: 'compact', description: 'Resume a conversa para liberar contexto' },
  { name: 'model', description: 'Troca o modelo da sessão' },
  { name: 'clear', description: 'Começa uma conversa nova' },
]
const MIN = 60_000
const CONVERSATION: { prompt: string; answer: string; at: number }[] = [
  {
    at: NOW - 50 * MIN,
    prompt: 'Revise a PR #8517 da migração de `sessions` antes do merge.',
    answer:
      'Li o diff inteiro. Três pontos:\n\n1. O índice novo cobre `tenant_id, session_id`.\n2. A coluna `seq` ordena os turnos.\n3. Falta o teste do hook de Stop.\n\nQuer que eu escreva o teste?',
  },
  {
    at: NOW - 40 * MIN,
    prompt: 'Sim, escreva o teste e rode só ele.',
    answer:
      'Escrevi `control-plane/src/sessions/turns.test.ts` e rodei:\n\n```\nnode --test control-plane/src/sessions/turns.test.ts\nℹ pass 2\nℹ fail 0\n```\n\nOs dois casos passam.',
  },
  {
    at: NOW - 25 * MIN,
    prompt: 'Rode o gate completo agora.',
    answer:
      'Gate verde em **4 min**. Checagens:\n\n- `typecheck` ok\n- `lint` ok\n- `test` ok (412 testes)\n\nNada mais pendente na PR.',
  },
  {
    at: NOW - 10 * MIN,
    prompt: 'Resuma o que muda para quem usa o painel.',
    answer:
      'O modal da sessão mostra a conversa guardada no control plane, com páginas de 40 turnos. Cada bolha copia e encaminha; código tem botão de copiar.',
  },
  { at: NOW - 5 * MIN, prompt: LAST_PROMPT, answer: ANSWER },
]
const SUBAGENTS = [
  { id: 'tu1', description: 'Mapear as rotas de sessão', type: 'Explore', status: 'completed', start: 9, end: 3 },
  {
    id: 'tu2',
    description: 'Revisar o diff da migração',
    type: 'general-purpose',
    status: 'completed',
    start: 8,
    end: 2,
  },
  {
    id: 'tu3',
    description: 'Rodar o gate em segundo plano',
    type: 'general-purpose',
    status: 'running',
    start: 4,
    end: null,
  },
] as const
const cxTurns = CONVERSATION.map((c, i) => ({
  id: `t${i + 1}`,
  terminalId: MODAL,
  sessionId: MODAL,
  instructionId: null,
  kind: 'person',
  prompt: c.prompt,
  answer: c.answer,
  startedAt: c.at,
  endedAt: c.at + 2 * MIN,
  steps: [],
  tags: [],
  tagSource: null,
}))
const drTurns = CONVERSATION.flatMap((c, i) => [
  { seq: String(i * 2 + 1), role: 'user', text: c.prompt, at: new Date(c.at).toISOString() },
  { seq: String(i * 2 + 2), role: 'assistant', text: c.answer, at: new Date(c.at + 2 * MIN).toISOString() },
])
const iso = (minutesAgo: number | null) => (minutesAgo === null ? null : new Date(NOW - minutesAgo * MIN).toISOString())

const SECTIONS = [
  { id: 'sect-review', name: 'Revisão', members: ['ses-idle-002'], routine: false },
  { id: 'sect-morning', name: 'Manhã', members: ['ses-wait-003'], routine: true },
]
const cxTerminal = (t: (typeof TERMINALS)[number], i: number) => ({
  sessionId: t.id,
  terminalId: t.id,
  kind: 'interactive',
  isOnline: true,
  isWorking: t.state === 'working',
  firstSeenAt: NOW - (i + 1) * 60_000,
  lastSeenAt: NOW,
  activity: null,
  cwd: CWD,
  tag: null,
  stage: null,
  step: null,
  progress: null,
  contextPercent: t.ctx,
  costUsd: t.cost,
  ...(t.id === MODAL
    ? {
        model: MODEL,
        contextWindow: 200_000,
        contextTokens: (t.ctx ?? 0) * 2000,
        turnCount: cxTurns.length,
        lastTurnAt: cxTurns[cxTurns.length - 1].endedAt,
        ...(PANEL_PR ? { tag: PANEL_TASK.key, pullRequests: [cxPanelPr()] } : {}),
        ...(SESSION_ACT === 'ask' ? { question: PANEL_QUESTION, questionAnswered: false } : {}),
        ...(SESSION_ACT === 'unstick' ? { shell: 'pwsh' } : {}),
      }
    : {}),
  subagents:
    t.id === MODAL
      ? SUBAGENTS.map((a) => ({
          description: a.description,
          type: a.type,
          status: a.status,
          startedAt: NOW - a.start * MIN,
          endedAt: a.end === null ? null : NOW - a.end * MIN,
        }))
      : [],
  lastPrompt: t.prompt,
  lastAnswer: t.answer,
  liveTurn: null,
  openCommand: t.id === MODAL ? OPEN_COMMAND : null,
  launchId: null,
  // The waiting one answered an empty instruction: "Aguardando" with no "você:" line, as a hook question reads here.
  instructions:
    t.state === 'question'
      ? [
          {
            id: 'i1',
            text: '',
            images: [],
            createdAt: NOW,
            state: 'answered',
            deliveredAt: NOW,
            answer: QUESTION,
            answeredAt: NOW,
          },
        ]
      : [],
})
const drSession = (t: (typeof TERMINALS)[number], i: number) => ({
  id: t.id,
  mode: 'interactive',
  state: t.state,
  stateAt: new Date(NOW - i * 1000).toISOString(),
  lastReport:
    t.answer === null ? null : { event: t.state === 'question' ? 'question' : 'notification', message: t.answer },
  jobType: 'claude',
  cwd: CWD,
  task: null,
  taskTitle: null,
  taskState: null,
  progress: null,
  costUsd: t.cost,
  tokens: null,
  run: { id: `run-${i}`, state: 'running', machine: 'fixture' },
  parent: null,
  pending: 0,
  model: t.id === MODAL ? MODEL : null,
  context: t.ctx === null ? null : { tokens: t.ctx * 2000, window: 200_000, percent: t.ctx },
  subagents: t.id === MODAL ? { running: 1, background: 0, total: 3 } : { running: 0, background: 0, total: 0 },
  openCommand: t.id === MODAL ? OPEN_COMMAND : null,
  // Stored turns hold ended turns only: the running one has its prompt and no answer yet.
  lastExchange: { prompt: t.prompt, answer: t.prompt === null ? null : t.answer },
  createdAt: new Date(NOW - (i + 1) * 60_000).toISOString(),
  endedAt: null,
  question: t.id === MODAL && SESSION_ACT === 'ask' ? { ...PANEL_QUESTION, answered: false } : null,
  ...(t.id === MODAL && PANEL_PR
    ? { task: PANEL_TASK.key, taskTitle: PANEL_TASK.title, taskState: 'in_progress' }
    : {}),
  ...(t.id === MODAL && IS_BOARD_TASK ? { task: BOARD_TASK, taskTitle: null, taskState: 'in_progress' } : {}),
})
const NAMES = Object.fromEntries(TERMINALS.map((t) => [t.id, t.name]))

// The dock: meetings, mail and chat with their counts, the same three bubbles on both sides (cx-env's Gmail and Slack
// are DevRounds' mail and messages, drawn with the same marks).
const inboxSource = (id: string, label: string, count: number) => ({ id, label, count, items: [], error: null })
const CX_INBOX = [
  inboxSource('calendar', 'Reuniões', 2),
  inboxSource('gmail', 'Gmail', 81),
  inboxSource('slack', 'Slack', 3),
]
const DR_INBOX = [
  inboxSource('calendar', 'Reuniões', 2),
  inboxSource('mail', 'Gmail', 81),
  inboxSource('messages', 'Slack', 3),
]

// The Tarefas board (P5-T48): DevRounds' own P5 tasks in every place a card can sit. Execução (P5-T48 implementing,
// P5-T47 parked, red), Revisão (P5-T46 shipping), Correção (a round on P5-T44's PR), PR aberta (P5-T45, CI red: it
// needs action), Aguardando aprovação (P5-T31) and two merged under Aprovadas. #39 and #41 change the same file, so the
// conflict bar has a pair. Times sit mid-minute so "há N min" reads the same in both shots.
const REPO = 'Ganim/devrounds'
type BoardPr = { n: number; state: 'open' | 'merged'; ci: 'pass' | 'fail'; approved: boolean; mergedAgo?: number }
type BoardCard = {
  tag: string
  title: string
  state: 'in_progress' | 'done'
  flow: 'task-to-pr' | 'pr-round'
  run: 'running' | 'done' | 'parked'
  node: string | null
  process: string
  startedAgo: number
  endedAgo: number | null
  reason?: string
  pr?: BoardPr
}
const BOARD: BoardCard[] = [
  {
    tag: 'P5-T48',
    title: 'Tarefas board copied from the V2',
    state: 'in_progress',
    flow: 'task-to-pr',
    run: 'running',
    node: 'implement',
    process: 'work',
    startedAgo: 12.5 * MIN,
    endedAgo: null,
  },
  {
    tag: 'P5-T46',
    title: 'Session modal copied from the V2, with the conversation stored on the control plane',
    state: 'in_progress',
    flow: 'task-to-pr',
    run: 'running',
    node: 'ship',
    process: 'ship',
    startedAgo: 41.5 * MIN,
    endedAgo: null,
  },
  {
    tag: 'P5-T44',
    title: 'V2 kit: vendored V2 CSS, header, dock and menu, routes, V2 login',
    state: 'in_progress',
    flow: 'pr-round',
    run: 'running',
    node: 'fix',
    process: 'pr-round',
    startedAgo: 3.5 * MIN,
    endedAgo: null,
    pr: { n: 39, state: 'open', ci: 'pass', approved: false },
  },
  {
    tag: 'P5-T47',
    title: 'Session backend gaps for the V2: context, model and voice pickers, subagents',
    state: 'in_progress',
    flow: 'task-to-pr',
    run: 'parked',
    node: 'implement',
    process: 'work',
    startedAgo: 95.5 * MIN,
    endedAgo: 60.5 * MIN,
    reason: 'AGENT_NO_OUTCOME: the agent ended without a state',
  },
  {
    tag: 'P5-T45',
    title: 'Terminais screen copied from the V2',
    state: 'in_progress',
    flow: 'task-to-pr',
    run: 'done',
    node: null,
    process: 'work',
    startedAgo: 130.5 * MIN,
    endedAgo: 20.5 * MIN,
    pr: { n: 41, state: 'open', ci: 'fail', approved: false },
  },
  {
    tag: 'P5-T31',
    title: 'PR conflicts, board bulk bar and tries Gantt',
    state: 'in_progress',
    flow: 'task-to-pr',
    run: 'done',
    node: null,
    process: 'work',
    startedAgo: 200.5 * MIN,
    endedAgo: 30.5 * MIN,
    pr: { n: 40, state: 'open', ci: 'pass', approved: false },
  },
  {
    tag: 'P5-T60',
    title: 'Empty states: a real first-run and empty design for every screen',
    state: 'done',
    flow: 'task-to-pr',
    run: 'done',
    node: null,
    process: 'work',
    startedAgo: 300.5 * MIN,
    endedAgo: 120.5 * MIN,
    pr: { n: 37, state: 'merged', ci: 'pass', approved: true, mergedAgo: 110.5 * MIN },
  },
  {
    tag: 'P5-T51',
    title: 'Corner bubbles and running-agent avatars copied from the V2',
    state: 'done',
    flow: 'task-to-pr',
    run: 'done',
    node: null,
    process: 'work',
    startedAgo: 320.5 * MIN,
    endedAgo: 150.5 * MIN,
    pr: { n: 38, state: 'merged', ci: 'pass', approved: true, mergedAgo: 140.5 * MIN },
  },
]
const PAIR = { a: 41, b: 39, files: ['web/src/app/V2Shell.tsx'] }
const withPr = BOARD.filter((c): c is BoardCard & { pr: BoardPr } => c.pr !== undefined)
const openPrs = withPr.filter((c) => c.pr.state === 'open')
const prTitle = (c: BoardCard) => `${c.tag} ${c.title}`
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`
const prId = (n: number) => `00000000-0000-4000-8000-0000000000${n}`
const cxRun = (c: BoardCard, i: number) => ({
  runId: 100 + i,
  tag: c.tag,
  flow: c.flow === 'task-to-pr' ? 'work' : 'pr-round',
  process: c.process,
  group: c.run === 'running' ? 'active' : c.run === 'parked' ? 'stopped' : 'done',
  createdAt: NOW - c.startedAgo,
  endedAt: c.endedAgo === null ? null : NOW - c.endedAgo,
  nodeLabel: c.run === 'running' ? c.node : null,
  step: null,
  stopReason: c.reason ?? null,
  traceRunId: null,
  pullRequest: c.pr
    ? {
        number: c.pr.n,
        state: c.pr.state,
        ci: c.pr.ci,
        title: prTitle(c),
        url: prUrl(c.pr.n),
        mergeState: 'CLEAN',
        reviewDecision: c.pr.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
        reviews: [],
        requestedReviewers: [],
        requiredApprovals: 1,
        checks: { total: 3, done: 3, failed: c.pr.ci === 'fail' ? 1 : 0 },
        failedChecks: c.pr.ci === 'fail' ? ['test'] : [],
        threads: [],
        mergedAt: c.pr.mergedAgo === undefined ? null : NOW - c.pr.mergedAgo,
      }
    : null,
})
const drPr = (c: BoardCard & { pr: BoardPr }) => {
  const at = new Date(NOW - (c.pr.mergedAgo ?? 0)).toISOString()
  return {
    id: prId(c.pr.n),
    provider: 'github',
    repo: REPO,
    number: c.pr.n,
    title: prTitle(c),
    state: c.pr.state,
    draft: false,
    headRef: c.tag.toLowerCase(),
    headSha: null,
    baseRef: 'main',
    ci: c.pr.ci === 'pass' ? 'success' : 'failure',
    checks: { success: c.pr.ci === 'fail' ? 2 : 3, failure: c.pr.ci === 'fail' ? 1 : 0, pending: 0 },
    review: c.pr.approved ? 'approved' : null,
    mergeable: true,
    behind: false,
    labels: [],
    url: prUrl(c.pr.n),
    task: c.tag,
    taskTitle: c.title,
    taskState: c.state,
    flowRuns: [],
    lastEvent: null,
    sourceUpdatedAt: at,
    lastEventAt: at,
    lastReviewPost: null,
    reviewPosts: [],
    // The Tarefas modal's merge box reads the reconciliation cx-env's run carries (no threads, one approval missing).
    detail:
      IS_BOARD_TASK && c.tag === BOARD_TASK
        ? {
            kody: null,
            threads: { kody: 0, human: 0 },
            reviewers: { approved: [], changes: [] },
            failing: c.pr.ci === 'fail' ? ['test'] : [],
            headAt: null,
          }
        : null,
  }
}
// The modal's PR (P5-T119 `--act pr`): what cx-env's daemon reads off GitHub, and DevRounds' reconciliation of the same
// (checks as suite counts, threads counted by who opened them; ui/v2/merge-box.ts).
const PANEL_THREADS = [
  {
    author: 'kody-ai',
    bot: true,
    excerpt: 'O backfill não usa lote: trava a tabela.',
    path: 'migrations/0060.ts',
    line: 12,
  },
  { author: 'kody-ai', bot: true, excerpt: 'Falta o índice em tenant_id.', path: 'migrations/0060.ts', line: 30 },
]
const cxPanelPr = () => ({
  number: PANEL_TASK.n,
  state: 'open',
  ci: 'fail',
  title: `${PANEL_TASK.key} ${PANEL_TASK.title}`,
  url: prUrl(PANEL_TASK.n),
  mergeState: 'BLOCKED',
  reviewDecision: 'REVIEW_REQUIRED',
  reviews: [],
  requestedReviewers: [],
  requiredApprovals: 1,
  checks: { total: 3, done: 3, failed: 1 },
  failedChecks: ['test'],
  threads: PANEL_THREADS.map((t) => ({ ...t, url: `${prUrl(PANEL_TASK.n)}#discussion`, label: null, severity: null })),
  resolvedThreads: 0,
  mergedAt: null,
})
const CX_PANEL_ROW = { pr: PANEL_TASK.n, state: 'open', tag: PANEL_TASK.key, title: PANEL_TASK.title, posts: [] }
const CX_BOARD_ROW = { pr: 41, state: 'open', tag: BOARD_TASK, title: 'Terminais screen copied from the V2', posts: [] }
const drPanelPr = () => ({
  ...drPr({
    tag: PANEL_TASK.key,
    title: PANEL_TASK.title,
    state: 'in_progress',
    pr: { n: PANEL_TASK.n, state: 'open', ci: 'fail', approved: false },
  } as BoardCard & { pr: BoardPr }),
  title: `${PANEL_TASK.key} ${PANEL_TASK.title}`,
  reviewPosts: [],
  detail: {
    kody: null,
    threads: { kody: PANEL_THREADS.length, human: 0 },
    reviewers: { approved: [], changes: [] },
    failing: ['test'],
    headAt: null,
  },
})
const drTask = (c: BoardCard) => ({
  key: c.tag,
  title: c.title,
  description: '',
  state: c.state,
  assignee: null,
  estimateHours: null,
  parent: null,
  blockedBy: [],
  startedAt: new Date(NOW - c.startedAgo).toISOString(),
  finishedAt: null,
  version: 1,
  criteria: [],
  links: [],
  sourceKey: null,
})
const drRun = (c: BoardCard, i: number) => ({
  id: `00000000-0000-4000-9000-00000000010${i}`,
  flow: c.flow,
  version: 1,
  task: c.tag,
  sourceKey: null,
  state: c.run,
  reason: c.reason ?? null,
  startedAt: new Date(NOW - c.startedAgo).toISOString(),
  endedAt: c.endedAgo === null ? null : new Date(NOW - c.endedAgo).toISOString(),
  reruns: 0,
  node: c.node,
  input: { repo: REPO },
})
const DELIVERY = {
  key: 'task-to-pr',
  version: 1,
  sha: 'fixture',
  created: false,
  createdAt: new Date(NOW).toISOString(),
  document: {
    key: 'task-to-pr',
    start: 'implement',
    nodes: {
      implement: { kind: 'job', next: { done: 'ship' } },
      ship: { kind: 'job', next: { opened: 'pr' } },
      pr: { kind: 'pull_request', flow: 'pr-round', next: { merged: 'end' } },
      end: { kind: 'finish' },
    },
  },
}

// Slack (#slack/<channel>[/<thread>]): two channels and two directs, one conversation with a mention, a task key, a
// link, reactions, a file and a thread. No photos, presence or media: the DevRounds provider has none of them, so the
// cx-env side leaves them out too and both draw initials.
const SLACK_ME = { id: 'U0FIXTURE', name: 'Fixture', team: 'Bilhon' }
const SLACK_CHANNEL = 'C01FIXTURE'
const SLACK_THREAD = '1764770000.000100'
const SLACK_ROWS = [
  { id: SLACK_CHANNEL, kind: 'channel', name: 'deploys', unread: false },
  { id: 'C02FIXTURE', kind: 'channel', name: 'geral', unread: true },
  { id: 'G03FIXTURE', kind: 'private', name: 'time-core', unread: false },
  { id: 'D04FIXTURE', kind: 'dm', name: 'Ana Souza', unread: true },
  { id: 'D05FIXTURE', kind: 'dm', name: 'Bruno Lima', unread: false },
] as const
const slackMessage = (
  ts: string,
  ago: number,
  author: string,
  text: string,
  extra: Partial<{ replies: number; reactions: unknown[]; files: string[]; mentions: unknown[]; edited: boolean }> = {},
) => ({
  ts,
  at: NOW - ago * MIN,
  mine: author === SLACK_ME.name,
  author,
  image: null,
  text,
  mentions: extra.mentions ?? [],
  files: extra.files ?? [],
  media: [],
  replies: extra.replies ?? 0,
  reactions: extra.reactions ?? [],
  edited: extra.edited ?? false,
})
const SLACK_MESSAGES = [
  slackMessage(SLACK_THREAD, 190, 'Ana Souza', 'Subi a FLOWS-3196 em staging, *conferem* o `follow-up`?', {
    replies: 2,
    reactions: [{ name: 'eyes', count: 2, mine: true, who: ['Fixture', 'Bruno Lima'] }],
  }),
  slackMessage('1764770100.000200', 188, 'Ana Souza', 'O log está em https://grafana.example.com/d/deploys'),
  slackMessage('1764771000.000300', 120, 'Bruno Lima', 'Bom dia, @Fixture! O relatório da semana:', {
    mentions: [{ name: 'Fixture', me: true }],
    files: ['relatorio-semana.pdf'],
  }),
  slackMessage('1764772000.000400', 45, 'Fixture', 'Valeu, já olho :white_check_mark:', {
    edited: true,
    reactions: [{ name: 'raised_hands', count: 1, mine: false, who: ['Ana Souza'] }],
  }),
]
const SLACK_REPLIES = [
  SLACK_MESSAGES[0],
  slackMessage('1764770300.000500', 180, 'Bruno Lima', 'Conferi, passou.'),
  slackMessage('1764770400.000600', 170, 'Fixture', 'Fechado, pode promover.'),
]
const cxSlackLabel = (row: (typeof SLACK_ROWS)[number]) => row.name
const drSlackLabel = (row: (typeof SLACK_ROWS)[number]) =>
  row.kind === 'channel' || row.kind === 'private' ? `#${row.name}` : row.name
const drChat = (m: ReturnType<typeof slackMessage>) => ({
  id: m.ts,
  at: m.at,
  mine: m.mine,
  author: m.author,
  image: null,
  text: m.text,
  mentions: m.mentions,
  files: m.files,
  replies: m.replies,
  threadId: m.replies ? m.ts : null,
  reactions: m.reactions,
  edited: m.edited,
})
const SLACK_URL = `https://bilhon.slack.com/archives/${SLACK_CHANNEL}`
const cxSlack = (query: URLSearchParams) => {
  const thread = query.get('threadTs')
  return {
    channel: { id: SLACK_CHANNEL, kind: 'channel', label: '#deploys' },
    threadTs: thread,
    url: SLACK_URL,
    messages: thread ? SLACK_REPLIES : SLACK_MESSAGES,
    more: false,
    unread: false,
  }
}

// Google (#google/mail|agenda): an inbox of three threads, one opened, and a week of four events around today.
const MAIL_EMAIL = 'fixture@bilhon.tech'
const MAIL_THREAD = '18c0f1x7ure0001'
const MAIL_ROWS = [
  {
    id: MAIL_THREAD,
    subject: 'Contrato renovado',
    from: 'Ana Souza',
    snippet: 'Segue o contrato assinado para o próximo ano.',
    at: NOW - 50 * MIN,
    unread: false,
    starred: true,
    inbox: true,
    count: 2,
  },
  {
    id: '18c0f1x7ure0002',
    subject: 'Fatura de dezembro',
    from: 'Financeiro',
    snippet: 'A fatura de dezembro já está disponível.',
    at: NOW - 3 * 60 * MIN,
    unread: true,
    starred: false,
    inbox: true,
    count: 1,
  },
  {
    id: '18c0f1x7ure0003',
    subject: 'Convite: revisão trimestral',
    from: 'Bruno Lima',
    snippet: 'Você foi convidado para a revisão trimestral.',
    at: NOW - 3 * 24 * 60 * MIN,
    unread: false,
    starred: false,
    inbox: true,
    count: 1,
  },
]
const MAIL_MESSAGES = [
  {
    id: 'm1',
    from: 'Ana Souza',
    fromEmail: 'ana@cliente.com',
    to: MAIL_EMAIL,
    cc: '',
    at: NOW - 2 * 60 * MIN,
    text: 'Oi, tudo bem?\n\nSegue o contrato assinado para o próximo ano.\n\nAbraços,\nAna',
    attachments: [{ id: '1', name: 'contrato-2027.pdf', size: 182_000 }],
    unread: false,
  },
  {
    id: 'm2',
    from: 'Fixture',
    fromEmail: MAIL_EMAIL,
    to: 'ana@cliente.com',
    cc: '',
    at: NOW - 50 * MIN,
    text: 'Recebido, obrigado!',
    attachments: [],
    unread: false,
  },
]
const MAIL_URL = `https://mail.google.com/mail/u/${MAIL_EMAIL}/#all/${MAIL_THREAD}`
const cxMailThread = {
  id: MAIL_THREAD,
  subject: 'Contrato renovado',
  url: MAIL_URL,
  labels: ['INBOX', 'STARRED'],
  messages: MAIL_MESSAGES.map((m) => ({ ...m, html: null, attachments: m.attachments.map((a) => ({ name: a.name })) })),
}
// Monday 00:00 of this week, local time, as both calendars count weeks.
const MONDAY = (() => {
  const d = new Date(NOW)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
})()
const at = (day: number, hour: number, minute = 0) => MONDAY + day * 24 * 60 * MIN + (hour * 60 + minute) * MIN
const EVENTS = [
  { id: 'ev1', title: 'Daily', start: at(0, 9, 30), end: at(0, 9, 45), meet: true, attendees: 6 },
  { id: 'ev2', title: 'Revisão de contrato', start: at(1, 14), end: at(1, 15), meet: false, attendees: 2 },
  { id: 'ev3', title: 'Feriado interno', start: at(2, 0), end: at(3, 0), meet: false, attendees: 0, allDay: true },
  { id: 'ev4', title: 'Planejamento', start: at(3, 10), end: at(3, 11, 30), meet: true, attendees: 4 },
].map((e) => ({
  id: e.id,
  title: e.title,
  start: e.start,
  end: e.end,
  allDay: e.allDay ?? false,
  meetUrl: e.meet ? 'https://meet.google.com/abc-defg-hij' : null,
  htmlLink: `https://calendar.google.com/event?eid=${e.id}`,
  organizer: MAIL_EMAIL,
  attendees: e.attendees,
  location: null,
  response: null,
  description: null,
}))

const cxSnapshot = {
  terminals: TERMINALS.map(cxTerminal),
  prefs: {
    taskNames: NAMES,
    taskOrder: TERMINALS.map((t) => t.id),
    sections: SECTIONS.map((s) => ({
      id: s.id,
      name: s.name,
      members: s.members,
      routine: s.routine ? s.members.map((id) => ({ id })) : [],
      autoOpen: false,
    })),
  },
  slots: [],
  tasks: IS_BOARD_TASK
    ? [
        {
          tag: BOARD_TASK,
          title: null,
          terminals: [{ terminalId: MODAL, isOnline: true, isWorking: false, isCurrent: true }],
          turns: CONVERSATION.length,
          lastAt: NOW - MIN,
          pullRequests: [],
        },
      ]
    : [],
  engineTasks: BOARD.map(cxRun),
  linear: Object.fromEntries(BOARD.map((c) => [c.tag, { title: c.title }])),
  project: { name: FIXTURE.project },
  ...(PROJECT_ACT
    ? {
        launcher: {
          defaultId: FIXTURE.key,
          projects: LAUNCHER.map(({ key, startCommands, ...p }) => ({ id: key, ...p, startupCommands: startCommands })),
        },
      }
    : {}),
  machine: {
    cpuPct: FIXTURE.cpuPct,
    cpuCount: FIXTURE.cpuCount,
    memoryUsedBytes: FIXTURE.used,
    memoryTotalBytes: FIXTURE.total,
  },
  // The composer's "Whisper nuvem" chip (DevRounds: a ready transcriber that is not local).
  voice: { provider: 'cloud', usedNeurons: 120, limit: 10_000 },
}

// The Agentes board (`--hash architect`, P5-T53): one item per section, written once and shaped for each side (cx-env
// `/api/board` items with `links`, DevRounds `/architect` items with the tag and block on the item). cx-env's flow runs
// are numbered; DevRounds' are uuids, so the "Fluxo #" button reads differently on purpose.
const ARCHITECT = (() => {
  const H = 60 * MIN
  const rows = [
    {
      id: 'it-1',
      title: 'Botão de salvar some no tema claro',
      text: 'O botão some no tema claro da tela de ajustes.',
      kind: 'bug',
      status: 'new',
      created: 5 * MIN,
    },
    {
      id: 'it-2',
      title: 'Ordenar a lista de PRs por CI',
      text: 'Pôr as PRs com CI vermelho no topo.',
      kind: 'feature',
      status: 'plan_ready',
      created: 40 * MIN,
      route: true,
    },
    {
      id: 'it-3',
      title: 'Por que o gate demora 9 minutos?',
      text: 'O gate ficou lento desde ontem.',
      kind: 'question',
      status: 'needs_input',
      created: 2 * H,
    },
    {
      id: 'it-4',
      title: 'Corrigir o scroll do painel',
      text: 'O painel pula ao receber mensagem.',
      kind: 'bug',
      status: 'in_terminal',
      created: 3 * H,
      run: true,
    },
    {
      id: 'it-5',
      title: 'Trocar o ícone de Slots',
      text: 'Ícone novo para Slots.',
      kind: 'visual',
      status: 'pr_open',
      created: 5 * H,
      pr: 41,
    },
    {
      id: 'it-6',
      title: 'Limpar worktrees antigas',
      text: 'Apagar as worktrees já mergeadas.',
      kind: 'chore',
      status: 'done',
      created: 26 * H,
    },
  ]
  const at = (ago: number) => NOW - ago
  const pr = (n: number) => ({ number: n, url: null, state: 'open', ci: 'pending', title: 'Trocar o ícone de Slots' })
  const reason = 'Mudança pequena e isolada: um terminal novo resolve.'
  const cxItems = rows.map((r) => ({
    id: r.id,
    title: r.title,
    text: r.text,
    kind: r.kind,
    status: r.status,
    createdAt: at(r.created),
    updatedAt: at(r.created - MIN),
    deliveredAt: r.status === 'new' ? null : at(r.created),
    attachments: [],
    thread: [],
    hasPlan: false,
    proposedRoute: r.route ? { kind: 'new', reason } : null,
    links: { tag: r.pr ? 'DR-41' : null, pullRequest: r.pr ?? null },
    pr: r.pr ? pr(r.pr) : null,
    run: r.run ? { id: 12, status: 'running' } : null,
  }))
  const drItems = rows.map((r) => ({
    id: r.id,
    title: r.title,
    text: r.text,
    kind: r.kind,
    status: r.status,
    createdAt: at(r.created),
    updatedAt: at(r.created - MIN),
    deliveredAt: r.status === 'new' ? null : at(r.created),
    attachments: [],
    thread: [],
    plan: null,
    proposedRoute: r.route ? { kind: 'new', reason } : null,
    run: r.run ? { id: '1f2e3d4c-0000-4000-8000-000000000012', status: 'running' } : null,
    pr: r.pr ? { ...pr(r.pr), ci: 'pending' } : null,
    tag: r.pr ? 'DR-41' : null,
    blockedReason: null,
  }))
  const open = rows.filter((r) => r.status !== 'done' && r.status !== 'discarded').length
  return {
    cx: { items: cxItems, summary: { version: 1, open, architect: null, recentChildren: [], autoRun: false } },
    dr: { items: drItems, summary: { open, triager: null, autoRun: false, triageFlow: true } },
  }
})()
// Projetos (`--hash linear`, `linear/mine`; P5-T54): Linear's projects and my open cards, the same JSON on both sides
// (cx-env `/api/linear/*` + the snapshot's `linearMine`, DevRounds' hub reads `linear_*`, ported from it).
const LINEAR = (() => {
  const teams = [
    { id: 'team-dr', key: 'DR', name: 'DevRounds' },
    { id: 'team-ops', key: 'OPS', name: 'Operações' },
  ]
  const year = new Date(NOW).getFullYear()
  const project = (
    n: number,
    name: string,
    state: [string, string, string],
    progress: number,
    counts: number[],
    team: number[],
    target: string | null,
  ) => {
    const [backlog, unstarted, started, completed, canceled] = counts
    return {
      id: `0000000${n}-0000-4000-8000-00000000000${n}`,
      name,
      state: state[0],
      stateType: state[1],
      stateColor: state[2],
      progress,
      targetDate: target,
      counts: { backlog, unstarted, started, completed, canceled },
      total: counts.reduce((a, b) => a + b, 0),
      partial: false,
      teams: team.map((i) => teams[i]),
    }
  }
  const STARTED: [string, string, string] = ['Em andamento', 'started', '#f2c94c']
  const PLANNED: [string, string, string] = ['Planejado', 'planned', '#bec2c8']
  const projects = [
    project(1, 'Painel V2 pixel perfect', STARTED, 0.62, [2, 3, 4, 12, 1], [0], `${year}-12-19`),
    project(2, 'Gate em 3 minutos', STARTED, 0.35, [1, 4, 2, 4, 0], [0, 1], null),
    project(3, 'Nuvem na VPS', PLANNED, 0.1, [5, 2, 0, 1, 0], [1], `${year + 1}-01-30`),
    project(4, 'Notificações do sistema', STARTED, 0.8, [0, 1, 1, 8, 0], [0], null),
  ]
  const ref = (p: (typeof projects)[number]) => ({
    id: p.id,
    name: p.name,
    state: p.state,
    stateType: p.stateType,
    stateColor: p.stateColor,
    progress: p.progress,
  })
  const DAY = 24 * 60 * MIN
  const issue = (
    tag: string,
    title: string,
    state: [string, string, string],
    priority: number,
    p: number | null,
    labels: [string, string][],
    days: number,
  ) => ({
    tag,
    title,
    url: `https://linear.app/devrounds/issue/${tag.toLowerCase()}`,
    state: state[0],
    stateType: state[1],
    stateColor: state[2],
    priority,
    updatedAt: new Date(NOW - days * DAY).toISOString(),
    project: p === null ? null : ref(projects[p]),
    labels: labels.map(([name, color]) => ({ name, color })),
  })
  const DOING: [string, string, string] = ['In Progress', 'started', '#f2c94c']
  const TODO: [string, string, string] = ['Todo', 'unstarted', '#e2e2e2']
  const BACKLOG: [string, string, string] = ['Backlog', 'backlog', '#bec2c8']
  const BUG: [string, string] = ['Bug', '#eb5757']
  const UI: [string, string] = ['UI', '#5e6ad2']
  const mine = [
    issue('DR-54', 'Copiar a tela Projetos do V1', DOING, 2, 0, [UI], 0),
    issue('DR-52', 'Gate roda os testes em paralelo', DOING, 1, 1, [], 1),
    issue('DR-60', 'Empty states novos', TODO, 3, 0, [UI], 2),
    issue('DR-61', 'Botão Atualizar gira sem parar', TODO, 2, 3, [BUG], 3),
    issue('DR-33', 'Backup antes de cada migração', BACKLOG, 4, 2, [], 6),
    issue('DR-70', 'Atalho de teclado para a busca', BACKLOG, 0, null, [], 9),
  ]
  const loose = mine.filter((i) => i.project === null)
  // The panel's card and its team's options (P5-T66): what cx-env `/api/linear/issue/:tag` and
  // `/api/linear/team-options/:ref` answer and the hub's `linear_issue_detail` / `linear_team_options` return.
  const states = [
    { id: 'st-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8' },
    { id: 'st-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2' },
    { id: 'st-doing', name: 'In Progress', type: 'started', color: '#f2c94c' },
    { id: 'st-done', name: 'Done', type: 'completed', color: '#5e6ad2' },
    { id: 'st-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3' },
  ]
  const options = {
    teamId: 'team-dr',
    states,
    people: [
      { id: 'u-me', name: 'Guilherme', isMe: true },
      { id: 'u-ana', name: 'Ana Souza', isMe: false },
    ],
    labels: [
      { id: 'lb-bug', name: 'Bug', color: '#eb5757' },
      { id: 'lb-ui', name: 'UI', color: '#5e6ad2' },
    ],
    projects: projects.map((p) => ({ id: p.id, name: p.name, color: '#5e6ad2' })),
  }
  const detail = {
    ...mine[0],
    labels: [{ id: 'lb-ui', name: 'UI', color: '#5e6ad2' }],
    description: 'Copiar a tela **Projetos** do cx-env V1 com as escritas.\n\n- trocar estado\n- comentar',
    priorityLabel: 'High',
    stateId: 'st-doing',
    teamId: 'team-dr',
    teamKey: 'DR',
    assigneeId: 'u-me',
    assignee: 'Guilherme',
    comments: [
      { author: 'Ana Souza', body: 'Pode seguir com o *diff*.', createdAt: new Date(NOW - DAY).toISOString() },
    ],
    hasMoreComments: false,
  }
  const overview = {
    scope: 'relevant',
    projects,
    hasMore: false,
    loose: { counts: { backlog: 1, unstarted: 0, started: 0, completed: 0, canceled: 0 }, total: 1, partial: false },
  }
  return {
    overview,
    mine: { issues: mine, hasMore: false },
    loose: { issues: loose, hasMore: false },
    cxMine: { status: 'ready', issues: mine, hasMore: false, at: NOW, retryInMs: null, error: null },
    detail,
    options,
    reads: {
      linear_projects_overview: overview,
      linear_my_open_issues: { issues: mine, hasMore: false },
      linear_loose_issues: { issues: loose, hasMore: false },
      linear_issue_detail: detail,
      linear_team_options: options,
    } as Record<string, unknown>,
  }
})()
// The Tarefas modal's card on the cx-env side: the plan task as a Linear issue (same title and state, nobody on it, no
// description or comments), so column 1 compares the same values.
const BOARD_ISSUE = {
  ...LINEAR.detail,
  tag: BOARD_TASK,
  title: 'Terminais screen copied from the V2',
  state: 'Em andamento',
  stateColor: null,
  stateId: null,
  assignee: null,
  assigneeId: null,
  priority: 0,
  project: null,
  labels: [],
  description: '',
  comments: [],
}
// The PRs settings (`--hash prs/ajustes`; P5-T111), the same on both sides: two prefixes routed, Ana's id known on
// save and Bia's not yet, one channel with its own mentions.
const SETTINGS = {
  channels: { FLOWS: 'dev-ops', PLAT: 'dev-review' } as Record<string, string>,
  mentions: [
    { name: 'Ana Lima', id: 'U02' },
    { name: 'Bia Reis', id: null },
  ],
  channelMentions: { 'dev-ops': [{ name: 'Ana Lima', id: 'U02' }] },
}

// PRs (`--hash prs`, `prs/104`; P5-T56): five pull requests, one per section and state the list draws: a stalled red CI,
// one being fixed by a live run, an approved one with its RFR and a finished round, a conflicting one pushed 10 minutes
// ago (the detail's), one merged yesterday. cx-env's rows (pr-panel.ts PrRow) and DevRounds' PullRequestView from one list.
const PRS = (() => {
  const min = 60_000
  const hour = 60 * min
  const list = [
    {
      n: 101,
      tag: 'FLOWS-3301',
      title: 'FLOWS-3301 Corrige o reenvio do webhook',
      state: 'open',
      ci: 'red',
      human: null,
      conflict: false,
      head: 2 * hour,
      live: null,
      last: null,
      post: null,
    },
    {
      n: 102,
      tag: 'FLOWS-3302',
      title: 'FLOWS-3302 Ajusta o cache do quadro',
      state: 'open',
      ci: 'pending',
      human: null,
      conflict: false,
      head: 20 * min,
      live: 5 * min,
      last: null,
      post: null,
    },
    {
      n: 103,
      tag: 'PLAT-1100',
      title: 'PLAT-1100 Novo filtro de PRs',
      state: 'open',
      ci: 'green',
      human: 'approved',
      conflict: false,
      head: 4 * hour,
      live: null,
      last: 3 * hour,
      post: hour,
    },
    {
      n: 104,
      tag: null,
      title: 'Atualiza as dependências do painel',
      state: 'open',
      ci: 'green',
      human: 'changes',
      conflict: true,
      head: 10 * min,
      live: null,
      last: null,
      post: null,
    },
    {
      n: 105,
      tag: 'DESIGN-300',
      title: 'DESIGN-300 Ícones do menu',
      state: 'merged',
      ci: 'green',
      human: 'approved',
      conflict: false,
      head: 26 * hour,
      live: null,
      last: null,
      post: null,
    },
  ] as const
  // What the review graph tells (P5-T78): kody's verdict, open threads, the people behind the human review, failing checks.
  const nobody = { approved: [] as string[], changes: [] as string[] }
  const REVIEW: Record<
    number,
    { kody: string; threads: { kody: number; human: number }; reviewers: typeof nobody; failing: string[] }
  > = {
    101: { kody: 'changes', threads: { kody: 2, human: 0 }, reviewers: nobody, failing: ['lint', 'test-web'] },
    102: { kody: 'pending', threads: { kody: 0, human: 0 }, reviewers: nobody, failing: [] },
    103: {
      kody: 'approved',
      threads: { kody: 0, human: 0 },
      reviewers: { approved: ['Ana Lima'], changes: [] },
      failing: [],
    },
    104: {
      kody: 'commented',
      threads: { kody: 0, human: 1 },
      reviewers: { approved: [], changes: ['Bruno Reis'] },
      failing: [],
    },
    105: {
      kody: 'approved',
      threads: { kody: 0, human: 0 },
      reviewers: { approved: ['Ana Lima'], changes: [] },
      failing: [],
    },
  }
  const cx = list.map((p) => ({
    pr: p.n,
    tag: p.tag,
    title: p.title,
    state: p.state,
    draft: false,
    url: prUrl(p.n),
    branch: `feature-${p.n}`,
    ci: { state: p.ci, failing: REVIEW[p.n].failing },
    pendingChecks: p.ci === 'pending' ? 1 : 0,
    kody: REVIEW[p.n].kody,
    threads: REVIEW[p.n].threads,
    human: p.human,
    reviewers: REVIEW[p.n].reviewers,
    conflict: p.conflict,
    headAt: NOW - p.head,
    updatedAt: NOW - p.head,
    live: p.live === null ? null : { runId: p.n },
    round: p.live === null ? null : { phase: 'running', runId: p.n, startedAt: NOW - p.live, actor: 'human' },
    lastRound:
      p.last === null
        ? null
        : { status: 'done', runId: p.n, startedAt: NOW - p.last - 10 * min, endedAt: NOW - p.last, reason: null },
    posts:
      p.post === null
        ? []
        : [
            {
              kind: 'channel',
              channelName: 'dev-review',
              permalink: 'https://slack.com/archives/C1/p1',
              postedAt: NOW - p.post,
            },
          ],
    posted: p.post !== null,
    channel: p.tag === null ? null : (SETTINGS.channels[p.tag.split('-')[0] as string] ?? null),
    channelBy: p.tag !== null && SETTINGS.channels[p.tag.split('-')[0] as string] ? 'tag' : null,
  }))
  const iso = (ago: number) => new Date(NOW - ago).toISOString()
  const dr = list.map((p) => ({
    id: prId(p.n),
    provider: 'github',
    repo: REPO,
    number: p.n,
    title: p.title,
    state: p.state,
    draft: false,
    headRef: `feature-${p.n}`,
    headSha: 'a'.repeat(40),
    baseRef: 'main',
    ci: p.ci === 'green' ? 'success' : p.ci === 'red' ? 'failure' : 'pending',
    checks: { success: p.ci === 'green' ? 3 : 2, failure: p.ci === 'red' ? 2 : 0, pending: p.ci === 'pending' ? 1 : 0 },
    review: p.human === 'changes' ? 'changes_requested' : p.human,
    mergeable: !p.conflict,
    behind: false,
    labels: [],
    url: prUrl(p.n),
    task: null,
    taskTitle: null,
    taskState: null,
    flowRuns: [
      ...(p.live === null
        ? []
        : [{ id: `run-${p.n}`, flow: 'pr-round', state: 'running', startedAt: iso(p.live), endedAt: null }]),
      ...(p.last === null
        ? []
        : [
            {
              id: `run-${p.n}`,
              flow: 'pr-round',
              state: 'done',
              startedAt: iso(p.last + 10 * min),
              endedAt: iso(p.last),
            },
          ]),
    ],
    lastEvent: null,
    sourceUpdatedAt: iso(p.head),
    lastEventAt: iso(p.head),
    lastReviewPost:
      p.post === null
        ? null
        : { conversation: 'C1', label: '#dev-review', url: 'https://slack.com/archives/C1/p1', postedAt: iso(p.post) },
    reviewPosts:
      p.post === null
        ? []
        : [
            {
              conversation: 'C1',
              label: '#dev-review',
              url: 'https://slack.com/archives/C1/p1',
              postedAt: iso(p.post),
            },
          ],
    detail: { ...REVIEW[p.n], headAt: iso(p.head) },
  }))
  // #101 and #104 change the same file and #104 conflicts with its base. cx-env names the base conflict's files; the
  // DevRounds map only knows the host's mergeable false, so the fixture's trunk conflict lists none on both sides.
  const FILE = 'web/src/app.ts'
  const cxConflicts = {
    prs: [
      { number: 101, tag: 'FLOWS-3301', ready: false },
      { number: 104, tag: null, ready: false },
    ],
    conflicts: [{ a: 101, b: 104, files: [FILE] }],
    trunkConflicts: [{ pr: 104, files: [] }],
    order: [101, 104],
    at: NOW,
  }
  const conflictPull = (n: number, mergeable: boolean) => ({
    id: prId(n),
    repo: REPO,
    number: n,
    title: null,
    mergeable,
    ready: false,
    files: 1,
    truncated: false,
  })
  const drConflicts = {
    pullRequests: [conflictPull(101, true), conflictPull(104, false)],
    overlaps: [{ a: prId(101), b: prId(104), files: [FILE], more: 0 }],
    order: [prId(101), prId(104)],
    skipped: [],
  }
  // The Slack lists of the composer (P5-T112): cx-env's /api/prs/channels and /people, DevRounds' messaging directory.
  const directory = {
    channels: [
      { id: 'C1', name: 'dev-review', private: false },
      { id: 'C2', name: 'dev-ops', private: true },
    ],
    people: [
      { id: 'U02', name: 'Ana Lima', realName: 'Ana Lima', handle: 'ana' },
      { id: 'U03', name: 'Bia Reis', realName: 'Bia Reis', handle: 'bia' },
    ],
  }
  const cxChannels = directory.channels.map((c) => ({ id: c.id, name: c.name, isPrivate: c.private, isMember: true }))
  return { cx, dr, detail: 104, cxConflicts, drConflicts, directory, cxChannels }
})()

// Gatilhos (`--hash gatilhos`, `gatilhos/ci-vermelho`; P5-T56): one trigger on, one off. The on one fired twice (a run
// done, a run parked) and was throttled once in the last two days.
const TRIGGERS = (() => {
  const hour = 3_600_000
  const two = (n: number) => String(n).padStart(2, '0')
  // traceWhen of a moment more than a day old: `27/10 07:05`.
  const dayHm = (ms: number) => {
    const d = new Date(ms)
    return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`
  }
  const fires = [
    { ago: 2 * hour, cx: 'emitted', dr: 'started', run: 'done' },
    { ago: 5 * hour, cx: 'skipped', dr: 'throttled', run: null },
    { ago: 26 * hour, cx: 'emitted', dr: 'started', run: 'parked' },
  ] as const
  const on = { provider: 'github', event: 'check_suite', actions: ['completed'] }
  const off = { provider: 'github', event: 'pull_request', actions: ['closed'] }
  const legend = (o: typeof on) => `${o.provider} ${o.event} (${o.actions.join(', ')})`
  const cxList = [
    {
      name: 'ci-vermelho',
      type: 'event',
      status: 'active',
      emit: 'flow:fix-ci',
      lastFireAt: NOW - 2 * hour,
      pending: 0,
      detail: legend(on),
    },
    {
      name: 'pr-fechada',
      type: 'event',
      status: 'disabled',
      emit: 'flow:cleanup',
      lastFireAt: null,
      pending: 0,
      detail: legend(off),
    },
  ]
  const days = 14
  const perDay = Array.from({ length: days }, (_, i) => {
    const start = NOW - (days - i) * 24 * hour
    const counts: Record<string, number> = {}
    for (const f of fires)
      if (NOW - f.ago > start && NOW - f.ago <= start + 24 * hour) counts[f.cx] = (counts[f.cx] ?? 0) + 1
    return { start, counts }
  })
  const cxDetail = {
    ...cxList[0],
    detail: null,
    version: '3',
    builtin: false,
    lastPollAt: null,
    nextDueAt: null,
    paused: null,
    lastError: null,
    // DevRounds puts what its trigger is set with in this slot ("Regras"; P5-T79): the same rows on both sides.
    counters: {
      Evento: legend(on),
      Task: 'linked',
      'Limite por hora': '2',
      'Espera (debounce)': 'nenhuma',
      'Alterado por': `Fixture · ${dayHm(NOW - 72 * hour)}`,
    },
    // 4-digit run ids: a DevRounds run's uuid starts with them and prints the same `#1207` (runRef).
    fires: fires.map((f, i) => ({
      createdAt: NOW - f.ago,
      status: f.cx,
      runId: f.run ? 1207 - i : null,
      jobId: null,
      occurrences: 1,
      error: null,
    })),
  }
  const LATENCY = { p50: 41_000, p90: 185_000 }
  const cxStats = {
    total: 3,
    perDay,
    byStatus: { emitted: 2, skipped: 1 },
    latencyP50Ms: LATENCY.p50,
    latencyP90Ms: LATENCY.p90,
    occurrences: 3,
    runOutcomes: { done: 1, parked: 1 },
  }
  const drStats = {
    days,
    total: 3,
    occurrences: 3,
    byOutcome: { started: 2, throttled: 1 },
    perDay: Array.from({ length: days }, (_, i) => {
      const start = NOW - (days - i) * 24 * hour
      const counts: Record<string, number> = {}
      for (const f of fires)
        if (NOW - f.ago > start && NOW - f.ago <= start + 24 * hour) counts[f.dr] = (counts[f.dr] ?? 0) + 1
      return { start, counts }
    }),
    latencyP50Ms: LATENCY.p50,
    latencyP90Ms: LATENCY.p90,
    runOutcomes: { done: 1, parked: 1 },
    lastEventAt: null,
    nextDueAt: null,
  }
  const view = (key: string, flow: string, o: typeof on, enabled: boolean, last: number | null) => ({
    key,
    flow,
    on: o,
    task: 'linked',
    throttlePerH: 2,
    debounceS: 0,
    enabled,
    updatedBy: 'Fixture',
    updatedAt: new Date(NOW - 72 * hour).toISOString(),
    flowVersion: 3,
    fires24h: 2,
    pending: 0,
    lastFire:
      last === null
        ? null
        : {
            at: new Date(NOW - last).toISOString(),
            subject: `github:${REPO}#101`,
            outcome: 'started',
            errorCode: null,
          },
  })
  const drList = [view('ci-vermelho', 'fix-ci', on, true, 2 * hour), view('pr-fechada', 'cleanup', off, false, null)]
  const drDetail = {
    trigger: drList[0],
    fires: fires.map((f, i) => ({
      id: `fire-${i}`,
      at: new Date(NOW - f.ago).toISOString(),
      subject: `github:${REPO}#101`,
      outcome: f.dr,
      errorCode: null,
      errorData: null,
      dueAt: null,
      delivery: { event: 'check_suite', action: 'completed', repo: REPO },
      task: null,
      flowRun: f.run ? { id: `${1207 - i}0000-0000-4000-8000-000000000000`, version: 3, state: f.run } : null,
    })),
    stats: drStats,
  }
  return { cxList, cxDetail, cxStats, drList, drDetail, name: 'ci-vermelho' }
})()

// Fluxo (`--hash fluxo`, `fluxo/execucoes`, `fluxo/execucoes/run`; P5-T80, P5-T81): one run parked at the gate, one
// running, one done. cx-env's run and job ids are numbers and DevRounds' uuids, so a uuid starts with the number's digits
// and both sides print the same `#1207`. The JSON is the same on both sides apart from the ids and the job states' words.
// Fluxo Alertas' list (F-0058): one of each state the card draws: open high pushed, open low in the digest, resolved.
const ALERTS = [
  {
    id: '43',
    rule: 'queue.stall',
    key: 'stall:executor',
    severity: 'high',
    title: 'Fila executor sem andar',
    body: '3 na fila, nada rodando há 41 min',
    url: '#fluxo/filas/executor',
    openedAt: NOW - 41 * MIN,
    resolvedAt: null,
    notify: 'pushed',
  },
  {
    id: '42',
    rule: 'agent.write',
    key: 'audit:31',
    severity: 'low',
    title: 'agente architect transition P5-T86',
    body: null,
    url: '#fluxo',
    openedAt: NOW - 12 * MIN,
    resolvedAt: null,
    notify: 'digest',
  },
  {
    id: '41',
    rule: 'run.attention',
    key: 'run:1204',
    severity: 'high',
    title: 'Execução #1204 parou: voltas demais',
    body: 'task-to-pr P5-T80 · review reached max_visits 3',
    url: '#fluxo/execucoes/1204',
    openedAt: NOW - 180 * MIN,
    resolvedAt: NOW - 60 * MIN,
    notify: 'event',
  },
]

const FLUXO = (() => {
  const H = 60 * MIN
  const uuid = (n: number) => `${n}0000-0000-4000-8000-000000000000`
  const card = (
    n: number,
    flow: string,
    status: string,
    ago: number,
    input: Record<string, unknown>,
    error: string | null,
  ) => ({
    id: n,
    flow,
    status,
    updatedAt: NOW - ago,
    input,
    outcome: null,
    error,
  })
  const STOP = 'gate vermelho: 2 testes falharam\nweb/src/app/routes.test.ts: fluxo/execucoes'
  const parked = card(1207, 'task-to-pr', 'parked', 2 * H, { tag: 'P5-T80' }, STOP)
  const running = card(1206, 'pr-round', 'running', 20 * MIN, { pr: 104 }, null)
  const done = card(1205, 'task-to-pr', 'done', 26 * H, { tag: 'P5-T79' }, null)
  const all = [running, parked, done]
  const overview = {
    attention: [parked],
    running: [running],
    proposalsOpen: 2,
    queues: [
      { key: 'executor', queued: 3, firing: 0, state: 'active' },
      { key: 'gate', queued: 0, firing: 0, state: 'active' },
    ],
    agents: [{ agent: 'architect', killed: false, tokens24h: 182_000 }],
    globalKill: false,
    alerts: ALERTS.filter((a) => a.resolvedAt === null).map(({ id, rule, title }) => ({ id, rule, title })),
    alertsPaused: false,
    triggers: { total: 2, paused: 1 },
    dispatchPaused: null,
  }
  const digest = {
    digest: {
      totals: { done: 3, parked: 1, needsAttention: 0, cancelled: 0 },
      prs: ['#104'],
      agents: [{ agent: 'architect', tokens: 182_000, usd: 1.84 }],
      failures: [{ class: 'check_red', n: 1 }],
      proposalsOpen: 2,
      alerts: { opened: ALERTS.length },
    },
    sentAt: null,
  }
  const step = (
    seq: number,
    node: string,
    type: string,
    status: string,
    attempt: number,
    failureClass: string | null,
    job: number,
    start: number,
    end: number,
    output: unknown,
    error: string | null,
  ) => ({
    id: seq,
    seq,
    node,
    type,
    status,
    attempt,
    failureClass,
    jobId: job,
    startedAt: NOW - start,
    endedAt: NOW - end,
    output,
    error,
  })
  const steps = [
    step(1, 'implement', 'agent', 'done', 1, null, 3001, 3 * H, 150 * MIN, { branch: 'lane-p5-t80' }, null),
    step(2, 'gate', 'shell', 'failed', 2, 'check_red', 3002, 150 * MIN, 2 * H, null, STOP),
  ]
  const detail = {
    run: {
      id: 1207,
      flow: 'task-to-pr',
      flowVersion: 'v3',
      status: 'parked',
      actor: 'agent:architect',
      createdAt: NOW - 3 * H,
      endedAt: NOW - 2 * H,
      node: 'gate',
      outcome: null,
      error: STOP,
      input: { tag: 'P5-T80' },
      parentRunId: null,
    },
    steps,
    awaitingApproval: false,
    children: [],
    supersededBy: null,
  }
  const job = (n: number, state: string, queue: string, waitMs: number, peakRssMb: number, meanCpuPct: number) => ({
    jobId: n,
    state,
    queue,
    attempts: 1,
    failureClass: null,
    waitMs,
    peakRssMb,
    meanCpuPct,
    samples: [] as Array<[number, number]>,
  })
  const days = 14
  const perDay = Array.from({ length: days }, (_, i) => ({
    start: NOW - (days - i) * 24 * H,
    counts: i % 3 === 0 ? { done: 1 } : i === 12 ? { done: 1, parked: 1 } : {},
  }))
  const flowStats = {
    flow: 'task-to-pr',
    days,
    total: 7,
    successRate: 6 / 7,
    p50Ms: 52 * MIN,
    p90Ms: 95 * MIN,
    perDay,
    durationPerDay: perDay.map((d, i) => (Object.keys(d.counts).length > 0 ? (40 + i * 3) * MIN : null)),
  }
  // `--hash fluxo/fluxos/task-to-pr` (P5-T82): the definition screen reads the flow's stats plus its definition fields.
  const flowDef = (id: (n: number) => number | string) => ({
    ...flowStats,
    definition: {
      version: '3',
      source: 'DevRounds',
      start: 'implement',
      nodes: [{ name: 'implement' }, { name: 'gate' }, { name: 'ship' }],
    },
    byStatus: { done: 6, parked: 1 },
    nodes: [
      { node: 'ship', type: 'shell', n: 6, failed: 0, retries: 0, p50Ms: 4 * MIN, p90Ms: 6 * MIN },
      { node: 'gate', type: 'shell', n: 7, failed: 1, retries: 2, p50Ms: 12 * MIN, p90Ms: 25 * MIN },
      { node: 'implement', type: 'agent', n: 7, failed: 0, retries: 1, p50Ms: 30 * MIN, p90Ms: 55 * MIN },
    ],
    recent: [
      { id: id(1207), status: 'parked', pr: null, tag: 'P5-T80', createdAt: NOW - 3 * H, durationMs: H },
      { id: id(1206), status: 'done', pr: 104, tag: 'P5-T79', createdAt: NOW - 26 * H, durationMs: 52 * MIN },
    ],
    byActor: { 'agent:architect': 5, human: 2 },
    // F-0062: a PR on a recent run, a schedule among the triggers, an outcome code.
    triggers: [
      { name: 'task-ready', type: 'event', status: 'active' },
      { name: 'nightly', type: 'schedule', status: 'disabled' },
    ],
    outcomes: { loop_limit: 1 },
    failureClasses: { check_red: 1 },
    changes: [{ action: 'nova versão', version: '3', at: NOW - 5 * 24 * H, actor: 'agent:architect', reason: null }],
  })
  const drCard = <T extends { id: number }>(x: T) => ({ ...x, id: uuid(x.id) })
  const drSteps = steps.map((s) => ({ ...s, id: `step-${s.seq}`, jobId: uuid(s.jobId) }))
  return {
    cxHash: `fluxo/execucoes/${detail.run.id}`,
    drHash: `fluxo/execucoes/${uuid(detail.run.id)}`,
    cx: {
      overview,
      digest,
      runs: (status: string | null) =>
        status === 'parked,needs_attention' ? [parked] : status ? all.filter((r) => r.status === status) : all,
      detail,
      stats: { jobs: [job(3001, 'done', 'executor', 42_000, 812, 37), job(3002, 'failed', 'gate', 15_000, 1430, 61)] },
      flowStats,
      flowDef: flowDef((n) => n),
    },
    dr: {
      overview: { ...overview, attention: [drCard(parked)], running: [drCard(running)] },
      digest,
      runs: (status: string | null) =>
        (status === 'parked,needs_attention' ? [parked] : status ? all.filter((r) => r.status === status) : all).map(
          drCard,
        ),
      detail: { ...detail, run: drCard(detail.run), steps: drSteps },
      id: uuid(detail.run.id),
      stats: {
        runId: uuid(detail.run.id),
        jobs: [
          { ...job(3001, 'finished', 'executor', 42_000, 812, 37), jobId: uuid(3001) },
          { ...job(3002, 'failed', 'gate', 15_000, 1430, 61), jobId: uuid(3002) },
        ],
      },
      flowStats,
      flowDef: flowDef(uuid),
    },
  }
})()

// The Esteira building task-to-pr (`--hash fluxo/esteira/task-to-pr`, P5-T116: palette, flow panel, plan actions) and
// observing a run (`--hash fluxo/esteira/task-to-pr/run`, P5-T115): run 1207 of task-to-pr parked at the
// gate, drawn on its flow's graph (a trigger, an agent, two commands, the synthetic parked node). The same JSON both
// sides (cx-env's canvas reads the graph and the overlay from its daemon as DevRounds' does); run ids are numbers in
// cx-env and uuids starting with those digits here.
const ESTEIRA = (() => {
  const H = 60 * MIN
  const uuid = (n: number) => `${n}0000-0000-4000-8000-000000000000`
  const node = (id: string, family: string, type: string, subtitle: string, start = false) => ({
    id,
    family,
    type,
    title: id,
    subtitle,
    start,
    def: {},
    position: null,
  })
  const trigger = {
    id: 'trigger:task-ready',
    family: 'trigger',
    type: 'trigger',
    title: 'task-ready',
    subtitle: 'linear issue.ready',
    start: false,
    trigger: { name: 'task-ready', type: 'event', detail: 'linear issue.ready', filter: null },
    position: null,
  }
  const parked = {
    id: '__parked',
    family: 'park',
    type: 'parked',
    title: 'Parada',
    subtitle: 'saída sem ligação: a execução para',
    start: false,
    position: null,
  }
  const edge = (source: string, label: string, target: string, kind: string) => ({
    id: kind === 'trigger' ? `${source}->${target}` : `${source}:${label}`,
    source,
    target,
    label,
    kind,
  })
  const graph = {
    meta: { key: 'task-to-pr' },
    start: 'implement',
    layoutExtra: {},
    nodes: [
      trigger,
      node('implement', 'agent', 'agent', 'implementer · {{input.tag}}', true),
      node('gate', 'shell', 'shell', 'gate · .'),
      node('ship', 'shell', 'shell', 'ship · .'),
      parked,
    ],
    edges: [
      edge('trigger:task-ready', '', 'implement', 'trigger'),
      edge('implement', 'done', 'gate', 'next'),
      edge('gate', 'done', 'ship', 'next'),
      edge('gate', 'failed', '__parked', 'implicit-park'),
      edge('ship', 'failed', '__parked', 'implicit-park'),
    ],
  }
  const run = (id: number | string, n: number, status: string, subject: string, ago: number, node: string | null) => ({
    id,
    flow: 'task-to-pr',
    flowVersion: 'v3',
    status,
    node,
    outcome: null,
    error: status === 'parked' ? 'gate vermelho: 2 testes falharam' : null,
    createdAt: NOW - ago - H,
    updatedAt: NOW - ago,
    endedAt: status === 'running' ? null : NOW - ago,
    subject,
    n,
  })
  const runs = (id: (n: number) => number | string) =>
    [
      run(id(1207), 1207, 'parked', 'P5-T80', 2 * H, 'gate'),
      run(id(1205), 1205, 'done', 'P5-T79', 26 * H, 'ship'),
      run(id(1201), 1201, 'done', 'P5-T78', 50 * H, 'ship'),
    ].map(({ n: _n, ...r }) => r)
  const overlay = {
    nodes: {
      implement: {
        status: 'ok',
        visits: 1,
        attempts: 1,
        durationMs: 30 * MIN,
        outcome: 'done',
        error: null,
        deadlineAt: null,
      },
      gate: {
        status: 'failed',
        visits: 1,
        attempts: 2,
        durationMs: 12 * MIN,
        outcome: 'failed',
        error: 'gate vermelho',
        deadlineAt: null,
      },
    },
    edges: ['trigger:task-ready->implement', 'implement:done', 'gate:failed'],
    terminal: '__parked',
  }
  const view = (id: (n: number) => number | string) => {
    const list = runs(id)
    return {
      flow: { name: 'task-to-pr', version: '3', source: 'file', builtin: false, errors: [] },
      doc: { key: 'task-to-pr', start: 'implement', nodes: {} },
      graph,
      history: { versions: [{ version: '3', createdAt: NOW - 5 * 24 * H, active: true }], audit: [] },
      runs: list,
      run: { run: list[0], steps: [], overlay },
    }
  }
  const flows = {
    flows: [
      {
        name: 'task-to-pr',
        version: '3',
        source: 'file',
        builtin: false,
        errors: [],
        description: null,
        nodes: 3,
        triggers: ['task-ready'],
      },
      {
        name: 'pr-round',
        version: '2',
        source: 'file',
        builtin: false,
        errors: [],
        description: null,
        nodes: 2,
        triggers: [],
      },
    ],
  }
  return {
    cxHash: 'fluxo/esteira/task-to-pr/1207',
    drHash: `fluxo/esteira/task-to-pr/${uuid(1207)}`,
    flows,
    cx: view((n) => n),
    dr: view(uuid),
  }
})()

// Fluxo areas (`--hash fluxo/filas`, `fluxo/filas/executor`, `fluxo/agentes`, `fluxo/agentes/architect`; P5-T110,
// P5-T84). The same JSON both sides; item and run ids are numbers in cx-env and uuids starting with those digits here.
const FLUXO_AREAS = (() => {
  const H = 60 * MIN
  const uuid = (n: number) => `${n}0000-0000-4000-8000-000000000000`
  const queues = {
    queues: [
      { queue: 'executor', state: 'active', counts: { queued: 3, parked: 1 }, active: 2, alerts: [] },
      { queue: 'gates', state: 'paused', counts: { queued: 0, parked: 0 }, active: 0, alerts: [] },
    ],
    dispatchPaused: null,
  }
  const item = (n: number, title: string, state: string, ago: number, waitReason: string | null) => ({
    id: n,
    title,
    tag: null,
    state,
    createdAt: NOW - ago,
    waitReason,
  })
  const items = [
    item(3104, 'claude-task · P5-T110', 'queued', 4 * MIN, 'esperando a próxima tentativa'),
    item(3103, 'claude-task · P5-T84', 'queued', 9 * MIN, null),
    item(3102, 'devrounds-test', 'running', 25 * MIN, null),
    item(3101, 'devrounds-typecheck', 'done', 2 * H, null),
    // Parked (F-0061): Tentar de novo and Cancelar.
    item(3100, 'devrounds-lint', 'parked', 3 * H, null),
  ]
  const queue = {
    queue: 'executor',
    version: null,
    stats: { ...queues.queues[0], oldestWaitSec: 9 * 60 },
    items,
  }
  const card = {
    name: 'architect',
    enabled: true,
    kill: null,
    live: 1,
    last24h: { tokens: 182_000, usd: 1.84, attempts: 6 },
    budget: { tokensPerDay: 400_000, usdPerDay: 5 },
  }
  const agents = {
    agents: [
      card,
      {
        name: 'reviewer',
        enabled: true,
        kill: { actor: 'Guilherme', reason: 'orçamento retido', at: NOW - 3 * H },
        live: 0,
        last24h: { tokens: 41_000, usd: 0.38, attempts: 2 },
        budget: null,
      },
    ],
    globalKill: null,
  }
  const day = (back: number) => new Date(NOW - back * 24 * H).toISOString().slice(0, 10)
  const agent = {
    ...card,
    definition: { role: 'claude-code', model: 'claude-opus-5-5', budget: card.budget },
    globalKill: null,
    daily: [
      { day: day(0), tokens: 182_000, usd: 1.84, attempts: 6 },
      { day: day(1), tokens: 95_000, usd: 0.91, attempts: 3 },
    ],
    usage: [
      { id: 4002, at: NOW - 20 * MIN, tokens: 64_000, costUsd: 0.62, runId: 1207 },
      { id: 4001, at: NOW - 3 * H, tokens: 31_000, costUsd: null, runId: null },
    ],
  }
  // Propostas (`--hash fluxo/propostas`, `fluxo/propostas/12`, `fluxo/propostas/13`; P5-T85, F-0060): numeric ids on
  // both sides; 13 is an agent proposal, whose DevRounds id is a uuid the fixture serves under 13 (the hash is shared).
  const proposalCards = [
    {
      id: 13,
      source: 'agent',
      title: 'Revisar o gate de testes',
      status: 'open',
      agent: 'reviewer',
      kind: 'note',
      at: NOW - 20 * MIN,
    },
    { id: 12, title: 'Convenções v12', status: 'open', agent: 'architect', kind: 'definition', at: NOW - 40 * MIN },
    { id: 11, title: 'Convenções v11', status: 'applied', agent: 'architect', kind: 'definition', at: NOW - 26 * H },
  ]
  const proposals = (status: string | null) => ({
    proposals: status === 'all' ? proposalCards : proposalCards.filter((p) => p.status === 'open'),
  })
  const proposal = {
    ...proposalCards[1],
    task: 'P5-T85',
    runId: null,
    decidedBy: null,
    decidedAt: null,
    decision: null,
    body: { targets: [{ path: 'AGENTS.md' }], rules: [{ id: 'no-raw-sql', title: 'Sem SQL cru', globs: ['**/*.ts'] }] },
  }
  // cx-env's run ids are numbers; DevRounds shows a run uuid's first 4 characters, so it starts with the same 4.
  const agentProposal = (runId: string | number) => ({
    ...proposalCards[0],
    task: null,
    runId,
    decidedBy: null,
    decidedAt: null,
    decision: null,
    body: { text: 'O gate de testes passou com 2 testes pulados; vale olhar antes do próximo merge.' },
  })
  return {
    proposals,
    agentProposal,
    alerts: {
      paused: null,
      alerts: ALERTS,
      devices: [
        {
          id: '7',
          label: 'Windows · Chrome',
          service: 'fcm.googleapis.com',
          lastError: null,
          lastOkAt: NOW - 2 * H,
          prefs: {
            muted: ['queue.stall'],
            digestOnly: false,
            quiet: { from: '22:00', to: '07:00' },
            wakeForHealth: true,
          },
        },
        {
          id: '8',
          label: 'iPhone · Safari',
          service: 'web.push.apple.com',
          lastError: 'falhou',
          lastOkAt: null,
          prefs: null,
        },
      ],
    },
    activity: {
      audit: [
        { id: '31', at: NOW - 12 * MIN, actor: 'agent:architect', action: 'transition', kind: 'task', name: 'P5-T86' },
        {
          id: '30',
          at: NOW - 50 * MIN,
          actor: 'agent:reviewer',
          action: 'check_criterion',
          kind: 'task',
          name: 'P5-T85',
        },
      ],
    },
    proposal,
    cx: { queues, queue, agents, agent },
    dr: {
      queues,
      queue: { ...queue, items: items.map((x) => ({ ...x, id: uuid(x.id) })) },
      agents,
      agent: {
        ...agent,
        usage: agent.usage.map((u) => ({ ...u, id: uuid(u.id), runId: u.runId === null ? null : uuid(u.runId) })),
      },
    },
  }
})()

// Atividade (`--hash trace`, `trace/run`; P5-T55): cx-env's Rastro reads `/api/trace/*`, DevRounds the same JSON off its
// flow runs. cx-env's run ids are numbers and DevRounds' uuids, so a uuid starts with the number's digits and both
// sides print the same `#1200` in "Execuções desta TAG".
const TRACE = (() => {
  const H = 60 * MIN
  const tok = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
  })
  const uuid = (n: number) => `${n}0000-0000-4000-8000-000000000000`
  const row = (
    n: number,
    tag: string,
    pipeline: string,
    runStatus: string,
    taskStatus: string,
    startedAgo: number,
    durationMs: number,
    output: number,
  ) => ({
    n,
    tag,
    pipeline,
    mode: 'auto',
    status: runStatus,
    runStatus,
    taskStatus,
    chainStatus: null,
    startedAt: NOW - startedAgo,
    lastSignalAt: NOW - startedAgo + durationMs,
    durationMs,
    total: tok(output * 4, output, output * 30, output * 2),
    stepCount: 4,
    sessionCount: 1,
  })
  const rows = [
    row(1201, 'DR-201', 'work', 'running', 'running', 25 * MIN, 23 * MIN, 41_200),
    row(1200, 'DR-198', 'ship', 'shipped', 'shipped', 2 * H, 38 * MIN, 18_900),
    row(1199, 'DR-198', 'work', 'ready', 'shipped', 4 * H, 72 * MIN, 96_400),
    row(1198, 'DR-190', 'work', 'failed', 'failed', 6 * H, 31 * MIN, 22_700),
    row(1196, 'DR-180', 'ship', 'shipped', 'shipped', 26 * H, 44 * MIN, 15_300),
  ]
  const runRow = rows[1]
  const steps = [
    ['preflight', 0, 4 * MIN, 'ok', 2_100],
    ['rebase', 4 * MIN, 7 * MIN, 'ok', 900],
    ['tests', 7 * MIN, 29 * MIN, 'fail', 6_800],
    ['tests', 29 * MIN, 34 * MIN, 'ok', 3_400],
    ['open-pr', 34 * MIN, 38 * MIN, 'ok', 5_700],
  ] as const
  const trace = (id: number | string) => ({
    run: {
      id,
      tag: runRow.tag,
      pipeline: runRow.pipeline,
      mode: 'auto',
      branch: 'ganim/dr-198-trace-screen',
      startedAt: runRow.startedAt,
      endedAt: runRow.startedAt + runRow.durationMs,
    },
    status: 'shipped',
    lastActivityAt: runRow.lastSignalAt,
    lastSignalAt: runRow.lastSignalAt,
    endAt: runRow.startedAt + runRow.durationMs,
    sessions: ['7f3c2a91-5b1e-4c8a-9d2f-1e0a6b4c3d21'],
    sessionUsage: [
      { sessionId: '7f3c2a91-5b1e-4c8a-9d2f-1e0a6b4c3d21', output: 18_900, subagentOutput: 0, subagents: 0 },
    ],
    steps: steps.map(([name, from, to, status, output], i) => ({
      id: `${id}-${i}`,
      name,
      startedAt: runRow.startedAt + from,
      endedAt: runRow.startedAt + to,
      status,
      exitCode: status === 'fail' ? 1 : null,
      detail:
        status === 'fail'
          ? 'web/src/app/routes.test.ts: every nav route has a home\n  AssertionError: trace has no home'
          : null,
      tokens: tok(output * 4, output, output * 30, output * 2),
      subagentTokens: tok(0, 0, 0, 0),
    })),
    unattributed: tok(0, 0, 0, 0),
    total: runRow.total,
  })
  const stat = (step: string, p50: number, p90: number, failRate: number) => ({
    pipeline: 'ship',
    step,
    n: 24,
    p50Ms: p50 * MIN,
    p90Ms: p90 * MIN,
    failRate,
    meanOutput: 3_000,
    meanInput: 12_000,
  })
  const stats = [
    stat('preflight', 3, 6, 0),
    stat('rebase', 2, 5, 0.02),
    stat('tests', 14, 26, 0.08),
    stat('open-pr', 3, 4, 0),
  ]
  const cxRows = rows.map(({ n, ...r }) => ({ ...r, id: n }))
  const drRows = rows.map(({ n, ...r }) => ({ ...r, id: uuid(n) }))
  // The Tarefas modal's task reads DR-198's tries as its own (`?tag=P5-T45`).
  const tries = <T extends { tag: string }>(all: T[]) =>
    all.filter((r) => r.tag === BOARD_TASK_TRACE).map((r) => ({ ...r, tag: BOARD_TASK }))
  const byTag = <T extends { tag: string }>(all: T[], tag: string | null) =>
    tag === null ? all : IS_BOARD_TASK && tag === BOARD_TASK ? tries(all) : all.filter((r) => r.tag === tag)
  return {
    cxRows,
    drRows,
    byTag,
    cxRun: trace(runRow.n),
    drRun: trace(uuid(runRow.n)),
    stats,
    cxHash: `trace/${runRow.n}`,
    drHash: `trace/${uuid(runRow.n)}`,
    drId: uuid(runRow.n),
  }
})()

// Computador, Slots, Fila and Worktrees (`--hash system|slots|queue|worktrees`, P5-T57): one machine, three slots and
// five runs, written once and shaped for each side: cx-env's snapshot pieces and `/api/worktrees`, DevRounds'
// `/api/system`, environments, runs, queues and pull requests. A run's id starts with the number cx-env shows for the
// job (`#8120`), so both cards read the same.
const MACHINE = (() => {
  const runId = (n: number) => `${n}0000-0000-4000-8000-000000000000`.slice(0, 36)
  const at = (minutes: number) => NOW - minutes * MIN
  const isoAt = (minutes: number) => new Date(at(minutes)).toISOString()
  const cats = [
    { category: 'system', bytes: 3.1 * GIB, processes: 180, label: 'Windows e serviços', kind: 'fixed' },
    { category: 'agents', bytes: 1.2 * GIB, processes: 8, label: 'Sessões de agente', kind: 'fixed' },
    { category: 'apps', bytes: 0.9 * GIB, processes: 60, label: 'Outros programas', kind: 'fixed' },
    { category: 'containers', bytes: 0.6 * GIB, processes: 12, label: 'Containers e VMs', kind: 'fixed' },
    { category: 'browsers', bytes: 0.5 * GIB, processes: 30, label: 'Navegadores', kind: 'fixed' },
    { category: 'lanes', bytes: 0.4 * GIB, processes: 20, label: 'Lanes de dev', kind: 'temporary' },
    { category: 'runs', bytes: 0.3 * GIB, processes: 4, label: 'Runs', kind: 'temporary' },
    { category: 'node', bytes: 0.2 * GIB, processes: 6, label: 'Node', kind: 'temporary' },
  ]
  const top = [
    { name: 'MsMpEng.exe', category: 'system', bytes: 0.8 * GIB, processes: 1 },
    { name: 'claude.exe', category: 'agents', bytes: 0.7 * GIB, processes: 3 },
    { name: 'vmmemWSL', category: 'containers', bytes: 0.6 * GIB, processes: 1 },
    { name: 'msedge.exe', category: 'browsers', bytes: 0.5 * GIB, processes: 30 },
  ]
  const label = (c: string) => cats.find((x) => x.category === c)?.label ?? c
  const checks = [
    { key: 'report', verdict: 'ok', detail: 'last report 5 s ago' },
    { key: 'memory', verdict: 'ok', detail: 'pressure normal, 7.2 GiB of 16.0 GiB in use' },
    { key: 'commit', verdict: 'warn', detail: '82 % of the commit limit (24.0 GiB)' },
  ]
  const CXV = { ok: 'green', warn: 'yellow', bad: 'red' } as Record<string, string>
  // Slots: one running a test run, one with its lane up and idle, one free that ran before.
  const wt = (name: string) => `C:/Users/fixture/WorkTree/${name}`
  const UNHEALTHY_REASON = 'GET /health 503'
  // cx-env's catalog names (adminServices), which DevRounds reads as lane units of the same names.
  const ADMIN_UNITS = ['admin-api', 'admin-web']
  // No pid and 0 bytes: cx-env's services below with no pids, "0 proc · 0 MB".
  const unit = (name: string, port: number) => ({
    name,
    state: 'running',
    urls: [`http://127.0.0.1:${port}`],
    pid: null,
    memoryBytes: 0,
    cpuPct: null,
  })
  const cxService = (name: string, port: number, state: string, reason: string | null) => ({
    name,
    label: name,
    group: 'web',
    pkgDir: state,
    port,
    up: true,
    pids: [],
    memoryBytes: 0,
    cpuPct: null,
    startable: false,
    health: reason === null ? null : 'unhealthy',
    healthDetail: reason,
  })
  const runs = {
    running: { n: 8120, task: 'P5-T57', jobType: 'devrounds-test', state: 'running', queued: 12, cwd: 'a-lane' },
    queuedUrgent: { n: 8131, task: 'P5-T63', jobType: 'devrounds-lint', state: 'queued', queued: 6, urgent: true },
    queued: { n: 8125, task: 'P5-T59', jobType: 'devrounds-typecheck', state: 'queued', queued: 9 },
    done: { n: 8102, task: 'P5-T55', jobType: 'devrounds-test', state: 'finished', queued: 50, finished: 41 },
    failed: {
      n: 8099,
      task: 'P5-T56',
      jobType: 'devrounds-test',
      state: 'failed',
      queued: 70,
      finished: 63,
      error: 'check red: 2 tests failed in web/src/app/routes.test.ts',
    },
  }
  type R = {
    n: number
    task: string
    jobType: string
    state: string
    queued: number
    finished?: number
    urgent?: boolean
    error?: string
  }
  const drRun = (r: R) => ({
    id: runId(r.n),
    state: r.state,
    attempt: 1,
    cause: 'first',
    jobType: r.jobType,
    queue: 'default',
    machine: r.state === 'queued' ? null : 'fixture',
    queuedAt: isoAt(r.queued),
    finishedAt: r.finished === undefined ? null : isoAt(r.finished),
    failureClass: r.state === 'failed' ? 'check_red' : null,
    cachedFrom: null,
    totalMs: null,
    task: r.task,
    prioritizedAt: r.urgent ? isoAt(2) : null,
    failureSummary: r.error ?? null,
  })
  const cxJob = (r: R, slot: number | null, position?: number) => ({
    id: r.n,
    tag: r.task,
    kind: r.jobType,
    state: { finished: 'done', running: 'running', queued: 'queued', failed: 'failed' }[r.state],
    urgent: r.urgent === true,
    slot,
    attempts: 1,
    phase: null,
    updatedAt: at(r.finished ?? r.queued),
    error: r.error ?? null,
    position,
    notBefore: null,
  })
  const all = Object.values(runs) as R[]
  const worktrees = [
    {
      cwd: wt('a-lane'),
      branch: 'lane-p5-t57',
      live: [{ id: runId(8120), jobType: 'devrounds-test', state: 'running', at: isoAt(12), failureSummary: null }],
      lastRun: { id: runId(8120), jobType: 'devrounds-test', state: 'running', at: isoAt(12), failureSummary: null },
      // control-plane up and failing its check: the slot panel's Reiniciar (`--hash slot/1 --act restart`, P5-T122).
      // Its admin units down: cx-env's "Subir admin" (P5-T122).
      units: [
        unit('web', 4100),
        { ...unit('control-plane', 4101), state: 'unhealthy', reason: UNHEALTHY_REASON },
        ...ADMIN_UNITS.map((name) => ({ name, state: 'stopped', urls: [] })),
      ],
    },
    {
      cwd: wt('b-lane'),
      branch: 'lane-p5-t63',
      live: [],
      lastRun: { id: runId(8111), jobType: 'devrounds-lint', state: 'finished', at: isoAt(30), failureSummary: null },
      units: [unit('web', 4200)],
    },
    {
      cwd: wt('c-lane'),
      branch: 'lane-p5-t55',
      live: [],
      lastRun: { id: runId(8102), jobType: 'devrounds-test', state: 'finished', at: isoAt(41), failureSummary: null },
      units: [{ name: 'web', state: 'stopped', urls: [] }],
    },
  ]
  const drEnv = {
    jobTypes: ['devrounds-test', 'devrounds-lint'],
    worktrees: worktrees.map((w) => ({
      id: `fixture:${w.cwd.toLowerCase()}`,
      machineId: 'fixture',
      machine: 'fixture',
      cwd: w.cwd,
      cwdKey: w.cwd.toLowerCase(),
      runs: 3,
      live: w.live,
      lastRun: w.lastRun,
      lastGate: null,
      environment: {
        runId: w.lastRun.id,
        at: w.lastRun.at,
        lane: { reference: w.branch, branch: w.branch, path: w.cwd, state: 'ready', units: w.units },
      },
      disk: null,
      lastActivity: w.lastRun.at,
    })),
  }
  const cxSlots = [
    {
      slot: 1,
      status: 'running',
      tag: 'lane-p5-t57',
      ports: [4100, 4101],
      memoryBytes: 1.2 * GIB,
      processes: 14,
      job: cxJob(runs.running, 1),
      lastJob: null,
      // The lane's two units as cx-env's catalog services: DevRounds' unit state stands in cx-env's package line.
      worktree: wt('a-lane'),
      ownerSource: 'job',
      runtimeState: 'ready',
      unhealthy: 1,
      appUrl: 'http://127.0.0.1:4100',
      services: [
        cxService('web', 4100, 'running', null),
        cxService('control-plane', 4101, 'unhealthy', UNHEALTHY_REASON),
        ...ADMIN_UNITS.map((name) => ({
          ...cxService(name, 0, 'stopped', null),
          port: null,
          up: false,
          startable: true,
        })),
      ],
    },
    { slot: 2, status: 'claimed_idle', tag: 'lane-p5-t63', ports: [4200], memoryBytes: 0, processes: 0, job: null },
    {
      slot: 3,
      status: 'free',
      tag: null,
      ports: [],
      memoryBytes: 0,
      processes: 0,
      job: null,
      lastJob: { id: 8102, tag: 'lane-p5-t55', kind: 'devrounds-test', state: 'done', at: at(41), reason: null },
    },
  ].map((s) => ({
    lastJob: null,
    unhealthy: 0,
    foreignPorts: [],
    externalPorts: [],
    caddyPublished: null,
    services: [],
    worktree: null,
    ownerSource: null,
    mode: null,
    runtimeState: null,
    killable: s.processes > 0,
    ...s,
  }))
  // Worktrees on disk: the running lane, one with an open pull request, one merged (its "Excluir 1", P5-T91), one closed
  // without merge (its own trash button).
  const disk = [
    { path: wt('a-lane'), branch: 'lane-p5-t57', bytes: 2.1 * GIB, last: 12, group: 'in-use', pr: null },
    { path: wt('pr-open'), branch: 'p5-t63-slots', bytes: 1.4 * GIB, last: 90, group: 'open', pr: 412 },
    { path: wt('pr-merged'), branch: 'p5-t57-system', bytes: 1.2 * GIB, last: 600, group: 'merged', pr: 401 },
    { path: wt('pr-closed'), branch: 'p5-t38-machines', bytes: 1.1 * GIB, last: 3000, group: 'closed', pr: 377 },
  ]
  // Docker and one residual tree, the same on both sides (P5-T83/T93): the card, the Otimizar total and the VM tile.
  const residual = {
    pid: 41020,
    name: 'node.exe',
    bytes: 0.4 * GIB,
    processes: 3,
    reason: 'o processo que o abriu já morreu',
    commandLine: 'node C:/code/lanes/old/node_modules/vite/bin/vite.js --port 5180',
  }
  const containers = [
    { name: 'clickmax-postgres', memoryBytes: 0.35 * GIB, memoryLimitBytes: 2 * GIB, cpuPct: 3.2 },
    { name: 'clickmax-rabbitmq', memoryBytes: 0.18 * GIB, memoryLimitBytes: 1 * GIB, cpuPct: 1.1 },
  ]
  const rabbit = { memoryUsedBytes: 0.15 * GIB, memoryLimitBytes: 0.4 * GIB, memAlarm: false, diskAlarm: false }
  const scanned = at(4)
  return {
    cx: {
      machine: {
        cpuPct: FIXTURE.cpuPct,
        cpuCount: FIXTURE.cpuCount,
        memoryUsedBytes: FIXTURE.used,
        memoryTotalBytes: FIXTURE.total,
        dockerVmMemoryBytes: 0.6 * GIB,
        nodeProcesses: 6,
        nodeMemoryBytes: 0.2 * GIB,
        slotsMemoryBytes: 0.7 * GIB,
        consumers: top.map((t) => ({
          label: t.name,
          detail: `${label(t.category)} · ${t.processes} ${t.processes === 1 ? 'processo' : 'processos'}`,
          memoryBytes: t.bytes,
        })),
      },
      daemon: { pid: 4242, startedAt: at(180) },
      slots: cxSlots,
      queue: {
        active: [cxJob(runs.running, 1)],
        queued: [cxJob(runs.queuedUrgent, null, 1), cxJob(runs.queued, null, 2)],
        capacity: 4,
        deadLetter: 0,
        stalls24h: 0,
        humanHoldMs: 0,
      },
      recent: [cxJob(runs.done, 3), cxJob(runs.failed, null)].map((j) => ({ ...j, slot: null })),
      memory: {
        totalBytes: FIXTURE.total,
        usedBytes: FIXTURE.used,
        standbyBytes: 0,
        groups: ['fixed', 'temporary', 'residual', 'cache'].map((kind) => {
          const items = cats.filter((c) => c.kind === kind)
          return {
            kind,
            bytes: items.reduce((a, c) => a + c.bytes, 0),
            items: items.map((c) => ({ label: c.label, detail: `${c.processes} processos`, bytes: c.bytes })),
          }
        }),
        candidates: [residual],
        candidatesBytes: residual.bytes,
        kernel: null,
      },
      docker: { containers, rabbit, rabbitError: null, vmMemoryTotalBytes: 4 * GIB, vmCpus: 4 },
      health: {
        verdict: 'yellow',
        checks: checks.map((c) => ({ name: c.key, verdict: CXV[c.verdict], detail: c.detail })),
      },
      projects: [],
      worktrees: { scannedAt: scanned, scanning: false, cleanup: null },
      ramGateBypassed: false,
      providers: ['legacy'],
      trayAlive: true,
      inventory: {
        status: null,
        inventory: {
          items: disk.map((d) => ({
            path: d.path,
            name: d.path.split('/').pop(),
            branch: d.branch,
            group: d.group,
            pr: d.pr === null ? null : { number: d.pr, url: '#' },
            lastActivity: at(d.last),
            blocked: d.group === 'in-use' || d.group === 'open' ? 'em uso' : null,
            registered: true,
            changes: [],
          })),
        },
      },
    },
    dr: {
      system: {
        queued: 2,
        machines: [
          {
            id: 'fixture',
            name: 'fixture',
            executorVersion: '0.1.0',
            reportAt: new Date(at(0.08)).toISOString(),
            connected: true,
            commands: ['machine-commands', 'reclaim'],
            figures: {
              totalBytes: FIXTURE.total,
              availableBytes: FIXTURE.total - FIXTURE.used,
              commitBytes: 0,
              commitLimitBytes: 0,
              cpuPercent: FIXTURE.cpuPct,
              cpuCount: FIXTURE.cpuCount,
              pressure: 'normal',
              running: 1,
              executorPrivateBytes: 0,
            },
            memory: {
              categories: cats.map(({ category, bytes, processes }) => ({ category, bytes, processes })),
              top,
              reclaim: [{ ...residual, command_line: residual.commandLine }],
            },
            docker: {
              read_at: new Date(at(0.1)).toISOString(),
              vm_memory_bytes: 4 * GIB,
              vm_cpus: 4,
              containers: containers.map((c) => ({
                name: c.name,
                memory_bytes: c.memoryBytes,
                memory_limit_bytes: c.memoryLimitBytes,
                cpu_percent: c.cpuPct,
              })),
              broker: {
                memory_used_bytes: rabbit.memoryUsedBytes,
                memory_limit_bytes: rabbit.memoryLimitBytes,
                memory_alarm: false,
                disk_alarm: false,
              },
              error: null,
              broker_error: null,
            },
            admission: { freeBytes: null, reservedBytes: 0, reserveBytes: null, roomBytes: null, waiting: [] },
            projects: [{ projectKey: FIXTURE.key, runs: 1, privateBytes: 1.2 * GIB, peakBytes: 1.5 * GIB }],
            runs: [{ runId: runId(8120), members: 14, privateBytes: 1.2 * GIB }],
            disk: {
              scanned_at: new Date(scanned).toISOString(),
              duration_ms: 900,
              complete: true,
              volumes: [],
              paths: [],
              worktrees: disk.map((d) => ({
                path: d.path,
                branch: d.branch,
                bytes: d.bytes,
                entries: 1000,
                complete: true,
                runs: 3,
                lastRunAt: isoAt(d.last),
              })),
            },
            health: { verdict: 'warn', checks },
          },
        ],
      },
      env: drEnv,
      runs: (state: string | null) => ({
        runs: all.filter((r) => (state ? r.state === state : true)).map(drRun),
        nextCursor: null,
      }),
      queues: [
        {
          key: 'default',
          priority: 10,
          concurrency: 4,
          machineConcurrency: null,
          paused: false,
          jobTypes: [],
          depth: 2,
          inFlight: 1,
          oldestQueuedAt: isoAt(9),
        },
      ],
      pulls: {
        pullRequests: disk
          .filter((d) => d.pr !== null)
          .map((d) => ({
            id: `pr-${d.pr}`,
            number: d.pr,
            state: d.group,
            headRef: d.branch,
            title: d.branch,
            task: null,
            ci: 'success',
          })),
      },
    },
  }
})()

const V1_HASHES = [
  'architect',
  'architect/new',
  'linear',
  'linear/mine',
  `linear/issue/${LINEAR.detail.tag}`,
  'prs',
  `prs/${PRS.detail}`,
  'prs/ajustes',
  'gatilhos',
  `gatilhos/${TRIGGERS.name}`,
  'fluxo',
  'fluxo/execucoes',
  'fluxo/execucoes/run',
  'fluxo/filas',
  'fluxo/filas/executor',
  'fluxo/agentes',
  'fluxo/agentes/architect',
  'fluxo/propostas',
  'fluxo/propostas/12',
  'fluxo/propostas/13',
  'fluxo/alertas',
  'fluxo/fluxos/task-to-pr',
  'fluxo/esteira/task-to-pr',
  'fluxo/esteira/task-to-pr/run',
  'trace',
  'trace/run',
  'system',
  'slots',
  'slot/1',
  'queue',
  'worktrees',
]
const isTrace = values.hash.startsWith('trace')
const isLinear = values.hash.startsWith('linear')
const isPrs = values.hash.startsWith('prs')
const isTriggers = values.hash.startsWith('gatilhos')
const isFluxo = values.hash.startsWith('fluxo')
// What each machine screen draws once its reads are in.
const MACHINE_READY: Record<string, string> = {
  system: '[data-key="checks"] .row',
  slots: '.slotc .m',
  // The slot panel (P5-T122): its Serviços fold; `--act restart` opens it on the unhealthy unit's Reiniciar.
  'slot/1': '[data-key="up"] details.fold',
  queue: '[data-key="recent"] .job',
  worktrees: '.wtgroup',
}
const isMachine = values.hash in MACHINE_READY
const isV1 = V1_HASHES.includes(values.hash)

// Integrações (#integrations, P5-T52): five cards both sides can draw, in the panel's order. The browser and Linear
// connected with their tools, Sentry missing its token, Slack and Google in use by the panel with no agent tools.
const SINCE = new Date(2026, 10, 30, 10, 0).toISOString()
const KEPT = 'Chave no cofre desde 30/11'
const tool = (name: string, risk: string) => ({ name, risk, description: name })
const INTEGRATIONS = [
  {
    cx: 'browser',
    dr: 'playwright',
    engine: 'browser',
    state: 'connected',
    detail: 'Chromium na máquina do executor',
    secrets: [] as string[],
    missing: [] as string[],
    tools: [
      tool('browser_open', 'read'),
      tool('browser_snapshot', 'read'),
      tool('browser_act', 'write-internal'),
      tool('browser_screenshot', 'write-internal'),
    ],
  },
  {
    cx: 'linear',
    dr: 'linear',
    engine: 'issue-tracking',
    state: 'connected',
    detail: KEPT,
    secrets: ['linear-api-key'],
    missing: [] as string[],
    tools: [
      tool('linear_get_issue', 'read'),
      tool('linear_list_issues', 'read'),
      tool('linear_list_issue_statuses', 'read'),
      tool('linear_save_issue', 'write-internal'),
      tool('linear_save_comment', 'write-internal'),
    ],
  },
  {
    cx: 'sentry',
    dr: 'sentry',
    engine: 'monitoring',
    state: 'disconnected',
    detail: 'Falta no cofre: sentry-token',
    secrets: ['sentry-token'],
    missing: ['sentry-token'],
    tools: [tool('sentry_search_issues', 'read'), tool('sentry_get_issue', 'read')],
  },
  {
    cx: 'slack',
    dr: 'slack',
    engine: 'messaging',
    state: 'connected',
    detail: KEPT,
    secrets: ['slack-token'],
    missing: [] as string[],
    tools: [] as ReturnType<typeof tool>[],
  },
  {
    cx: 'gmail',
    dr: 'google',
    engine: 'mail-calendar',
    state: 'connected',
    detail: `${MAIL_EMAIL} · Gmail e Agenda`,
    secrets: ['google-client-secret', 'google-refresh'],
    missing: [] as string[],
    tools: [] as ReturnType<typeof tool>[],
  },
]
const cxIntegrations = {
  hubUp: true,
  hubError: null,
  integrations: INTEGRATIONS.map((i) => ({
    id: i.cx,
    label: i.cx,
    state: i.state,
    detail: i.detail,
    canConnect: i.cx !== 'browser',
    tools: i.tools.map((t) => ({ name: t.name, risk: t.risk })),
    extra: {},
  })),
}
const drProviders = {
  providers: INTEGRATIONS.map((i) => ({
    engine: i.engine,
    provider: i.dr,
    version: '1.0.0',
    where: i.dr === 'playwright' ? 'machine' : 'control-plane',
    capabilities: [],
    enabled: true,
    config: {},
    configFields: [],
    defaults: {},
    secrets: i.secrets,
    missingSecrets: i.missing,
    notReady: null,
    tools: i.tools,
    lastCall: null,
    calls24h: 0,
    errors24h: 0,
  })),
}
const drSecrets = INTEGRATIONS.flatMap((i) =>
  i.secrets
    .filter((name) => !i.missing.includes(name))
    .map((name) => ({
      name,
      project: null,
      environment: 'default',
      kind: 'value',
      version: 1,
      createdBy: 'fixture',
      createdAt: SINCE,
      rotatedBy: null,
      rotatedAt: null,
      expiresAt: null,
      managedBy: null,
      lastUsedAt: null,
      unused: false,
      grants: [{ kind: 'provider', subject: i.dr, createdBy: 'fixture', createdAt: SINCE }],
    })),
).concat(
  // Configurações › Projeto reads the agent login off the vault list: this project's gateway (url and token), granted
  // to claude-code.
  ['claude-gateway-url', 'claude-gateway-token'].map((name) => ({
    name,
    project: FIXTURE.key,
    environment: 'default',
    kind: 'value',
    version: 1,
    createdBy: 'fixture',
    createdAt: SINCE,
    rotatedBy: null,
    rotatedAt: null,
    expiresAt: null,
    managedBy: null,
    lastUsedAt: null,
    unused: false,
    grants: [{ kind: 'provider', subject: 'claude-code', createdBy: 'fixture', createdAt: SINCE }],
  })),
)

// Métricas (#metricas[/<tab>], P5-T64): one delivery report of 30 days ending today, served to both sides as is (cx-env
// `/api/stats/delivery`, DevRounds `/stats/delivery`), with every section populated so each chart kind is drawn.
const M_MIN = 60_000
const M_HOUR = 60 * M_MIN
const M_DAY = 24 * M_HOUR
const metricsReport = (() => {
  const today = new Date(NOW)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29).getTime()
  const until = start + 30 * M_DAY
  // A repeatable wave per day, so the lines and columns have shape without randomness.
  const wave = (i: number, base: number, amp: number) => Math.max(0, Math.round(base + amp * Math.sin(i / 2.3)))
  const perDay = Array.from({ length: 30 }, (_, i) => {
    const at = new Date(start)
    at.setDate(at.getDate() + i)
    const merged = wave(i, 3, 2)
    return {
      day: `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`,
      start: at.getTime(),
      tasks: wave(i + 1, 4, 2),
      opened: wave(i + 2, 4, 2),
      merged,
      rounds: wave(i + 3, 2, 2),
      conflicts: i % 6 === 0 ? 1 : 0,
      errors: wave(i + 4, 1, 1),
      usd: Math.round((6 + 4 * Math.sin(i / 3)) * 100) / 100,
      cycleP50: merged === 0 ? null : Math.round((2.5 + Math.sin(i / 4)) * M_HOUR),
    }
  })
  const sum = (k: 'tasks' | 'opened' | 'merged' | 'rounds' | 'conflicts' | 'errors' | 'usd') =>
    perDay.reduce((t, d) => t + d[k], 0)
  const merged = sum('merged')
  const opened = sum('opened')
  const usd = Math.round(sum('usd') * 100) / 100
  const summary = (n: number, p50: number, p90: number) => ({ n, avg: Math.round((p50 + p90) / 2), p50, p90 })
  const leadTime = {
    cardToPr: summary(opened, 50 * M_MIN, 2 * M_HOUR),
    prToReady: summary(merged, 40 * M_MIN, 3 * M_HOUR),
    readyToMerge: summary(merged, 25 * M_MIN, 90 * M_MIN),
    approval: summary(merged - 3, 70 * M_MIN, 4 * M_HOUR),
    prToMerge: summary(merged, 80 * M_MIN, 5 * M_HOUR),
    cardToMerge: summary(merged, 2.4 * M_HOUR, 7 * M_HOUR),
  }
  const kpis = {
    prsMerged: merged,
    prsOpened: opened,
    prsOpenAtEnd: 6,
    tasksWorked: sum('tasks'),
    cardToMergeP50: leadTime.cardToMerge.p50,
    cardToMergeP90: leadTime.cardToMerge.p90,
    cardToPrP50: leadTime.cardToPr.p50,
    prToReadyP50: leadTime.prToReady.p50,
    readyToMergeP50: leadTime.readyToMerge.p50,
    rounds: sum('rounds'),
    roundsPerPr: 1.6,
    firstPassRate: 0.42,
    conflictsPerPr: Math.round((sum('conflicts') / opened) * 100) / 100,
    errorsPerPr: Math.round((sum('errors') / opened) * 100) / 100,
    errors: sum('errors'),
    usd,
    usdPerMergedPr: Math.round((usd / merged) * 100) / 100,
    usdPerTask: Math.round((usd / sum('tasks')) * 100) / 100,
    prepFailRate: 0.08,
  }
  const previous = Object.fromEntries(
    Object.entries(kpis).map(([k, v], i) => [
      k,
      Math.round(v * (i % 3 === 0 ? 1.25 : i % 3 === 1 ? 0.8 : 1) * 100) / 100,
    ]),
  )
  const goal = (
    key: string,
    label: string,
    unit: string,
    better: 'lower' | 'higher',
    target: number,
    status: string,
    trend: string | null,
  ) => {
    const value = kpis[key as keyof typeof kpis]
    return {
      key,
      label,
      unit,
      better,
      default: target,
      min: 0,
      max: unit === 'pct' ? 1 : 30 * M_DAY,
      target,
      isDefault: key !== 'cardToMergeP50',
      value,
      previous: previous[key],
      status,
      trend,
    }
  }
  return {
    since: start,
    until,
    timeZone: 'America/Sao_Paulo',
    tasks: {
      worked: sum('tasks'),
      started: sum('tasks') + 4,
      startedRuns: 131,
      outcomes: { done: 96, parked: 14, cancelled: 9, running: 3 },
      successRate: 0.81,
    },
    prs: {
      opened,
      merged,
      open: 6,
      byTeam: [
        { team: 'P5', tasks: 61, opened: 58, merged: 52, rounds: 41, conflicts: 3 },
        { team: 'P4', tasks: 22, opened: 20, merged: 18, rounds: 12, conflicts: 1 },
        { team: 'P6', tasks: 9, opened: 8, merged: 6, rounds: 7, conflicts: 1 },
      ],
    },
    leadTime,
    ship: { n: 0, avg: null, p50: null, p90: null },
    prep: { attempts: 40, failed: 3 },
    phases: [
      ['implement', 'flow', 98, 6, 38 * M_MIN, 80 * M_MIN, 0.46],
      ['ship', 'flow', 96, 4, 14 * M_MIN, 30 * M_MIN, 0.21],
      ['round', 'flow', 61, 2, 9 * M_MIN, 22 * M_MIN, 0.13],
      ['test', 'gate', 140, 11, 6 * M_MIN, 12 * M_MIN, 0.58],
      ['typecheck', 'gate', 140, 5, 2 * M_MIN, 4 * M_MIN, 0.24],
    ].map(([name, source, n, failed, p50, p90, share]) => ({
      name,
      source,
      n,
      failed,
      avg: p50,
      p50,
      p90,
      totalMs: (n as number) * (p50 as number),
      share,
    })),
    conflicts: {
      prs: 4,
      episodes: sum('conflicts'),
      list: [
        { pr: 412, tag: 'P5-T48', episodes: 2, total: 2, lastAt: start + 20 * M_DAY, merged: true },
        { pr: 433, tag: 'P5-T52', episodes: 1, total: 1, lastAt: start + 24 * M_DAY, merged: false },
      ],
    },
    errors: {
      byClass: [
        { kind: 'gate', cls: 'code', n: 9 },
        { kind: 'run', cls: 'transient', n: 6 },
        { kind: 'run', cls: 'capacity', n: 3 },
      ],
      byCiCheck: [
        { check: 'test', rounds: 14, prs: 11 },
        { check: 'typecheck', rounds: 6, prs: 5 },
      ],
      byGateStep: [
        { step: 'test', failed: 11, ran: 140 },
        { step: 'typecheck', failed: 5, ran: 140 },
      ],
      top: [
        {
          text: 'expected <n> to equal <n>',
          n: 7,
          lastAt: start + 27 * M_DAY,
          example: 'expected 3 to equal 4',
        },
        { text: 'connection reset by peer', n: 4, lastAt: start + 22 * M_DAY, example: 'connection reset by peer' },
      ],
      total: sum('errors'),
    },
    bottlenecks: {
      queueWait: {
        gate: summary(140, 3 * M_MIN, 11 * M_MIN),
        run: summary(260, 90_000, 6 * M_MIN),
      },
      roundsPerPr: {
        prs: 44,
        avg: 1.6,
        max: 5,
        firstPass: 32,
        merged: 76,
        top: [
          { pr: 401, tag: 'P5-T41', rounds: 5 },
          { pr: 418, tag: 'P5-T49', rounds: 4 },
          { pr: 427, tag: 'P5-T50', rounds: 3 },
        ],
      },
      parkedByReason: [
        { flow: 'task-to-pr', reason: 'human-needed', n: 8 },
        { flow: 'task-to-pr', reason: 'gate-red', n: 6 },
      ],
      stages: [],
      capacity: { deferrals: 3, oom: 0, restarts: 2, refused: 1 },
    },
    spend: {
      usd,
      byAgent: [
        { agent: 'work', usd: Math.round(usd * 0.62 * 100) / 100, n: 98 },
        { agent: 'ship', usd: Math.round(usd * 0.38 * 100) / 100, n: 96 },
      ],
      perMergedPr: kpis.usdPerMergedPr,
      perTask: kpis.usdPerTask,
    },
    perDay,
    waits: {
      unit: 'day',
      buckets: perDay.map((d, i) => ({
        start: d.start,
        n: d.merged,
        cardToPr: d.merged ? wave(i, 50, 20) * M_MIN : 0,
        prToReady: d.merged ? wave(i + 5, 40, 25) * M_MIN : 0,
        readyToMerge: d.merged ? wave(i + 9, 25, 15) * M_MIN : 0,
      })),
    },
    histogram: { edges: [], cardToMerge: [9, 14, 22, 16, 9, 4, 2], prToMerge: [20, 18, 16, 12, 6, 3, 1] },
    sources: {
      runsSince: start - 60 * M_DAY,
      usageSince: start - 60 * M_DAY,
      conflictSince: start - 10 * M_DAY,
      facts: 0,
      factsFromGithub: 0,
      workRuns: 0,
      workRunsWithImplement: 0,
    },
    kpis,
    previous: { since: start - 30 * M_DAY, until: start, partial: false, kpis: previous },
    goals: [
      goal('cardToMergeP50', 'Card → merge (p50)', 'ms', 'lower', 2 * M_HOUR, 'near', 'better'),
      goal('cardToPrP50', 'Card → PR (p50)', 'ms', 'lower', 45 * M_MIN, 'near', 'worse'),
      goal('prToReadyP50', 'PR → pronta (p50)', 'ms', 'lower', 30 * M_MIN, 'far', 'flat'),
      goal('roundsPerPr', 'Rodadas por PR corrigida', 'ratio', 'lower', 1.2, 'far', 'worse'),
      goal('firstPassRate', 'Mergeadas sem rodada', 'pct', 'higher', 0.45, 'near', 'better'),
      goal('conflictsPerPr', 'Conflitos por PR aberta', 'ratio', 'lower', 0.1, 'met', null),
    ],
  }
})()

// Configurações › Agendamentos, Filas e capacidade and Orçamentos (P5-T71): DevRounds-only sections, drawn for the
// local prints (no cx-env twin). One of each state: an active and a paused schedule plus a patrol's; a busy queue with
// a cap and a paused empty one; a budget near its cap, a spent one and a held one.
const isoIn = (ms: number) => new Date(NOW + ms).toISOString()
const SETTINGS_FIXTURE = {
  schedules: [
    {
      key: 'nightly-gate',
      jobType: 'gate',
      cwd: CWD,
      queue: 'default',
      machine: null,
      flow: null,
      flowVersion: null,
      task: null,
      input: null,
      every: null,
      dailyAt: '03:00',
      enabled: true,
      nextDueAt: isoIn(5 * 3_600_000),
      timeZone: 'America/Sao_Paulo',
      lastJob: { id: 'job-0001', state: 'finished' },
      lastFlowRun: null,
    },
    {
      key: 'pr-round-sweep',
      jobType: null,
      cwd: null,
      queue: null,
      machine: null,
      flow: 'pr-round',
      flowVersion: 3,
      task: 'P5-T71',
      input: null,
      every: 1_800,
      dailyAt: null,
      enabled: false,
      nextDueAt: isoIn(1_800_000),
      timeZone: 'America/Sao_Paulo',
      lastJob: null,
      lastFlowRun: { id: 'flr-0001', state: 'parked' },
    },
    {
      key: 'patrol:ci-red',
      jobType: 'patrol',
      cwd: CWD,
      queue: 'default',
      machine: null,
      flow: null,
      flowVersion: null,
      task: null,
      input: null,
      every: 900,
      dailyAt: null,
      enabled: true,
      nextDueAt: isoIn(12 * 60_000),
      timeZone: 'America/Sao_Paulo',
      lastJob: { id: 'job-0002', state: 'failed' },
      lastFlowRun: null,
    },
  ],
  queues: [
    {
      key: 'default',
      priority: 10,
      concurrency: 4,
      machineConcurrency: 2,
      paused: false,
      jobTypes: [],
      depth: 3,
      inFlight: 2,
      oldestQueuedAt: isoIn(-14 * 60_000),
    },
    {
      key: 'heavy-builds',
      priority: 0,
      concurrency: null,
      machineConcurrency: 1,
      paused: true,
      jobTypes: ['gate', 'build'],
      depth: 0,
      inFlight: 0,
      oldestQueuedAt: null,
    },
  ],
  budgets: [
    {
      subject: { kind: 'job_type', key: 'claude-code' },
      usdPerDay: 40,
      tokensPerDay: null,
      usdPerRun: 5,
      today: { usd: 33.4, tokens: 1_840_000 },
      overBudget: false,
      held: false,
    },
    {
      subject: { kind: 'member', key: 'guilherme' },
      usdPerDay: 20,
      tokensPerDay: 2_000_000,
      usdPerRun: null,
      today: { usd: 20.6, tokens: 1_210_000 },
      overBudget: true,
      held: false,
    },
    {
      subject: { kind: 'job_type', key: 'codex' },
      usdPerDay: null,
      tokensPerDay: 500_000,
      usdPerRun: null,
      today: { usd: 2.1, tokens: 120_000 },
      overBudget: false,
      held: true,
    },
  ],
}

// Execução (P5-T74): a red gate with its checks, a running one, their lotes, live runs on two machines, a picture to
// decide, the balance with what got worse and a measured fix. Fixed times, so nothing moves between the two shots.
const EXEC_AT = '2026-12-03T13:00:00.000Z'
const execId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const execCounts = (c: Partial<Record<'open' | 'finished' | 'failed' | 'stopped' | 'skipped', number>>) => ({
  open: 0,
  finished: 0,
  failed: 0,
  stopped: 0,
  skipped: 0,
  ...c,
})
const execGate = (n: number, key: string, state: string, checks: ReturnType<typeof execCounts>) => ({
  id: execId(n),
  key,
  state,
  machine: 'guilherme-pc',
  cwd: CWD,
  headSha: `${n}f3c9a1be04d7c2e9a8b1f0d3c4e5f6a7b8c9d0e`.slice(0, 40),
  dirty: false,
  batch: execId(100 + n),
  createdAt: EXEC_AT,
  finishedAt: state === 'running' ? null : EXEC_AT,
  wallMs: state === 'running' ? null : 412_000,
  checks,
})
const execCheck = (ref: string, runState: string, n: number, extra: Record<string, unknown> = {}) => ({
  ref,
  jobType: ref,
  state: runState === 'failed' ? 'failed' : runState === 'finished' ? 'finished' : 'open',
  runId: execId(200 + n),
  runState,
  attempt: 1,
  cachedFrom: null,
  failureClass: null,
  failureSummary: null,
  durationMs: runState === 'finished' || runState === 'failed' ? 38_000 + n * 7_000 : null,
  exitCode: runState === 'finished' ? 0 : runState === 'failed' ? 1 : null,
  unplaced: null,
  ...extra,
})
const execRun = (n: number, state: string, jobType: string, machine: string | null) => ({
  id: execId(300 + n),
  state,
  attempt: 1,
  cause: 'first',
  jobType,
  queue: jobType === 'agent' ? 'agents' : 'checks',
  machine,
  queuedAt: EXEC_AT,
  finishedAt: null,
  failureClass: null,
  cachedFrom: null,
  totalMs: null,
})
const EXEC_RUNS = [
  execRun(1, 'running', 'web-test', 'guilherme-pc'),
  execRun(2, 'running', 'agent', 'guilherme-pc'),
  execRun(3, 'admitted', 'typecheck', 'vps-16'),
  execRun(4, 'queued', 'e2e', null),
]
const execBaseline = (n: number, state: string, extra: Record<string, unknown> = {}) => ({
  id: execId(400 + n),
  target: 'terminais-claro',
  state,
  artifact: execId(500 + n),
  diff: null,
  diffRatio: null,
  comparedTo: null,
  engine: { binary: 'chrome', revision: '131' },
  run: execId(600 + n),
  createdAt: EXEC_AT,
  decidedAt: state === 'approved' ? EXEC_AT : null,
  ...extra,
})
const P = `/api/projects/${FIXTURE.key}`
const EXEC_API: Record<string, unknown> = {
  [`${P}/gates`]: {
    gates: [
      execGate(1, 'pr', 'failed', execCounts({ finished: 4, failed: 1 })),
      execGate(2, 'pr', 'running', execCounts({ finished: 2, open: 3 })),
      execGate(3, 'nightly', 'passed', execCounts({ finished: 6 })),
    ],
    nextCursor: null,
  },
  [`${P}/gates/${execId(1)}`]: {
    ...execGate(1, 'pr', 'failed', execCounts({ finished: 4, failed: 1 })),
    checks: [
      execCheck('lint', 'finished', 1),
      execCheck('typecheck', 'finished', 2),
      execCheck('web-test', 'failed', 3, {
        failureClass: 'check_red',
        failureSummary:
          'web/src/app/routes.test.ts: every nav route has a home\n  AssertionError: runMetrics has no home (menu, section, tab or LINKED_FROM)',
      }),
      execCheck('control-plane-test', 'finished', 4),
      execCheck('visual', 'finished', 5, { cachedFrom: execId(250) }),
    ],
  },
  [`${P}/batches`]: {
    batches: [
      {
        id: execId(101),
        createdAt: EXEC_AT,
        createdBy: 'Guilherme',
        gate: { id: execId(1), key: 'pr' },
        jobs: execCounts({ finished: 4, failed: 1 }),
      },
      {
        id: execId(102),
        createdAt: EXEC_AT,
        createdBy: 'Guilherme',
        gate: { id: execId(2), key: 'pr' },
        jobs: execCounts({ finished: 2, open: 3 }),
      },
      { id: execId(110), createdAt: EXEC_AT, createdBy: 'agente', gate: null, jobs: execCounts({ finished: 2 }) },
    ],
    nextCursor: null,
  },
  [`${P}/jobs`]: {
    jobs: [
      {
        id: execId(701),
        ref: 'web-test',
        batch: execId(101),
        jobType: 'web-test',
        state: 'failed',
        attempts: 1,
        dependsOn: ['typecheck'],
        lastRun: { id: execId(203), state: 'failed', failureClass: 'check_red' },
      },
      {
        id: execId(702),
        ref: 'typecheck',
        batch: execId(101),
        jobType: 'typecheck',
        state: 'finished',
        attempts: 1,
        dependsOn: [],
        lastRun: { id: execId(202), state: 'finished', failureClass: null },
      },
      {
        id: execId(703),
        ref: null,
        batch: null,
        jobType: 'agent',
        state: 'open',
        attempts: 2,
        dependsOn: [],
        lastRun: { id: execId(302), state: 'running', failureClass: null },
      },
    ],
    nextCursor: null,
  },
  [`${P}/artifacts`]: { artifacts: [] },
  [`${P}/visual`]: {
    targets: [
      {
        key: 'terminais-claro',
        spec: { kind: 'route', ref: '#terminals', width: 1280, height: 800, theme: 'light', fullPage: false },
        threshold: 0.5,
        last: { outcome: 'changed', at: EXEC_AT, ratio: 3.2 },
        approved: [execBaseline(1, 'approved')],
        proposed: [execBaseline(2, 'proposed', { comparedTo: execId(401), diff: execId(503), diffRatio: 3.2 })],
      },
    ],
  },
  [`${P}/balance`]: [6, 4, 9, 3, 7, 5, 8].map((done, i) => ({
    periodStart: ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'][i],
    done,
    opened: done + 1,
    cancelled: i % 3 === 0 ? 1 : 0,
    hoursInProgress: done * 3,
    avgCycleHours: 4 + i,
  })),
  [`${P}/reports/improvement`]: {
    day: '2026-12-02',
    timeZone: 'America/Sao_Paulo',
    findings: [
      {
        sourceKey: 'step:web-test:build',
        kind: 'step_growth',
        title: 'web-test: build ficou 38% mais lento',
        evidence: 'p50 41 s contra 30 s',
      },
    ],
    slowestSteps: [{ jobType: 'web-test', step: 'build', p50Ms: 41_000, runs: 12 }],
  },
  [`${P}/measurements`]: {
    measurements: [
      {
        id: execId(801),
        task: 'F-0054',
        indicator: 'step_p50_ms:web-test:build',
        before: { value: 41_000, samples: 12 },
        after: { value: 29_500, samples: 9 },
        verdict: 'improved',
        revertTask: null,
        pullRequest: { number: 214, url: null },
        mergedAt: EXEC_AT,
      },
    ],
  },
  [`${P}/indicators/now`]: {
    queues: [
      { key: 'checks', depth: 1, oldestWaitMs: 95_000 },
      { key: 'agents', depth: 0, oldestWaitMs: null },
    ],
    machines: [
      { name: 'guilherme-pc', freeBytes: 9.1 * GIB, reservedBytes: 3 * GIB, reserveBytes: 2 * GIB },
      { name: 'vps-16', freeBytes: 11 * GIB, reservedBytes: 1.5 * GIB, reserveBytes: 2 * GIB },
    ],
    learnedNeeds: [{ jobType: 'web-test', machine: 'guilherme-pc', needBytes: 2.4 * GIB, samples: 31 }],
  },
}
/** GET /runs filters by one state (`?state=running`), as Execução › Jobs reads it. */
const execRuns = (state: string | null) => ({ runs: EXEC_RUNS.filter((r) => r.state === state), nextCursor: null })
/** The same runs as cx-env's queue: only its size reaches the V1 rail, as the badge on Slots. */
const EXEC_QUEUE = {
  active: EXEC_RUNS.filter((r) => ['offered', 'admitted', 'running'].includes(r.state)),
  queued: EXEC_RUNS.filter((r) => r.state === 'queued'),
  capacity: 4,
}
// The pictures of the visual fixture: a flat card per artifact, the diff in red.
const execPicture = (id: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="${id.endsWith('503') ? '#fde8e8' : '#eef1f8'}"/><rect x="40" y="40" width="560" height="56" rx="12" fill="#c7cde3"/><rect x="40" y="128" width="260" height="220" rx="16" fill="#d9deee"/><rect x="340" y="128" width="260" height="${id.endsWith('502') ? 160 : 220}" rx="16" fill="${id.endsWith('503') ? '#e5484d' : '#d9deee'}"/></svg>`

const devroundsApi: Record<string, unknown> = {
  ...EXEC_API,
  [`/api/projects/${FIXTURE.key}/schedules`]: SETTINGS_FIXTURE.schedules,
  [`/api/projects/${FIXTURE.key}/queues`]: SETTINGS_FIXTURE.queues,
  [`/api/projects/${FIXTURE.key}/agent-budgets`]: SETTINGS_FIXTURE.budgets,
  [`/api/projects/${FIXTURE.key}/stats/delivery`]: metricsReport,
  [`/api/projects/${FIXTURE.key}/architect`]: ARCHITECT.dr,
  [`/api/projects/${FIXTURE.key}/prefs/linear.projects`]: { name: 'linear.projects', value: null, updatedAt: null },
  // No worktree cleanup yet: no bar over the V1 screens (P5-T91).
  [`/api/projects/${FIXTURE.key}/prefs/worktree-cleanup`]: { name: 'worktree-cleanup', value: null, updatedAt: null },
  '/api/auth/get-session': { user: { email: 'fixture@devrounds.local', name: 'Fixture' } },
  '/api/providers': drProviders,
  '/api/secrets': drSecrets,
  '/api/projects': {
    projects: (PROJECT_ACT ? LAUNCHER : LAUNCHER.slice(0, 1)).map((p, i) => ({
      ...p,
      online: i === 0 ? 3 : 0,
      waiting: i === 0 ? 2 : 0,
      running: 0,
      isDefault: i === 0,
    })),
  },
  '/api/system': {
    queued: 0,
    machines: [
      {
        id: 'fixture',
        name: 'fixture',
        executorVersion: '0',
        reportAt: new Date().toISOString(),
        connected: true,
        figures: {
          totalBytes: FIXTURE.total,
          availableBytes: FIXTURE.total - FIXTURE.used,
          commitBytes: 0,
          commitLimitBytes: 0,
          cpuPercent: FIXTURE.cpuPct,
          pressure: 'normal',
          running: 0,
          executorPrivateBytes: 0,
        },
        memory: null,
        admission: { freeBytes: null, reservedBytes: 0, reserveBytes: null, roomBytes: null, waiting: [] },
      },
    ],
  },
  [`/api/projects/${FIXTURE.key}/sessions`]: { sessions: TERMINALS.map(drSession) },
  [`/api/projects/${FIXTURE.key}/sessions/${MODAL}`]: {
    ...drSession(TERMINALS[1], 1),
    instructions: [],
    attaches: [],
    pullRequest: null,
    subagentList: SUBAGENTS.map((a) => ({
      id: a.id,
      description: a.description,
      type: a.type,
      background: a.status === 'running',
      status: a.status,
      startedAt: iso(a.start),
      endedAt: iso(a.end),
    })),
    slashCommands: SLASH,
  },
  [`/api/projects/${FIXTURE.key}/sessions/${MODAL}/turns`]: { turns: drTurns, more: false },
  [`/api/projects/${FIXTURE.key}/sessions/job-types`]: {
    jobTypes: [
      {
        key: 'claude',
        runtime: 'claude-code',
        model: MODEL,
        inputs: [],
        commands: BUILTINS,
        models: MODELS,
        modelCommand: 'model',
      },
    ],
  },
  // cx-env always offers its cloud and local Whisper; DevRounds offers what the registry has, a local one with P5-T61.
  '/api/speech': {
    transcribe: { provider: 'cloudflare-ai', ready: true, reason: null },
    polish: { provider: 'anthropic', ready: true, reason: null },
    transcribers: [
      { provider: 'cloudflare-ai', ready: true, reason: null, local: false, usage: { used: 120, limit: 10_000 } },
      { provider: 'whisper-local', ready: true, reason: null, local: true, usage: null },
    ],
  },
  [`/api/projects/${FIXTURE.key}/notifications`]: { sources: DR_INBOX },
  [`/api/projects/${FIXTURE.key}/prefs/sessions.names`]: { name: 'sessions.names', value: NAMES, updatedAt: null },
  [`/api/projects/${FIXTURE.key}/plan`]: {
    project: { key: FIXTURE.key, name: FIXTURE.project },
    phases: [],
    unphased: BOARD.map(drTask),
  },
  [`/api/projects/${FIXTURE.key}/flows/task-to-pr`]: DELIVERY,
  [`/api/projects/${FIXTURE.key}/flows/pr-round`]: {
    ...DELIVERY,
    key: 'pr-round',
    document: {
      key: 'pr-round',
      start: 'fix',
      nodes: { fix: { kind: 'job', next: { done: 'end' } }, end: { kind: 'finish' } },
    },
  },
  [`/api/projects/${FIXTURE.key}/flows/task-to-pr/board`]: {
    flows: ['task-to-pr', 'pr-round'],
    runs: BOARD.map(drRun),
    nextCursor: null,
  },
  [`/api/projects/${FIXTURE.key}/pull-requests`]: {
    pullRequests: [...withPr.map(drPr), ...(PANEL_PR ? [drPanelPr()] : [])],
  },
  [`/api/projects/${FIXTURE.key}/pull-request-conflicts`]: {
    pullRequests: openPrs.map((c) => ({
      id: prId(c.pr.n),
      repo: REPO,
      number: c.pr.n,
      title: prTitle(c),
      mergeable: true,
      ready: false,
      files: 1,
      truncated: false,
    })),
    overlaps: [{ a: prId(PAIR.a), b: prId(PAIR.b), files: PAIR.files, more: 0 }],
    order: [prId(39), prId(40), prId(41)],
    skipped: [],
  },
  '/api/messaging': { provider: 'slack', ready: true, reason: null },
  '/api/messaging/conversations': {
    provider: 'slack',
    me: { id: SLACK_ME.id, name: SLACK_ME.name, workspace: SLACK_ME.team },
    conversations: SLACK_ROWS.map((row) => ({
      id: row.id,
      kind: row.kind,
      label: drSlackLabel(row),
      image: null,
      unread: row.unread ? 1 : 0,
    })),
  },
  [`/api/messaging/conversations/${SLACK_CHANNEL}`]: {
    conversation: { id: SLACK_CHANNEL, kind: 'channel', label: '#deploys', url: SLACK_URL },
    messages: SLACK_MESSAGES.map(drChat),
    more: false,
    unread: 0,
  },
  [`/api/messaging/conversations/${SLACK_CHANNEL}/threads/${SLACK_THREAD}`]: {
    conversation: { id: SLACK_CHANNEL, kind: 'channel', label: '#deploys', url: SLACK_URL },
    threadId: SLACK_THREAD,
    messages: SLACK_REPLIES.map(drChat),
  },
  '/api/mail-calendar': {
    provider: 'google',
    state: 'connected',
    ready: true,
    reason: null,
    account: MAIL_EMAIL,
    consentError: null,
    redirectUri: 'https://fixture/consent/callback',
    scopes: [],
  },
  '/api/mail-calendar/mail/boxes': { account: MAIL_EMAIL, boxes: [] },
  '/api/mail-calendar/mail/threads': { threads: MAIL_ROWS, next: null, estimate: MAIL_ROWS.length },
  [`/api/mail-calendar/mail/threads/${MAIL_THREAD}`]: {
    id: MAIL_THREAD,
    subject: 'Contrato renovado',
    url: MAIL_URL,
    unread: false,
    starred: true,
    inbox: true,
    messages: MAIL_MESSAGES,
  },
  '/api/mail-calendar/calendar/events': { events: EVENTS, timezone: 'America/Sao_Paulo' },
  [`/api/projects/${FIXTURE.key}/prefs/sessions.layout`]: {
    name: 'sessions.layout',
    value: {
      order: TERMINALS.map((t) => t.id),
      sections: SECTIONS.map((s) => ({ id: s.id, name: s.name, sessions: s.members, routine: s.routine })),
      dismissed: [],
    },
    updatedAt: null,
  },
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
// An event stream that stays open: `first` is sent once, then nothing.
const stream = (res: ServerResponse, first?: string) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  res.write(first ?? ': open\n\n')
}

// Configurações › Slots de trabalho (P5-T63): one slot in each state a card draws (on the air with its URL and last
// start, a refresh running with its steps, a failed refresh, a dirty one the auto-refresh waits on). Both sides read the
// same JSON: DevRounds's GET /slots answers cx-env's /api/slots shape.
const slotHealth = (o: {
  head: string
  behind?: number
  changes?: number
  running?: boolean
  db: string
  url?: string
  blocker?: string
  template?: string
}) => ({
  worktree: {
    exists: true,
    clean: (o.changes ?? 0) === 0,
    detached: true,
    head: o.head,
    behind: o.behind ?? 0,
    changes: o.changes ?? 0,
  },
  lane: {
    reference: null,
    running: o.running ?? false,
    live: o.running ? ['api', 'web', 'worker', 'queue'] : [],
    db: o.db,
    url: o.url ?? null,
  },
  templateDb: { name: o.template ?? null, exists: o.template ? true : null },
  refreshBlocker: o.blocker ?? null,
  marker: { fresh: true, prepHead: o.head, preparedAt: NOW - 2 * 60 * MIN },
})
const SLOTS = {
  slots: [
    {
      name: 'guilherme',
      state: 'ready',
      path: 'C:\\Code\\WorkTree\\slot-guilherme',
      baseRef: 'origin/trunk',
      profile: 'web',
      extraUnits: ['+queue'],
      autoRefresh: true,
      prepHead: '5c6a9982e44',
      preparedAt: NOW - 2 * 60 * MIN,
      templateDb: 'clickmax_slot_guilherme_tpl',
      lastError: null,
      lastRefresh: { fetch: 2_140, reset: 810, install: 39_200, 'build-deps': 61_300, migrate: 12_400, total: 115_850 },
      lastStartMs: 52_300,
      machine: 'GANIM-PC',
      health: slotHealth({
        head: '5c6a9982e44',
        running: true,
        db: 'clickmax_slot_guilherme',
        url: 'https://app.clickmax3.localhost',
        template: 'clickmax_slot_guilherme_tpl',
      }),
      healthAt: NOW - MIN,
      action: {
        action: 'start',
        startedAt: NOW - 21 * MIN,
        finishedAt: NOW - 20 * MIN,
        ok: true,
        detail: null,
        result: null,
      },
      busy: null,
    },
    {
      name: 'reserva',
      state: 'refreshing',
      path: 'C:\\Code\\WorkTree\\slot-reserva',
      baseRef: 'origin/trunk',
      profile: 'default',
      extraUnits: [],
      autoRefresh: true,
      prepHead: 'faf0f2c5c63',
      preparedAt: NOW - 26 * 60 * MIN,
      templateDb: null,
      lastError: null,
      lastRefresh: { fetch: 1_920, reset: 700 },
      lastStartMs: null,
      machine: 'GANIM-PC',
      health: slotHealth({ head: 'faf0f2c5c63', behind: 4, db: 'clickmax_slot_reserva' }),
      healthAt: NOW - 3 * MIN,
      action: { action: 'refresh', startedAt: NOW - 90_000, finishedAt: null, ok: null, detail: null, result: null },
      busy: 'refresh: install',
    },
    {
      name: 'quebrado',
      state: 'failed',
      path: 'C:\\Code\\WorkTree\\slot-quebrado',
      baseRef: 'origin/trunk',
      profile: 'default',
      extraUnits: [],
      autoRefresh: true,
      prepHead: null,
      preparedAt: null,
      templateDb: null,
      lastError: 'pnpm install saiu com 1: ERR_PNPM_FETCH_404',
      lastRefresh: null,
      lastStartMs: null,
      machine: 'GANIM-PC',
      health: slotHealth({ head: '1e0a420c637', db: 'clickmax_slot_quebrado' }),
      healthAt: NOW - 8 * MIN,
      action: {
        action: 'refresh',
        startedAt: NOW - 14 * MIN,
        finishedAt: NOW - 12 * MIN,
        ok: false,
        detail: 'pnpm install saiu com 1: ERR_PNPM_FETCH_404',
        result: null,
      },
      busy: null,
    },
    {
      name: 'meet-fix',
      state: 'ready',
      path: 'C:\\Code\\WorkTree\\slot-meet-fix',
      baseRef: 'origin/trunk',
      profile: 'default',
      extraUnits: ['api-blog'],
      autoRefresh: false,
      prepHead: '17e4f9f2593',
      preparedAt: NOW - 3 * 24 * 60 * MIN,
      templateDb: null,
      lastError: null,
      lastRefresh: null,
      lastStartMs: null,
      machine: 'GANIM-PC',
      health: slotHealth({
        head: '17e4f9f2593',
        behind: 5,
        changes: 3,
        db: 'clickmax_slot_meet_fix',
        blocker: '3 alterações locais',
      }),
      healthAt: NOW - 4 * MIN,
      action: null,
      busy: null,
    },
  ],
  settings: { autoRefreshMinutes: 10, branchPrefix: 'ganim/' },
  options: {
    profiles: [
      { name: 'default', include: '' },
      { name: 'web', include: 'api, web' },
    ],
    units: [
      { name: 'queue', label: 'Fila (RabbitMQ)', tags: ['queue'], optional: true },
      { name: 'api-blog', label: 'API do blog', tags: [], optional: true },
    ],
    errors: [],
  },
  at: NOW,
}

async function cxEnvServer(): Promise<Server> {
  const { buildPage } = (await import(pathToFileURL(join(CX_UI, 'page-source.ts')).href)) as {
    buildPage: (dir: string, file: 'page-v2.html') => string
  }
  const built = buildPage(CX_UI, 'page-v2.html')
  const page = IS_BOARD_TASK
    ? built.replace('const TASK_TAG = /^[A-Z][A-Z0-9]+-\\d{1,6}$/', 'const TASK_TAG = /^[A-Z][A-Z0-9]+-T?\\d{1,6}$/')
    : built
  // The V1 panel the V2 dock's "Agentes" opens (`/v1/#architect`).
  const v1Page = (buildPage as (dir: string, file: 'page.html') => string)(CX_UI, 'page.html')
  const snapshot = isMachine
    ? { ...cxSnapshot, ...MACHINE.cx, inventory: undefined }
    : isLinear
      ? { ...cxSnapshot, queue: EXEC_QUEUE, linearMine: LINEAR.cxMine }
      : isV1
        ? { ...cxSnapshot, queue: EXEC_QUEUE, board: ARCHITECT.cx.summary }
        : cxSnapshot
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const [path, search] = (req.url ?? '/').split('?')
    const query = new URLSearchParams(search ?? '')
    // Writes (a mark as read on view) answer ok and change nothing.
    if (req.method === 'POST' && (path === '/api/slack' || path === '/api/google')) json(res, 200, { ok: true })
    else if (path === '/api/slack/sidebar')
      json(res, 200, {
        me: SLACK_ME,
        channels: SLACK_ROWS.filter((r) => r.kind === 'channel' || r.kind === 'private').map((r) => ({
          id: r.id,
          kind: r.kind,
          label: cxSlackLabel(r),
          image: null,
          unread: r.unread,
        })),
        directs: SLACK_ROWS.filter((r) => r.kind === 'dm').map((r) => ({
          id: r.id,
          kind: r.kind,
          label: cxSlackLabel(r),
          image: null,
          unread: r.unread,
        })),
      })
    else if (path === '/api/slack/emoji') json(res, 200, { emoji: {} })
    else if (path === '/api/slack/conversation') json(res, 200, cxSlack(query))
    else if (path === '/api/google/mail-list')
      json(res, 200, { email: MAIL_EMAIL, threads: MAIL_ROWS, next: null, estimate: MAIL_ROWS.length })
    else if (path === '/api/google/mail-thread') json(res, 200, cxMailThread)
    else if (path === '/api/google/calendar') json(res, 200, { email: MAIL_EMAIL, events: EVENTS })
    else if (path === '/' || path === '/v2/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page)
    } else if (path === '/v1/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(v1Page)
    } else if (path === '/api/trace/runs') {
      const tag = query.get('tag')
      json(res, 200, { runs: TRACE.byTag(TRACE.cxRows, tag) })
    } else if (path === '/api/trace/stats') json(res, 200, { stats: TRACE.stats })
    else if (path.startsWith('/api/trace/runs/')) json(res, 200, TRACE.cxRun)
    else if (path === '/api/worktrees') json(res, 200, MACHINE.cx.inventory)
    else if (path === '/api/board') json(res, 200, ARCHITECT.cx)
    else if (path === '/api/linear/projects')
      json(res, 200, { ...LINEAR.overview, scope: query.get('scope') ?? 'relevant' })
    else if (path === '/api/linear/loose') json(res, 200, LINEAR.loose)
    else if (IS_BOARD_TASK && path === `/api/linear/issue/${BOARD_TASK}`) json(res, 200, { issue: BOARD_ISSUE })
    else if (IS_BOARD_TASK && path === `/api/flow/tasks/${BOARD_TASK}/agents`) {
      const done = BOARD.find((c) => c.tag === BOARD_TASK)?.endedAgo ?? 0
      json(res, 200, { agents: [], asks: [], presence: { state: 'ended', flow: 'task-to-pr', since: NOW - done } })
    } else if (IS_BOARD_TASK && path === `/api/tasks/${BOARD_TASK}/turns`) json(res, 200, { turns: cxTurns })
    else if (path.startsWith('/api/linear/issue/')) json(res, 200, { issue: LINEAR.detail })
    else if (path.startsWith('/api/linear/team-options/')) json(res, 200, LINEAR.options)
    else if (path === '/events') stream(res, `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)
    else if (path === '/api/integrations') json(res, 200, cxIntegrations)
    else if (isBrowser && path === '/api/browser/bookmarks') json(res, 200, { bookmarks: BROWSER.bookmarks })
    else if (path === '/api/slots') json(res, 200, SLOTS)
    else if (path === '/api/stats/delivery') json(res, 200, metricsReport)
    else if (path === '/api/inbox') json(res, 200, { sources: CX_INBOX })
    else if (path === '/api/prs/conflicts' && isPrs) json(res, 200, PRS.cxConflicts)
    else if (path === '/api/prs/conflicts' && isTriggers)
      json(res, 200, { conflicts: [], trunkConflicts: [], prs: [], order: [], at: NOW })
    else if (path === '/api/prs' && isPrs)
      json(res, 200, { rows: PRS.cx, viewer: null, readAt: NOW, settings: SETTINGS })
    else if (path === '/api/prs/channels' && isPrs) json(res, 200, { channels: PRS.cxChannels })
    else if (path === '/api/prs/people' && isPrs) json(res, 200, { people: PRS.directory.people })
    else if (path.startsWith('/api/stats/pr/')) json(res, 200, { rounds: [], posts: [] })
    else if (path === '/api/triggers') json(res, 200, { triggers: TRIGGERS.cxList })
    else if (path === `/api/triggers/${TRIGGERS.name}`) json(res, 200, TRIGGERS.cxDetail)
    else if (path === `/api/stats/trigger/${TRIGGERS.name}`) json(res, 200, TRIGGERS.cxStats)
    else if (path === '/api/flow/overview') json(res, 200, FLUXO.cx.overview)
    else if (path === '/api/flow/digest') json(res, 200, FLUXO.cx.digest)
    else if (path === '/api/flow/runs') json(res, 200, { runs: FLUXO.cx.runs(query.get('status')) })
    else if (path === `/api/flow/runs/${FLUXO.cx.detail.run.id}`) json(res, 200, FLUXO.cx.detail)
    else if (path === `/api/stats/run/${FLUXO.cx.detail.run.id}`) json(res, 200, FLUXO.cx.stats)
    else if (path === '/api/stats/flow/task-to-pr')
      json(res, 200, values.hash === 'fluxo/fluxos/task-to-pr' ? FLUXO.cx.flowDef : FLUXO.cx.flowStats)
    else if (path === '/api/flow/esteira') json(res, 200, ESTEIRA.flows)
    else if (path === '/api/flow/esteira/task-to-pr') json(res, 200, ESTEIRA.cx)
    // The canvas bundle (cx-env `pnpm build:canvas`), loaded by page.html's `loadEsteira`.
    else if (path === '/esteira/esteira.js' || path === '/esteira/esteira.css') {
      res.writeHead(200, { 'content-type': TYPES[extname(path)] })
      res.end(readFileSync(join(CX_UI, 'canvas/dist', path.slice('/esteira/'.length))))
    } else if (path === '/api/flow/queues') json(res, 200, FLUXO_AREAS.cx.queues)
    else if (path === '/api/flow/queues/executor') json(res, 200, FLUXO_AREAS.cx.queue)
    else if (path === '/api/flow/agents') json(res, 200, FLUXO_AREAS.cx.agents)
    else if (path === '/api/flow/agents/architect') json(res, 200, FLUXO_AREAS.cx.agent)
    else if (path === '/api/flow/proposals') json(res, 200, FLUXO_AREAS.proposals(query.get('status')))
    else if (path === '/api/flow/proposals/12') json(res, 200, FLUXO_AREAS.proposal)
    else if (path === '/api/flow/proposals/13') json(res, 200, FLUXO_AREAS.agentProposal(1206))
    else if (path === '/api/flow/alerts')
      json(res, 200, {
        ...FLUXO_AREAS.alerts,
        // cx-env's ids are numbers: its Preferências dialog finds the device by Number(id).
        devices: FLUXO_AREAS.alerts.devices.map((d) => ({ ...d, id: Number(d.id) })),
        alerts: ALERTS.map((a) => ({ ...a, id: Number(a.id) })),
      })
    else if (path === '/api/flow/activity') json(res, 200, FLUXO_AREAS.activity)
    else if (path === '/api/prs/conflicts')
      json(res, 200, {
        conflicts: [PAIR],
        trunkConflicts: [],
        prs: openPrs.map((c) => ({ number: c.pr.n, tag: c.tag })),
        order: [39, 40, 41],
        at: NOW,
      })
    else if (path === '/api/prs')
      json(res, 200, { rows: PANEL_PR ? [CX_PANEL_ROW] : IS_BOARD_TASK ? [CX_BOARD_ROW] : [] })
    else if (path === '/api/models') json(res, 200, { models: MODELS })
    else if (path === '/api/commands')
      json(res, 200, { commands: [...SLASH, ...BUILTINS.map((c) => ({ ...c, source: 'builtin' }))] })
    else if (path === `/api/terminals/${MODAL}/turns`) json(res, 200, { turns: cxTurns })
    else {
      if (process.env.V2_ERRORS) console.error('[cx 404]', path)
      json(res, 404, {})
    }
  })
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
}

// The browser drawer (`--hash browser`, P5-T39; acts `console`, `net`, `elements`, `quality`). DevRounds opens it on
// #browser, cx-env from its Integrações page (a `data-open-browser` button, as its hub card's menu item). Both sockets
// are answered in the page (Playwright's routeWebSocket) from one fixture: the page's state, the stream's report, one
// lossless picture (format 3, the still of a page at rest) and, once DevTools is on, its console and network rows.
// Only the dialog is compared (clipped to its box, as the Integrações cards): what lies under its backdrop is each
// side's own page. cx-env is patched where DevRounds made a recorded call (P5-T39 ledger): no "Logins e sessão" in the
// quality menu, the session line naming the machine, and the Elementos tab (DevRounds-only) drawn with the same rows.
const isBrowser = values.hash === 'browser'
const BROWSER_MACHINE = 'fixture-pc'
function browserPicture(): Buffer {
  const width = 1280
  const height = 800
  const png = new PNG({ width, height })
  const fill = (x: number, y: number, w: number, h: number, [r, g, b]: [number, number, number]) => {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) {
        const at = (j * width + i) * 4
        png.data[at] = r
        png.data[at + 1] = g
        png.data[at + 2] = b
        png.data[at + 3] = 255
      }
  }
  // A page: its header, a hero, a column of text lines and two cards.
  fill(0, 0, width, height, [250, 250, 252])
  fill(0, 0, width, 64, [31, 58, 147])
  fill(40, 20, 160, 24, [255, 255, 255])
  fill(80, 120, 640, 40, [34, 38, 52])
  for (let line = 0; line < 6; line++) fill(80, 190 + line * 30, 560 - (line % 3) * 90, 12, [150, 156, 172])
  fill(80, 400, 200, 48, [47, 91, 234])
  fill(760, 120, 440, 260, [228, 233, 246])
  fill(760, 410, 440, 260, [236, 228, 246])
  const image = PNG.sync.write(png)
  const head = Buffer.alloc(9)
  head.writeUInt8(3, 0)
  head.writeUInt32BE(1, 1)
  head.writeUInt16BE(width, 5)
  head.writeUInt16BE(height, 7)
  return Buffer.concat([head, image])
}
const BROWSER = {
  view: { machines: [{ name: BROWSER_MACHINE, drawer: true }], logins: [] },
  // http:// so each favorite shows its initial (a https site would load its favicon from the internet).
  bookmarks: [
    { url: 'http://exemplo.test/', title: 'Exemplo' },
    { url: 'http://painel.exemplo.test/contas', title: 'Contas' },
  ],
  state: { t: 'state', url: 'http://exemplo.test/', title: 'Exemplo', loading: false },
  stats: {
    t: 'stats',
    fps: 0,
    kbps: 0,
    rttMs: 24,
    dropped: 0,
    quality: 82,
    maxWidth: 1280,
    fpsCap: 30,
    window: 3,
    mode: 'auto',
    vw: 1280,
    vh: 800,
    dpr: 1,
    refined: true,
  },
  console: [
    { t: 'dt', k: 'console', level: 'log', text: 'Exemplo carregado em 412 ms', at: NOW },
    { t: 'dt', k: 'console', level: 'warning', text: 'O cookie "sessao" não tem SameSite', at: NOW },
    { t: 'dt', k: 'error', text: 'TypeError: conta is undefined (app.js:88)', at: NOW },
    { t: 'dt', k: 'console', level: 'log', text: 'login: [secret:login]', at: NOW },
  ],
  net: [
    ['1', 'GET', 'http://exemplo.test/', 'Document', 200, 'text/html', 120, 14_336, null],
    ['2', 'GET', 'http://exemplo.test/app.css', 'Stylesheet', 200, 'text/css', 38, 6_144, null],
    ['3', 'GET', 'http://exemplo.test/app.js', 'Script', 200, 'text/javascript', 64, 48_128, null],
    ['4', 'GET', 'http://exemplo.test/api/conta', 'Fetch', 401, 'application/json', 22, 96, null],
    ['5', 'POST', 'http://exemplo.test/api/eventos', 'Fetch', null, '', null, null, 'net::ERR_CONNECTION_REFUSED'],
  ].map(([id, method, url, type, status, mime, ms, bytes, failed]) => ({
    t: 'dt',
    k: 'net',
    id,
    method,
    url,
    type,
    status,
    mime,
    ms,
    bytes,
    failed,
    requestHeaders: [
      { name: 'accept', value: '*/*' },
      { name: 'cookie', value: '[redacted]' },
    ],
    responseHeaders: status === null ? [] : [{ name: 'content-type', value: mime }],
  })),
  elements: {
    t: 'dt',
    k: 'elements',
    truncated: false,
    nodes: [
      { id: 1, depth: 0, kind: 'doctype', name: 'html', attrs: [], text: null, children: 0 },
      {
        id: 2,
        depth: 0,
        kind: 'element',
        name: 'html',
        attrs: [{ name: 'lang', value: 'pt-BR' }],
        text: null,
        children: 2,
      },
      { id: 3, depth: 1, kind: 'element', name: 'head', attrs: [], text: null, children: 1 },
      { id: 4, depth: 2, kind: 'element', name: 'title', attrs: [], text: null, children: 1 },
      { id: 5, depth: 3, kind: 'text', name: '#text', attrs: [], text: 'Exemplo', children: 0 },
      {
        id: 6,
        depth: 1,
        kind: 'element',
        name: 'body',
        attrs: [{ name: 'class', value: 'home' }],
        text: null,
        children: 2,
      },
      { id: 7, depth: 2, kind: 'comment', name: '#comment', attrs: [], text: 'topo', children: 0 },
      {
        id: 8,
        depth: 2,
        kind: 'element',
        name: 'header',
        attrs: [
          { name: 'id', value: 'topo' },
          { name: 'hidden', value: '' },
        ],
        text: null,
        children: 0,
      },
      { id: 9, depth: 2, kind: 'element', name: 'main', attrs: [], text: null, children: 0 },
    ],
  },
}
// Every drawer socket on a page is answered here; one route per page (the same page shoots both sides).
const browserRouted = new WeakSet<Page>()
async function routeBrowser(page: Page) {
  if (browserRouted.has(page)) return
  browserRouted.add(page)
  const picture = browserPicture()
  await page.routeWebSocket(/\/api\/browser\/stream|\/browser\/drawer/, (ws) => {
    if (process.env.V2_ERRORS) console.error('[drawer socket]', ws.url())
    const send = (m: unknown) => ws.send(JSON.stringify(m))
    const show = () => {
      send(BROWSER.state)
      send(BROWSER.stats)
      ws.send(picture)
    }
    // DevRounds' drawer opens on the hub's word; cx-env's asks with its `open` message first.
    if (ws.url().includes('/browser/drawer')) {
      send({ t: 'opened', machine: BROWSER_MACHINE })
      show()
    }
    ws.onMessage((raw) => {
      const m = JSON.parse(String(raw)) as { t: string; on?: boolean }
      if (m.t === 'open') show()
      if (m.t === 'devtools' && m.on) for (const row of [...BROWSER.console, ...BROWSER.net]) send(row)
      if (m.t === 'dt_elements') send(BROWSER.elements)
    })
  })
}
// The Elementos tab on cx-env: the tab, then its rows as DevRounds draws them (features/integrations/browser), with
// DevRounds' own sheet for them, the "Limpar" button reading "Atualizar".
const BROWSER_ELEMENTS_CSS = readFileSync(
  resolve(import.meta.dirname, '../web/src/features/integrations/browser/V2BrowserDrawer.css'),
  'utf8',
)
function elementLine(node: (typeof BROWSER.elements.nodes)[number]): string {
  if (node.kind === 'text') return `"${node.text ?? ''}"`
  if (node.kind === 'comment') return `<!-- ${node.text ?? ''} -->`
  if (node.kind === 'doctype') return `<!DOCTYPE ${node.name}>`
  return `<${node.name}${node.attrs.map((a) => (a.value === '' ? ` ${a.name}` : ` ${a.name}="${a.value}"`)).join('')}>`
}
/** The drawer opened and its act's control shown, on either side; resolves once its picture is painted. */
async function openBrowserAct(page: Page, cxSide: boolean) {
  if (cxSide) {
    await page.waitForSelector('.intcard')
    await page.evaluate(() => {
      const open = document.createElement('button')
      open.dataset.openBrowser = ''
      document.body.append(open)
      open.click()
      open.remove()
    })
  }
  await page.waitForSelector('dialog.bdlg[open] [data-b-stage][data-mode="live"]')
  await page.waitForSelector('[data-b-marks] .bchip')
  const dlg = page.locator('dialog.bdlg[open]')
  if (values.act === 'console' || values.act === 'net' || values.act === 'elements') {
    await dlg.locator('[data-b-dev]').click()
    await page.waitForSelector('dialog.bdlg[open] [data-b-devlist] .bdev-row:not(.in)')
  }
  if (values.act === 'net') {
    await dlg.locator('[data-b-devtab="net"]').click()
    await dlg.locator('[data-b-devnet="4"]').click()
    await page.waitForSelector('dialog.bdlg[open] .bdev-detail')
  }
  if (values.act === 'elements') {
    if (cxSide) {
      await page.evaluate(
        ([css, rows]) => {
          const style = document.createElement('style')
          style.textContent = css
          document.head.append(style)
          const head = document.querySelector('dialog.bdlg .bdev-head')
          const net = head?.querySelector('[data-b-devtab="net"]')
          const tab = document.createElement('button')
          tab.type = 'button'
          tab.className = 'bdev-tab'
          tab.textContent = 'Elementos'
          tab.setAttribute('aria-pressed', 'true')
          net?.after(tab)
          for (const other of head?.querySelectorAll('[data-b-devtab]') ?? [])
            other.setAttribute('aria-pressed', 'false')
          const clear = head?.querySelector('[data-b-devclear]')
          if (clear) clear.textContent = 'Atualizar'
          const list = document.querySelector('dialog.bdlg [data-b-devlist]')
          list?.replaceChildren(
            ...rows.map(([kind, depth, text]) => {
              const row = document.createElement('div')
              row.className = `bdev-row bdev-el ${kind}`
              const indent = document.createElement('span')
              indent.className = 'bdev-indent'
              indent.style.width = `${Number(depth) * 12}px`
              row.append(indent, String(text))
              return row
            }),
          )
        },
        [
          BROWSER_ELEMENTS_CSS,
          BROWSER.elements.nodes.map((n) => [n.kind, n.depth, elementLine(n)] as [string, number, string]),
        ] as const,
      )
    } else {
      await dlg.locator('[data-b-devtab="elements"]').click()
      await page.waitForSelector('dialog.bdlg[open] .bdev-el')
    }
  }
  // Each side's newest rows scroll into view as they come; the shot starts from the top of the list on both.
  await page.evaluate(() => {
    const list = document.querySelector('dialog.bdlg [data-b-devlist]')
    if (list) list.scrollTop = 0
  })
  if (values.act === 'quality') {
    await dlg.locator('[data-b-gear]').click()
    await page.waitForSelector('dialog.bdlg[open] [data-b-qmenu]:not([hidden])')
    // The stream's line comes on the next once-a-second tick.
    await page.waitForFunction(() => !!document.querySelector('dialog.bdlg [data-b-resinfo]')?.textContent)
    if (cxSide)
      await page.evaluate((machine) => {
        const menu = document.querySelector('dialog.bdlg [data-b-qmenu]')
        if (!menu) return
        const logins = [...menu.querySelectorAll('.bm-sect')].find((s) => s.textContent === 'Logins e sessão')
        logins?.previousElementSibling?.remove()
        for (let el = logins?.nextElementSibling; el; el = logins?.nextElementSibling) el.remove()
        logins?.remove()
        const info = menu.querySelector('[data-b-sessioninfo]')
        if (info) info.textContent = `Máquina: ${machine}.`
      }, BROWSER_MACHINE)
  }
  // The pointer off the dialog and no focus ring (the page's own focus style is not the drawer's): what the dialog
  // draws by itself. Its bar is translucent, so the page under it shows through; each side's page differs (cx-env's
  // Integrações, DevRounds' shell), so both are hidden over one opaque floor, as the Integrações cards are compared.
  await page.mouse.move(0, 0)
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    const style = document.createElement('style')
    style.textContent =
      'html,body{background:#000!important}body *:not(dialog.bdlg):not(dialog.bdlg *){visibility:hidden!important}dialog.bdlg{visibility:visible!important}'
    document.head.append(style)
  })
}

function devroundsServer(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0]
    // A hub read answers by the tool in its body (the Projetos screen's `linear_*`).
    if (req.method === 'POST' && path === '/api/hub/reads') {
      let raw = ''
      req.on('data', (chunk: Buffer) => {
        raw += chunk
      })
      req.on('end', () => {
        const tool = (JSON.parse(raw || '{}') as { tool?: string }).tool ?? ''
        if (tool in LINEAR.reads) json(res, 200, { result: LINEAR.reads[tool] })
        else json(res, 404, { code: 'DR404', text: 'not in the fixture', hint: '' })
      })
      return
    }
    if (req.method !== 'GET' && path.startsWith('/api/')) return json(res, 200, { ok: true })
    if (isMachine && path === `${P}/runs`)
      return json(res, 200, MACHINE.dr.runs(new URL(req.url ?? '/', 'http://x').searchParams.get('state')))
    if (isMachine) {
      const machine: Record<string, unknown> = {
        '/api/system': MACHINE.dr.system,
        [`${P}/environments`]: MACHINE.dr.env,
        [`${P}/queues`]: MACHINE.dr.queues,
        [`${P}/pull-requests`]: MACHINE.dr.pulls,
      }
      if (path in machine) return json(res, 200, machine[path])
    }
    if (path === `${P}/runs`)
      return json(res, 200, execRuns(new URL(req.url ?? '/', 'http://x').searchParams.get('state')))
    if (path.startsWith(`${P}/artifacts/`)) {
      res.writeHead(200, { 'content-type': 'image/svg+xml' })
      return res.end(execPicture(path))
    }
    if (isPrs && path === `${P}/pull-requests`) return json(res, 200, { pullRequests: PRS.dr })
    if (isPrs && path === `${P}/pull-request-conflicts`) return json(res, 200, PRS.drConflicts)
    if (isPrs && path === `${P}/review-settings`) return json(res, 200, { settings: SETTINGS })
    if (isPrs && path === '/api/messaging/directory') return json(res, 200, PRS.directory)
    if (path === `${P}/slots`) return json(res, 200, SLOTS)
    if (path === `${P}/triggers`) return json(res, 200, { triggers: TRIGGERS.drList })
    if (path === `${P}/triggers/${TRIGGERS.name}`) return json(res, 200, TRIGGERS.drDetail)
    if (path === `${P}/fluxo/overview`) return json(res, 200, FLUXO.dr.overview)
    if (path === `${P}/fluxo/digest`) return json(res, 200, FLUXO.dr.digest)
    if (path === `${P}/fluxo/runs`)
      return json(res, 200, { runs: FLUXO.dr.runs(new URL(req.url ?? '/', 'http://x').searchParams.get('status')) })
    if (path === `${P}/fluxo/runs/${FLUXO.dr.id}`) return json(res, 200, FLUXO.dr.detail)
    if (path === `${P}/fluxo/runs/${FLUXO.dr.id}/stats`) return json(res, 200, FLUXO.dr.stats)
    if (path === `${P}/fluxo/flows/task-to-pr/stats`) return json(res, 200, FLUXO.dr.flowStats)
    if (path === `${P}/fluxo/flows/task-to-pr`) return json(res, 200, FLUXO.dr.flowDef)
    if (path === `${P}/fluxo/esteira`) return json(res, 200, ESTEIRA.flows)
    if (path === `${P}/fluxo/esteira/task-to-pr`) return json(res, 200, ESTEIRA.dr)
    if (path === `${P}/fluxo/queues`) return json(res, 200, FLUXO_AREAS.dr.queues)
    if (path === `${P}/fluxo/queues/executor`) return json(res, 200, FLUXO_AREAS.dr.queue)
    if (path === `${P}/fluxo/agents`) return json(res, 200, FLUXO_AREAS.dr.agents)
    if (path === `${P}/fluxo/agents/architect`) return json(res, 200, FLUXO_AREAS.dr.agent)
    if (path === `${P}/fluxo/proposals`)
      return json(res, 200, FLUXO_AREAS.proposals(new URL(req.url ?? '/', 'http://x').searchParams.get('status')))
    if (path === `${P}/fluxo/proposals/12`) return json(res, 200, FLUXO_AREAS.proposal)
    if (path === `${P}/fluxo/proposals/13`)
      return json(res, 200, { ...FLUXO_AREAS.agentProposal('1206c0de-0000-4000-8000-000000000013'), id: '13' })
    if (path === `${P}/fluxo/alerts`) return json(res, 200, FLUXO_AREAS.alerts)
    if (path === `${P}/fluxo/activity`) return json(res, 200, FLUXO_AREAS.activity)
    if (path === `${P}/trace/runs`) {
      const tag = new URL(req.url ?? '/', 'http://x').searchParams.get('tag')
      return json(res, 200, { runs: TRACE.byTag(TRACE.drRows, tag) })
    }
    if (path === `${P}/flow-runs`) {
      const task = new URL(req.url ?? '/', 'http://x').searchParams.get('task')
      if (task !== null)
        return json(
          res,
          200,
          BOARD.map(drRun).filter((r) => r.task === task),
        )
    }
    if (path === `${P}/trace/stats`) return json(res, 200, { stats: TRACE.stats })
    if (path === `${P}/trace/runs/${TRACE.drId}`) return json(res, 200, TRACE.drRun)
    if (isBrowser && path === `${P}/browser`) return json(res, 200, BROWSER.view)
    if (isBrowser && path === `${P}/prefs/browser.bookmarks`)
      return json(res, 200, { name: 'browser.bookmarks', value: BROWSER.bookmarks, updatedAt: null })
    if (path in devroundsApi) return json(res, 200, devroundsApi[path])
    if (path === `/api/projects/${FIXTURE.key}/live`) return stream(res)
    // Anything else the shell does not need (the plan included: the header falls back to the project's name).
    if (path.startsWith('/api/') && process.env.V2_ERRORS) console.error('[dr 404]', path)
    if (path.startsWith('/api/')) return json(res, 404, { code: 'DR404', text: 'not in the fixture', hint: '' })
    const file = join(DIST, path === '/' ? 'index.html' : path)
    try {
      const body = readFileSync(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
}

const listen = (server: Server) =>
  new Promise<string>((done) =>
    server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  )

// V2_ERRORS=1 prints each page's uncaught errors and the API paths either fixture server lacks: why a side never draws.
const watched = new WeakSet<Page>()
async function shoot(page: Page, url: string): Promise<PNG> {
  if (process.env.V2_ERRORS && !watched.has(page)) {
    watched.add(page)
    page.on('pageerror', (e) => console.error(`[pageerror ${page.url()}]`, e.stack))
  }
  if (isBrowser) await routeBrowser(page)
  await page.goto(url)
  if (isV1) {
    // The V1 page: its rail, then the board's own request.
    await page.waitForSelector('#rail button', { state: 'attached' })
    // A card's panel opens over the projects grid.
    const ready = isPrs
      ? values.hash === 'prs' || values.hash === 'prs/ajustes'
        ? '.prr'
        : '.dk-stats'
      : isTriggers || isFluxo
        ? ['gatilhos', 'fluxo/execucoes', 'fluxo/filas', 'fluxo/agentes', 'fluxo/propostas'].includes(values.hash)
          ? '.rcard'
          : isTriggers
            ? '.dk-head'
            : values.hash === 'fluxo/filas/executor'
              ? '[data-key="fq-items"]'
              : values.hash === 'fluxo/agentes/architect'
                ? '[data-key="fa-use"]'
                : values.hash === 'fluxo/alertas'
                  ? '[data-key="fac"] [data-key^="fac-"]'
                  : values.hash === 'fluxo/fluxos/task-to-pr'
                    ? '[data-key="fd-changes"]'
                    : values.hash === 'fluxo/esteira/task-to-pr/run'
                      ? '.est-node.st-failed'
                      : values.hash === 'fluxo/esteira/task-to-pr'
                        ? '.est-acts ~ * .est-node, .est-app:has(.est-acts) .est-node'
                        : values.hash === 'fluxo/propostas/12' || values.hash === 'fluxo/propostas/13'
                          ? '[data-key="fp-body"]'
                          : values.hash === 'fluxo'
                            ? '.flow-lines'
                            : '[data-key="fr-res"]'
        : isTrace
          ? values.hash === 'trace'
            ? '.rs-rows .rrow'
            : '[data-key="tr-tiles"]'
          : isLinear
            ? values.hash === 'linear/mine'
              ? '.lin-row'
              : '.lpc .lstages'
            : isMachine
              ? MACHINE_READY[values.hash]
              : '.bitem'
    await page.waitForSelector(ready)
    // The Agentes board's expanded cards (P5-T65, `--act open`): every shown card opened, one per state (the closed
    // fold stays shut) by its title (line 2 holds buttons), bottom first so the page does not scroll the next head away;
    // `open-end` shows the bottom of the board (the cards under the fold), every scroller at its end.
    if (values.hash === 'architect' && (values.act === 'open' || values.act === 'open-end')) {
      const heads = page.locator('.bitem .bhead')
      for (let i = (await heads.count()) - 1; i >= 0; i--)
        if (await heads.nth(i).isVisible()) await heads.nth(i).locator('.ttl').click()
      await page.waitForSelector('.bitem.open')
      const end = values.act === 'open-end'
      await page.evaluate((toEnd) => {
        for (const el of [document.scrollingElement, ...document.querySelectorAll('*')])
          if (el && el.scrollHeight > el.clientHeight) el.scrollTop = toEnd ? el.scrollHeight : 0
      }, end)
      await page.waitForTimeout(300)
    }
    if (values.hash === 'slot/1' && values.act === 'restart') {
      await page.click('[data-key="up"] details.fold summary')
      await page.waitForSelector('[data-restart="control-plane"]')
    }
    // The conflict map comes by its own read, after the list.
    if (values.hash === 'prs') await page.waitForSelector('[data-key="pr-sec-conflicts"] ol')
    if (values.hash === 'prs/ajustes') await page.waitForSelector('.prs-set .cols')
    // "Publicar no Slack" (P5-T112) on `prs`: `slack` the modal for #101 and #103 (selected), `pick` #103's with its
    // destination picker open; both once the people arrived (the mentions highlighted).
    if (values.hash === 'prs' && (values.act === 'slack' || values.act === 'pick')) {
      if (values.act === 'slack') {
        await page.click('[data-prs-sel="101"]')
        await page.click('[data-prs-sel="103"]')
        await page.click('[data-prs-slack-sel]')
      } else await page.click('[data-prs-slack="103"]')
      await page.waitForSelector('.dlg .prs-hl .m')
      if (values.act === 'pick') {
        await page.click('.dlg [data-prs-pick="103"][data-i="0"]')
        await page.waitForSelector('.dlg .prs-pick-list .opt')
      }
    }
    // A run's stats and its TAG's runs come by their own reads.
    if (isTrace)
      await page.waitForFunction(
        () => ![...document.querySelectorAll('.dk-empty, .rs-empty')].some((e) => e.textContent === 'lendo…'),
      )
    if (values.hash.startsWith('linear/issue/')) await page.waitForSelector('.lwrite')
    // One click, as a person opens each control; then what it shows once the team's options are in.
    if (values.act === 'picker') {
      await page.click('.lwrite .lpickbtn')
      await page.waitForSelector('.lpick .lopt')
    } else if (values.act === 'pop') {
      await page.click('.lin-row .lin-st')
      await page.waitForSelector('.lin-pop button')
    } else if (values.act === 'new') {
      await page.click('.lin-newbtn')
      await page.waitForSelector('.lnew-chips select[name=state]')
    }
    // A device's Preferências dialog (F-0059, `--act prefs`): the Windows one, which has a mute and quiet hours set.
    if (values.hash === 'fluxo/alertas' && values.act === 'prefs') {
      await page.locator('[data-push-prefs="7"]').click()
      await page.waitForSelector('dialog[open] [data-prefs-form]')
      await page.mouse.move(0, 0)
    }
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(400)
    if (process.env.V2_DUMP) writeFileSync(join(OUT, `${new URL(url).port}.html`), await page.content())
    return PNG.sync.read(await page.screenshot({ animations: 'disabled', caret: 'hide' }))
  }
  await page.waitForSelector('header.v2-top .meters')
  // The dock and the cards arrive by their own requests after the shell.
  await page.waitForSelector('#v2-inbox .ibub', { state: 'attached' })
  if (isBrowser) {
    await openBrowserAct(page, url.startsWith(cxUrl))
    await page.evaluate(() => document.fonts.ready)
    await page.waitForTimeout(400) // the dialog's entrance
    const box = await page.locator('dialog.bdlg[open]').evaluate((e) => {
      const r = e.getBoundingClientRect()
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
    })
    if (process.env.V2_DUMP) writeFileSync(join(OUT, `${new URL(url).port}.html`), await page.content())
    return PNG.sync.read(await page.screenshot({ clip: box, animations: 'disabled', caret: 'hide' }))
  }
  if (values.hash === 'terminals') await page.waitForSelector('.v2card')
  // The header's project dialogs (P5-T124): the picker, then the one a click in it opens.
  if (PROJECT_ACT) {
    await page.click('header.v2-top .proj')
    await page.waitForSelector('dialog[open] .prow2')
    if (values.act === 'projects-create') await page.click('dialog[open] .pdlg-foot .btn')
    if (values.act !== 'projects' && values.act !== 'projects-create') {
      await page.click('dialog[open] .pdlg-foot .link')
      await page.waitForSelector('dialog[open] .prow')
      if (values.act === 'projects-edit') await page.click('dialog[open] .prow .iconbtn[title="Editar"]')
      if (values.act === 'projects-remove') await page.click('dialog[open] .prow .iconbtn[title="Remover"]')
    }
    await page.waitForTimeout(400) // the dialog's entrance
  }
  if (values.hash === 'tarefas') await page.waitForSelector('.kb-card')
  // The modal: its conversation and its model chip arrive by their own requests.
  if (values.hash.startsWith('terminal/')) {
    await page.waitForSelector('#aside-body .msg')
    await page.waitForSelector('#compose-bar .pick')
    // The session's open controls (P5-T47): `model` the model picker, `voice` the Whisper picker, `slash` the "/" list.
    if (values.act === 'model' || values.act === 'voice') {
      await page.locator(`#compose-bar [data-pick-${values.act}]`).click()
      await page.waitForSelector(`dialog[open] .dlg-list .opt`)
      await page.waitForTimeout(400) // the dialog's entrance
    }
    if (values.act === 'slash') {
      await page.locator('#composer-text').fill('/')
      await page.waitForSelector('#suggest .opt')
    }
    // P5-T119: the PR card (and its Checks column), the question card with a pick in each question, the unstick dialog.
    if (PANEL_PR) await page.waitForSelector('#aside-strip .mbox')
    if (SESSION_ACT === 'pr-checks') {
      await page.locator('#aside-strip [data-pr-col$=":checks"]').click()
      await page.waitForSelector('#aside-strip .mb-panel')
    }
    if (SESSION_ACT === 'ask') {
      await page.waitForSelector('#aside-body .card.ask .askopt')
      await page.locator('#aside-body [data-qi="0"][data-ask-opt="0"]').click()
      await page.locator('#aside-body [data-qi="1"][data-ask-opt="2"]').click()
      await page.waitForSelector('#aside-body [data-ask-send]:not([disabled])')
    }
    if (SESSION_ACT === 'unstick') {
      await page.locator('#aside-head [data-unstick]').click()
      await page.waitForSelector('dialog[open] .dlg-actions')
      await page.waitForTimeout(400) // the dialog's entrance
    }
    if (values.act === 'mcp') await page.waitForSelector('#aside-body .cmdopen .cmdsrv')
  }
  if (values.hash.startsWith('slack/')) await page.waitForSelector('.slk-msg')
  if (values.hash.startsWith('slack/') && values.hash.split('/').length > 2)
    await page.waitForSelector('.slk-thread .slk-msg')
  // Slack's open controls (P5-T62): `menu` the person's own message's menu, `delete` its delete armed by one click,
  // `attach` a file attached to the conversation's composer.
  if (values.hash.startsWith('slack/') && (values.act === 'menu' || values.act === 'delete')) {
    const own = page.locator('.slk-main .slk-msg').last()
    await own.hover()
    await own.locator('[data-slk-act="menu"]').click()
    await page.waitForSelector('.slk-pop .slk-menu')
    if (values.act === 'delete') await page.locator('.slk-pop-item.danger').click()
  }
  if (values.hash.startsWith('slack/') && values.act === 'attach') {
    await page.setInputFiles('.slk-main .slk-compose input[type=file]', {
      name: 'checklist-deploy.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.alloc(1536 * 1024, 1),
    })
    await page.waitForSelector('.slk-main .slk-attach .slk-file')
    await page.mouse.move(0, 0)
  }
  if (values.hash.startsWith('google/mail')) await page.waitForSelector('.gg-mrow')
  if (/^google\/mail\/[^/]+\/./.test(values.hash)) await page.waitForSelector('.gg-msg')
  if (values.hash.startsWith('google/agenda')) await page.waitForSelector('.gg-ev')
  if (values.hash === 'integrations') await page.waitForSelector('.intcard')
  if (values.hash.startsWith('metricas')) await page.waitForSelector('.mx-tiles')
  // Execução is DevRounds' own (cx-env draws its home for the hash): wait for the cards only where they come.
  if (values.hash.startsWith('execucao'))
    await page.waitForSelector('.ex .slcard, .ex .v2-empty, .ex table', { timeout: 8000 }).catch(() => undefined)
  if (/^execucao\/(gates|lotes)\/./.test(values.hash))
    await page.waitForSelector('.ex-dlg .ex-row', { timeout: 8000 }).catch(() => undefined)
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  // V2_DUMP=1 keeps each side's DOM next to the shots, to read where two pictures part.
  if (process.env.V2_DUMP) {
    writeFileSync(join(OUT, `${new URL(url).port}.html`), await page.content())
    const boxes = await page.evaluate(() => {
      const body = document.querySelector('#aside-body')
      return {
        scroll: body ? [body.scrollTop, body.scrollHeight, body.clientHeight] : null,
        msgs: [...document.querySelectorAll('#aside-body .msg')].map((e) => {
          const r = e.getBoundingClientRect()
          const cs = getComputedStyle(e)
          return [
            Math.round(r.top),
            Math.round(r.height),
            cs.minHeight,
            [...e.querySelectorAll('*')]
              .map((c) => `${c.tagName}:${Math.round(c.getBoundingClientRect().height)}`)
              .join(' '),
          ]
        }),
      }
    })
    writeFileSync(join(OUT, `${new URL(url).port}.json`), JSON.stringify(boxes))
    // V2_PROBE=<selector>: each match's box and the computed styles that move text, to find a 1 px shift.
    if (process.env.V2_PROBE) {
      const probe = await page.evaluate((sel) => {
        return [...document.querySelectorAll(sel)].map((e) => {
          const r = e.getBoundingClientRect()
          const cs = getComputedStyle(e)
          return [r.left, r.top, r.width, r.height, cs.font, cs.letterSpacing, cs.padding, cs.border].join(' | ')
        })
      }, process.env.V2_PROBE)
      console.log(new URL(url).port, probe.join(String.fromCharCode(10)))
    }
  }
  return PNG.sync.read(await page.screenshot({ animations: 'disabled', caret: 'hide' }))
}

// Configurações › Integrações (`--hash configuracoes/integracoes`, P5-T76): V2 draws these cards on its page and DevRounds
// inside the modal's section column, so the two are compared card by card rather than as whole windows. What sits behind
// a card differs (V2's page gradient, the modal's translucent panel over the blurred page) and the cards are glass that
// blurs it; so both sides get the same opaque floor under the grid, the modal's color made solid, and cx-env's grid takes
// the column's width and track sizes. The cards themselves are drawn by each side's own CSS.
// Slots de trabalho (`--hash configuracoes/slots`, P5-T63) is compared the same way, against V2's #configuracoes.
const REGIONS: Record<string, { grid: string; card: string; cx: string; name: string }> = {
  'configuracoes/integracoes': { grid: '.intg', card: '.intcard', cx: 'integrations', name: 'integracoes' },
  'configuracoes/slots': { grid: '.slg', card: '.slcard', cx: 'configuracoes', name: 'slots' },
}
const REGION = REGIONS[values.hash] ?? null
const FLOOR = { light: 'rgb(247, 247, 253)', dark: 'rgb(26, 27, 48)' } as const
type GridLayout = { width: number; columns: string }

async function shootCards(page: Page, url: string, floor: string, layout?: GridLayout) {
  const { grid: gridSel, card: cardSel } = REGION ?? REGIONS['configuracoes/integracoes']
  await page.goto(url)
  await page.waitForSelector('header.v2-top .meters')
  await page.waitForSelector(`${gridSel} ${cardSel}`)
  // The modal's entrance (and any other finite animation) must be over: a capture during it measures a scaled box.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY),
  )
  await page.evaluate(
    ([floor, layout, gridSel, cardSel]) => {
      const grid = document.querySelector<HTMLElement>(gridSel)
      if (!grid) return
      grid.style.background = floor
      // Over an opaque, even floor a backdrop blur draws nothing, but it still puts the cards (and the modal) in a layer
      // of their own, where text lands on the screen's pixels differently from V2's page; off on both sides.
      for (const el of [...grid.querySelectorAll<HTMLElement>(cardSel)]) el.style.backdropFilter = 'none'
      // What floats over the page (V2's phone tab bar) would cover the card a shot centers near the bottom; the card is
      // compared, not the chrome, so on a phone anything fixed that does not hold the grid is hidden. Not on a desktop,
      // where nothing covers the cards and hiding layers moves text by a fraction of a pixel.
      if (innerWidth < 600) {
        // The fade above the tab bar is a fixed pseudo-element of a layer that holds the grid, so pseudos go too.
        const style = document.createElement('style')
        style.textContent = '.v2d-nopseudo::before,.v2d-nopseudo::after{display:none!important}'
        document.head.append(style)
        for (const el of [document.documentElement, ...document.body.querySelectorAll<HTMLElement>('*')]) {
          if (getComputedStyle(el).position === 'fixed' && !el.contains(grid))
            (el as HTMLElement).style.visibility = 'hidden'
          if (['::before', '::after'].some((p) => ['fixed', 'sticky'].includes(getComputedStyle(el, p).position)))
            el.classList.add('v2d-nopseudo')
        }
      }
      for (let el = grid.parentElement; el; el = el.parentElement) el.style.backdropFilter = 'none'
      if (layout) {
        grid.style.width = `${layout.width}px`
        grid.style.gridTemplateColumns = layout.columns
      }
    },
    [floor, layout, gridSel, cardSel] as const,
  )
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(300)
  const cards = page.locator(`${gridSel} ${cardSel}`)
  const shots: PNG[] = []
  for (let i = 0; i < (await cards.count()); i++) {
    // The two grids start at different fractions of a pixel (the modal is centered, V2's page is not), and each line of
    // text snaps to the screen's pixels on its own: a card at y = 229.33 and one at 147.59 draw some lines a pixel apart.
    // So the scrolling layer and then the card (position: relative) are moved onto whole pixels, and the cut is rounded.
    const box = await cards.nth(i).evaluate((e) => {
      e.scrollIntoView({ block: 'center', behavior: 'instant' })
      const card = e as HTMLElement
      const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1
      // Text snaps within its scrolling layer, so that layer goes onto a whole pixel first, then the card inside it.
      const snap = (el: HTMLElement, from: { left: number; top: number }) => {
        if (getComputedStyle(el).position === 'static') el.style.position = 'relative'
        // A few passes: under the desktop zoom an offset lands on layout units, a few hundredths of a pixel off.
        let left = 0
        let top = 0
        for (let pass = 0; pass < 4; pass++) {
          const b = el.getBoundingClientRect()
          left += (Math.round(b.left - from.left) - (b.left - from.left)) / zoom
          top += (Math.round(b.top - from.top) - (b.top - from.top)) / zoom
          el.style.left = `${left}px`
          el.style.top = `${top}px`
        }
      }
      let layer: HTMLElement | null = card.parentElement
      while (layer && !/(auto|scroll)/.test(getComputedStyle(layer).overflowY)) layer = layer.parentElement
      if (layer) snap(layer, { left: 0, top: 0 })
      snap(card, layer ? layer.getBoundingClientRect() : { left: 0, top: 0 })
      const r = card.getBoundingClientRect()
      return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
    })
    await page.waitForTimeout(80)
    shots.push(PNG.sync.read(await page.screenshot({ clip: box, animations: 'disabled', caret: 'hide' })))
  }
  const own = await page.evaluate((sel) => {
    const grid = document.querySelector(sel) as HTMLElement
    return { width: grid.clientWidth, columns: getComputedStyle(grid).gridTemplateColumns }
  }, gridSel)
  return { shots, layout: own }
}

// The cards one under another, each pair compared over the box both cover; what only one side covers counts as differing.
function stackCompare(v2: PNG[], ours: PNG[]) {
  const width = Math.max(...v2.map((p) => p.width), ...ours.map((p) => p.width))
  const gap = 8
  const heights = v2.map((p, i) => Math.max(p.height, ours[i]?.height ?? 0))
  const height = heights.reduce((a, b) => a + b + gap, 0)
  const cols = [0, 1, 2].map(() => {
    const c = new PNG({ width, height })
    c.data.fill(255)
    return c
  })
  let differing = 0
  let total = 0
  let y = 0
  v2.forEach((a, i) => {
    const b = ours[i]
    const w = Math.min(a.width, b?.width ?? 0)
    const h = Math.min(a.height, b?.height ?? 0)
    if (b && w > 0 && h > 0) {
      const cropA = new PNG({ width: w, height: h })
      const cropB = new PNG({ width: w, height: h })
      const diff = new PNG({ width: w, height: h })
      PNG.bitblt(a, cropA, 0, 0, w, h, 0, 0)
      PNG.bitblt(b, cropB, 0, 0, w, h, 0, 0)
      differing += pixelmatch(cropA.data, cropB.data, diff.data, w, h, { threshold: 0.1 })
      PNG.bitblt(diff, cols[2], 0, 0, w, h, 0, y)
      PNG.bitblt(b, cols[1], 0, 0, b.width, b.height, 0, y)
    }
    const area = Math.max(a.width, b?.width ?? 0) * Math.max(a.height, b?.height ?? 0)
    differing += area - w * h
    total += area
    PNG.bitblt(a, cols[0], 0, 0, a.width, a.height, 0, y)
    y += heights[i] + gap
  })
  return { image: sideBySide(cols), differing, total }
}

// [cx-env V2 | DevRounds | diff], 8 px apart.
function sideBySide(images: PNG[]): PNG {
  const gap = 8
  const { width, height } = images[0]
  const out = new PNG({ width: width * images.length + gap * (images.length - 1), height })
  out.data.fill(255)
  images.forEach((image, i) => {
    PNG.bitblt(image, out, 0, 0, width, height, i * (width + gap), 0)
  })
  return out
}

const cx = await cxEnvServer()
const dr = devroundsServer()
const [cxUrl, drUrl] = await Promise.all([listen(cx), listen(dr)])
// `V2_DIFF_SERVE=1` keeps both sides up for a look in a browser instead of shooting them.
if (process.env.V2_DIFF_SERVE) {
  console.log(`cx-env ${cxUrl}  DevRounds ${drUrl}`)
  await new Promise(() => {})
}
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const lines: string[] = []
let failed = false
try {
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
        hasTouch: viewport.name === 'phone',
        isMobile: viewport.name === 'phone',
      })
      await context.addInitScript(
        ([key, value]) => {
          localStorage.setItem(key, value)
          localStorage.setItem('devrounds.project', 'devrounds')
        },
        ['devrounds.theme', theme],
      )
      const page = await context.newPage()
      if (REGION) {
        const ours = await shootCards(page, `${drUrl}/#${values.hash}`, FLOOR[theme])
        const v2 = await shootCards(page, `${cxUrl}/#${REGION.cx}`, FLOOR[theme], ours.layout)
        await context.close()
        const { image, differing, total } = stackCompare(v2.shots, ours.shots)
        const pct = (differing / total) * 100
        const name = `${REGION.name}-cards-${viewport.name}-${theme}`
        writeFileSync(join(OUT, `${name}.png`), PNG.sync.write(image))
        const ok = v2.shots.length === ours.shots.length && pct <= LIMIT_PCT
        failed ||= !ok
        lines.push(
          `| ${name} | ${viewport.width}×${viewport.height}, ${ours.shots.length} cards, grid ${ours.layout.width} px | ${differing} | ${pct.toFixed(3)}% | ${ok ? 'ok' : 'FAIL'} |`,
        )
        continue
      }
      const trace = values.hash === 'trace/run'
      const run = values.hash === 'fluxo/execucoes/run'
      const esteira = values.hash === 'fluxo/esteira/task-to-pr/run'
      const cxHash = trace
        ? TRACE.cxHash
        : run
          ? FLUXO.cxHash
          : esteira
            ? ESTEIRA.cxHash
            : isBrowser
              ? 'integrations'
              : values.hash
      const drHash = trace
        ? TRACE.drHash
        : run
          ? FLUXO.drHash
          : esteira
            ? ESTEIRA.drHash
            : isBrowser
              ? '/browser'
              : values.hash
      const v2 = await shoot(page, `${cxUrl}/${isV1 ? 'v1/' : ''}#${cxHash}`)
      const ours = await shoot(page, `${drUrl}/#${drHash}`)
      await context.close()
      const diff = new PNG({ width: v2.width, height: v2.height })
      const differing = pixelmatch(v2.data, ours.data, diff.data, v2.width, v2.height, { threshold: 0.1 })
      const pct = (differing / (v2.width * v2.height)) * 100
      const name = `${values.hash.replaceAll('/', '-')}${values.act ? `-${values.act}` : ''}-${viewport.name}-${theme}`
      writeFileSync(join(OUT, `${name}.png`), PNG.sync.write(sideBySide([v2, ours, diff])))
      const ok = pct <= LIMIT_PCT
      failed ||= !ok
      lines.push(
        `| ${name} | ${viewport.width}×${viewport.height} | ${differing} | ${pct.toFixed(3)}% | ${ok ? 'ok' : 'FAIL'} |`,
      )
    }
  }
} finally {
  await browser.close()
  cx.close()
  dr.close()
}

const report = [
  `# V2 pixel diff (${new Date().toISOString()})`,
  '',
  `cx-env ${CX_UI} vs DevRounds web/dist, limit ${LIMIT_PCT}% (pixelmatch threshold 0.1), whole page, no mask.`,
  'Each PNG: cx-env V2 | DevRounds | diff.',
  '',
  '| variant | viewport | pixels | diff | result |',
  '|-|-|-|-|-|',
  ...lines,
  '',
].join('\n')
writeFileSync(join(OUT, 'report.md'), report)
console.log(report)
process.exitCode = failed ? 1 : 0
