/**
 * Formatters of the Fluxo screens (phase 7, 03/11/2026). `page-source.ts` inlines this file into `page.html` with its
 * types erased, like `trace-format.ts`: keep it pure, self-contained, free of Node APIs, and every name prefixed with
 * `flow`/`FLOW_` (it shares the page script's scope). Everything a person reads is Portuguese: the daemon's English
 * codes are translated here, never shown raw.
 */

/** Run status -> [label, chip class] (chip classes of the Rastro design). */
export const FLOW_RUN_STATUS: Record<string, [string, string]> = {
  running: ['rodando', 's-run'],
  done: ['concluída', 's-pr'],
  parked: ['parada', 's-fail'],
  cancelled: ['cancelada', 's-aband'],
  needs_attention: ['precisa de você', 's-int'],
}

/** Step status -> [label, chip class]. */
export const FLOW_STEP_STATUS: Record<string, [string, string]> = {
  pending: ['esperando', 's-abort'],
  running: ['rodando', 's-run'],
  done: ['feita', 's-pr'],
  failed: ['falhou', 's-fail'],
  cancelled: ['cancelada', 's-aband'],
}

/** Step type -> label. */
export const FLOW_NODE_TYPE: Record<string, string> = {
  shell: 'comando',
  agent: 'agente',
  action: 'ação',
  approval: 'aprovação',
  wait: 'espera',
  map: 'em lote',
  branch: 'decisão',
  enqueue: 'fila',
  park: 'parada',
}

/** Queue state -> [label, chip class]. */
export const FLOW_QUEUE_STATE: Record<string, [string, string]> = {
  active: ['ativa', 's-pr'],
  paused: ['pausada', 's-int'],
  draining: ['esvaziando', 's-run'],
}

/** Kernel job state -> label. */
export const FLOW_JOB_STATE: Record<string, string> = {
  queued: 'na fila',
  assigned: 'separado',
  transitioning: 'subindo',
  canary: 'testando',
  running: 'rodando',
  awaiting_human: 'com você',
  env_failed: 'ambiente falhou',
  parked: 'parado',
  dead_letter: 'parado (antigo)',
  done: 'feito',
  failed: 'falhou',
  cancelled: 'cancelado',
}

/** Run outcomes the engine writes -> Portuguese. */
export const FLOW_OUTCOME: Record<string, string> = {
  over_budget: 'sem orçamento',
  agent_killed: 'agente desligado',
  agent_unknown: 'agente não definido',
  agent_disabled: 'agente desligado na configuração',
  agent_invalid: 'agente inválido',
  rejected: 'recusada',
  timeout: 'tempo esgotado',
  loop_limit: 'voltas demais',
  needs_attention: 'precisa de você',
  parked: 'parada',
  failed: 'falhou',
  cancelled: 'cancelada',
  done: 'concluída',
}

/** Proposal status -> [label, chip class]. */
export const FLOW_PROPOSAL_STATUS: Record<string, [string, string]> = {
  open: ['aberta', 's-int'],
  applied: ['aplicada', 's-pr'],
  dismissed: ['descartada', 's-aband'],
}

/** Alert rule -> label. */
export const FLOW_ALERT_RULE: Record<string, string> = {
  'run.attention': 'execução',
  'agent.killed': 'agente desligado',
  'agent.budget': 'orçamento',
  'queue.alert': 'fila',
  'queue.stall': 'fila parada',
  'daemon.health': 'saúde do motor',
  'agent.write': 'ação de agente',
  'proposal.open': 'proposta',
  'job.config': 'máquina',
  'prep.regression': 'preparação',
}

/** What the delivery policy did -> label. */
export const FLOW_ALERT_NOTIFY: Record<string, string> = {
  baseline: 'já existia',
  pushed: 'enviado',
  summary: 'no resumo de vários',
  toast: 'aviso do Windows',
  event: 'só registrado',
  digest: 'no resumo do dia',
  muted: 'silenciado',
  capped: 'limite da hora',
  failed: 'falhou o envio',
  quiet: 'horário de silêncio (vai no resumo)',
}

/** The daemon's refusal codes -> what the person reads. Unknown codes fall back to a generic sentence plus the code. */
export const FLOW_ERROR: Record<string, string> = {
  FORBIDDEN: 'Recusado: o pedido não veio deste painel.',
  REASON_REQUIRED: 'Diga o motivo: ele vai para o registro.',
  KILL_FORBIDDEN: 'Esse agente é protegido ou o desligamento é de outra pessoa.',
  KILL_NOT_SET: 'Esse agente não está desligado.',
  QUEUE_STATE_FORBIDDEN: 'Essa pausa foi posta por uma pessoa: só uma pessoa retoma.',
  TRIGGER_RESUME_FORBIDDEN: 'Essa pausa foi posta por uma pessoa: só uma pessoa retoma.',
  TRIGGER_PAUSED: 'O gatilho está pausado.',
  TRIGGER_DISABLED: 'O gatilho está desligado.',
  TRIGGER_BLOCKED: 'O gatilho está bloqueado.',
  TRIGGER_UNKNOWN: 'Esse gatilho não existe mais.',
  SIGNAL_NOT_WAITING: 'Essa execução não está esperando aprovação.',
  SIGNAL_FORBIDDEN: 'Só uma pessoa aprova.',
  RUN_UNKNOWN: 'Essa execução não existe mais.',
  RUN_NOT_LIVE: 'Essa execução já terminou.',
  PROPOSAL_NOT_OPEN: 'Essa proposta já foi decidida.',
  PROPOSAL_UNKNOWN: 'Essa proposta não existe mais.',
  PROPOSAL_INVALID: 'A proposta não vale mais contra as definições de agora.',
  PROPOSAL_FORBIDDEN: 'Só uma pessoa decide uma proposta.',
  AGENT_UNKNOWN: 'Esse agente não existe.',
  ALERTS_FORBIDDEN: 'Só uma pessoa mexe nos alertas.',
  PUSH_ENDPOINT_REFUSED: 'Este navegador entregou um endereço de notificação desconhecido.',
  PUSH_KEY_INVALID: 'As chaves de notificação deste navegador são inválidas.',
  PUSH_DEVICE_UNKNOWN: 'Esse aparelho já foi removido.',
  PLAN_RISKY: 'A mudança é arriscada: confirme para aplicar mesmo assim.',
  INPUT_INVALID: 'A entrada não vale para esse fluxo.',
  NOT_FOUND: 'Não encontrado.',
  AGENT_BUSY: 'O agente está trabalhando nesta sessão agora.',
  NO_AGENT: 'Nenhum agente do motor passou por esta task ainda.',
  RUN_DUPLICATE: 'Já tem uma mensagem sendo respondida nessa sessão: espere a resposta.',
}

/** Agent role -> label. */
export const FLOW_ROLE: Record<string, string> = { observer: 'observador', architect: 'arquiteto', worker: 'executor' }

/** Who did it, as a person reads it: no actor codes on screen (`human`, `session:x`, `agent:x`, `trigger:x`). */
export function flowActor(actor: string | null | undefined): string {
  if (!actor) return '–'
  if (actor === 'human') return 'você'
  const at = actor.indexOf(':')
  const kind = at < 0 ? actor : actor.slice(0, at)
  const name = at < 0 ? '' : actor.slice(at + 1)
  if (kind === 'session') return `sessão ${name}`
  if (kind === 'agent') return `agente ${name}`
  if (kind === 'trigger') return `gatilho ${name}`
  return actor
}

export function flowErrorText(code: string | null | undefined): string {
  if (code && FLOW_ERROR[code]) return FLOW_ERROR[code]
  return `Não deu certo${code ? ` (${code})` : ''}.`
}

export function flowTokens(n: number | null | undefined): string {
  const v = Number(n ?? 0)
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace('.', ',')} mi`
  if (v >= 10_000) return `${Math.round(v / 1000)} mil`
  return v.toLocaleString('pt-BR')
}

export function flowMoney(usd: number | null | undefined): string {
  return `US$ ${Number(usd ?? 0)
    .toFixed(2)
    .replace('.', ',')}`
}

/** What the run is about, for a card: the TAG, the PR, else the flow alone. */
export function flowRunSubject(run: { flow: string; input?: Record<string, unknown> | null }): string {
  const input = run.input ?? {}
  if (typeof input.pr === 'number') return `PR #${input.pr}`
  if (typeof input.tag === 'string') return input.tag
  return ''
}

/** Why a run stopped, in Portuguese (outcome first, else the error's first line). */
export function flowRunReason(run: { status: string; outcome?: string | null; error?: string | null }): string | null {
  if (run.status !== 'parked' && run.status !== 'needs_attention' && run.status !== 'cancelled') return null
  // `parked` says what the status chip already says: a park node's reason is the error.
  const outcome =
    run.outcome && run.outcome !== run.status && run.outcome !== 'parked'
      ? (FLOW_OUTCOME[run.outcome] ?? run.outcome)
      : null
  const error = run.error ? run.error.split('\n')[0].slice(0, 240) : null
  return [outcome, error].filter(Boolean).join(' · ') || null
}

export type FlowRunAction = 'approve' | 'reject' | 'cancel'

/** The deliberate clicks a run offers (the daemon re-checks each one). */
export function flowRunActions(run: { status: string }, awaitingApproval: boolean): FlowRunAction[] {
  if (run.status !== 'running') return []
  return awaitingApproval ? ['approve', 'reject', 'cancel'] : ['cancel']
}

/** Budget use as a share 0..1 of the tighter daily cap, or null without one. */
export function flowBudgetShare(
  spent: { tokens: number; usd: number },
  budget: { tokensPerDay?: number; usdPerDay?: number } | null | undefined,
): number | null {
  if (!budget) return null
  const shares = [
    budget.tokensPerDay ? spent.tokens / budget.tokensPerDay : null,
    budget.usdPerDay ? spent.usd / budget.usdPerDay : null,
  ].filter((x): x is number => x !== null)
  return shares.length === 0 ? null : Math.max(...shares)
}

/**
 * Can this browser receive push, and what to tell him when not. iOS/iPadOS deliver Web Push only to a page added to the
 * home screen (16.4+), so a Safari tab gets the hint instead of a button that cannot work.
 */
export function flowPushSupport(env: {
  hasSw: boolean
  hasPush: boolean
  hasNotification: boolean
  secure: boolean
  ios: boolean
  standalone: boolean
  permission: string | null
}): { state: 'ok' | 'denied' | 'ios-install' | 'insecure' | 'unsupported'; text: string } {
  if (!env.secure) return { state: 'insecure', text: 'Notificações só funcionam pelo endereço https do painel.' }
  if (env.ios && !env.standalone)
    return {
      state: 'ios-install',
      text: 'No iPhone, toque em Compartilhar → Adicionar à Tela de Início, abra o painel por lá e ative aqui.',
    }
  if (!env.hasSw || !env.hasPush || !env.hasNotification)
    return {
      state: 'unsupported',
      text: 'Este navegador não recebe notificações. Os alertas vão para o aviso do Windows.',
    }
  if (env.permission === 'denied')
    return { state: 'denied', text: 'As notificações deste site estão bloqueadas nas configurações do navegador.' }
  return { state: 'ok', text: '' }
}

/**
 * The rules a device may silence, in the order the Preferências modal lists them. Same set as alerts/prefs.ts
 * MUTABLE_RULES (a test pins it): this file is inlined into the page and cannot import the daemon's module.
 */
export const FLOW_PUSH_RULES = [
  'run.attention',
  'agent.killed',
  'agent.budget',
  'queue.alert',
  'queue.stall',
  'daemon.health',
] as const

/** One line saying what a device receives (its row on the Alertas screen). */
export function flowPrefsSummary(
  p:
    | { muted: string[]; digestOnly: boolean; quiet: { from: string; to: string } | null; wakeForHealth: boolean }
    | null
    | undefined,
): string {
  if (!p) return 'todos os alertas'
  if (p.digestOnly) return 'só o resumo diário'
  const parts = [
    p.muted.length === 0 ? 'todos os alertas' : `${p.muted.length} silenciado${p.muted.length === 1 ? '' : 's'}`,
  ]
  if (p.quiet)
    parts.push(`silêncio ${p.quiet.from}–${p.quiet.to}${p.wakeForHealth ? ' (acorda para a saúde do motor)' : ''}`)
  return parts.join(' · ')
}

/** A short label for this device (stored with the subscription; the panel lists devices by it). */
export function flowDeviceLabel(ua: string): string {
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X/.test(ua)
            ? 'Mac'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'aparelho'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : ''
  return browser ? `${os} · ${browser}` : os
}

/** The digest as lines for the panel card. */
export function flowDigestLines(
  d: {
    totals: { done: number; parked: number; needsAttention: number; cancelled: number }
    prs: string[]
    agents: { agent: string; tokens: number; usd: number }[]
    failures: { class: string; n: number }[]
    proposalsOpen: number
    alerts: { opened: number; held?: string[] }
  } | null,
): string[] {
  if (!d) return []
  const stopped = d.totals.parked + d.totals.needsAttention
  const tokens = d.agents.reduce((s, a) => s + a.tokens, 0)
  const usd = d.agents.reduce((s, a) => s + a.usd, 0)
  const held = d.alerts.held ?? []
  return [
    `${d.totals.done} concluída${d.totals.done === 1 ? '' : 's'} · ${stopped} parada${stopped === 1 ? '' : 's'}${d.totals.cancelled ? ` · ${d.totals.cancelled} cancelada${d.totals.cancelled === 1 ? '' : 's'}` : ''}`,
    `${d.prs.length} PR${d.prs.length === 1 ? '' : 's'} aberta${d.prs.length === 1 ? '' : 's'}`,
    `${flowTokens(tokens)} tokens · ${flowMoney(usd)}`,
    ...(d.failures.length > 0
      ? [
          `Falhas mais comuns: ${d.failures
            .slice(0, 3)
            .map((f) => `${f.class} ×${f.n}`)
            .join(', ')}`,
        ]
      : []),
    ...(d.alerts.opened > 0 ? [`${d.alerts.opened} alerta${d.alerts.opened === 1 ? '' : 's'} no período`] : []),
    ...(held.length > 0
      ? [
          `${held.length} segurado${held.length === 1 ? '' : 's'} no horário de silêncio: ${held.slice(0, 3).join('; ')}${held.length > 3 ? '…' : ''}`,
        ]
      : []),
    ...(d.proposalsOpen > 0 ? [`${d.proposalsOpen} proposta${d.proposalsOpen === 1 ? '' : 's'} esperando você`] : []),
  ]
}
