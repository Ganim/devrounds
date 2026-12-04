import type {
  SessionDetailJson,
  SessionJson,
  SessionSubagentJson,
  SessionTurnJson,
  SpeechTranscriberJson,
} from '../../data/contract.ts'
import { ago, baseName, money, pct, plural } from '../../ui/v2/format.ts'
import { V2_ICONS } from '../../ui/v2/icons.ts'
import { esc, md } from '../../ui/v2/md.ts'
import type { V2Tone } from './v2.ts'

// cx-env V2's session modal markup (page-v2.html @7d69dd2 `terminalPanel`, `subtasksFold`, `turnBubbles`, `bubble`,
// `modelPick`, `voicePick`, `queueChip`, `contextMini`) over a DevRounds session: the same strings, so v2.css draws the
// same pixels. Each returns an HTML string whose text is escaped; V2Panel.tsx renders it with ui/v2/html.tsx and handles
// its `data-*` buttons by delegation, as the panel does.

const ICONS = V2_ICONS

/** cx-env `since`: a relative time the 10 s timer keeps moving. */
const since = (at: string | number | null | undefined) =>
  at === null || at === undefined
    ? ''
    : `<time data-ts="${typeof at === 'string' ? Date.parse(at) : at}">há ${ago(at)}</time>`
const chip = (label: string, cls = '') => `<span class="chip ${cls}">${esc(label)}</span>`
const headStatus = (label: string, cls: V2Tone) =>
  `<span class="st ${cls}"><span class="dot ${cls === 'ok' ? 'live' : cls}"></span>${esc(label)}</span>`
const level = (p: number) => (p >= 85 ? 'bad' : p >= 60 ? 'warn' : '')
function ring(p: number, cls = '') {
  const r = 15.5
  const c = 2 * Math.PI * r
  const v = Math.max(0, Math.min(100, p))
  return `<svg viewBox="0 0 40 40"><circle class="track" cx="20" cy="20" r="${r}"/><circle class="arc ${cls || level(v)}" cx="20" cy="20" r="${r}" stroke-dasharray="${((v / 100) * c).toFixed(2)} ${c.toFixed(2)}"/></svg>`
}
const tokens = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(n >= 1e7 || n % 1e6 === 0 ? 0 : 1).replace('.', ',')} mi`
    : n >= 1e3
      ? `${Math.round(n / 1e3)} mil`
      : String(n)
const moneyShort = (v: number) => money(v).replace(/^US/, '<span class="pfx">US</span>')

/** cx-env `modelInfo(...).name` for a Claude id ("claude-opus-5-5" → "Claude Opus 5.5"); other ids as they are. */
export function modelName(id: string | null): string {
  if (!id) return '—'
  const title = (f: string) => f.charAt(0).toUpperCase() + f.slice(1)
  let r = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id.toLowerCase())
  if (r) return `Claude ${title(r[1])} ${r[2]}${r[3] ? `.${r[3]}` : ''}`
  r = /^claude-(\d+)-(\d+)-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id.toLowerCase())
  if (r) return `Claude ${title(r[3])} ${r[1]}.${r[2]}`
  return id
}

/** The modal's head: title (renames in place), state · folder, and descartar, destravar, localizar, fechar. */
export function panelHead(s: SessionJson, title: string, state: [string, V2Tone]): string {
  const online = s.state !== 'ended'
  const id = esc(s.id)
  return `<div class="head-id"><h2><span class="ttl-edit" data-title-edit="${id}" title="Clique para renomear (só no painel)">${esc(title)}</span></h2><div class="head-sub">${headStatus(state[0], state[1])}<span class="rest"> · ${esc(baseName(s.cwd) || 'sessão')}</span></div></div>
      <button class="iconbtn trash-btn" data-end-session="${id}" data-online="${online ? 1 : 0}" title="${online ? 'Fechar a sessão (envia /exit)' : 'Remover este cartão do painel'}">${ICONS.trash}</button>
      <span class="head-sep" aria-hidden="true"></span>
      <button class="iconbtn" data-unstick="${id}" ${online ? '' : 'disabled'} title="Destravar o terminal">${ICONS.refresh}</button>
      <button class="iconbtn focus-btn" data-focus="${id}" ${online ? '' : 'disabled'} title="Trazer o terminal para frente, maximizado">${ICONS.target}</button>
      <button class="iconbtn" data-close title="Fechar o painel">${ICONS.close}</button>`
}

const SUBAGENT_STATUS: Record<string, [string, string]> = {
  pending: ['na fila', ''],
  running: ['rodando', 'info'],
  waiting: ['aguardando', 'warn'],
  idle: ['parado', ''],
  completed: ['concluído', 'ok'],
  failed: ['falhou', 'bad'],
  killed: ['interrompido', 'bad'],
}
/** cx-env SUBTASK_LINGER_MS: a finished subtask stays a few minutes, then leaves (it does not become history). */
const SUBTASK_LINGER_MS = 5 * 60_000

/** "Subtarefas · N rodando de M": the runtime's subagents and the session's child sessions; '' with none. */
export function subtasksFold(
  agentsAll: SessionSubagentJson[],
  children: SessionJson[],
  open: Set<string>,
  now = Date.now(),
): string {
  const agents = agentsAll.filter(
    (a) => a.status === 'running' || a.endedAt === null || now - Date.parse(a.endedAt) < SUBTASK_LINGER_MS,
  )
  if (agents.length === 0 && children.length === 0) return ''
  const working = (c: SessionJson) => c.state === 'working' || c.state === 'stalled'
  const running = agents.filter((a) => a.status === 'running').length + children.filter(working).length
  const detail = (pairs: [string, string | null][]) =>
    `<div class="row-detail">${pairs
      .filter(([, v]) => v !== null && v !== '')
      .map(([l, v]) => `<span class="l">${l}</span><span class="mono">${esc(String(v))}</span>`)
      .join('')}</div>`
  const agentRows = agents
    .map((a, idx) => {
      const key = `a-${a.startedAt ? Date.parse(a.startedAt) : idx}`
      const [label, cls] = SUBAGENT_STATUS[a.status] ?? [a.status, '']
      const on = open.has(key)
      return `<div data-key="${key}"><div class="row${on ? ' on' : ''}" data-subtask="${key}"><span class="name" title="${esc(a.description)}">${esc(a.description)}</span>${chip(label, cls)}</div>
        ${
          on
            ? detail([
                ['tipo', a.type],
                ['começou', a.startedAt ? `há ${ago(a.startedAt)}` : null],
                ['terminou', a.endedAt ? `há ${ago(a.endedAt)}` : null],
              ])
            : ''
        }</div>`
    })
    .join('')
  const childRows = children
    .map((c) => {
      const key = `c-${c.id}`
      const [label, cls] = c.state === 'ended' ? ['encerrado', ''] : working(c) ? ['rodando', 'info'] : ['parado', '']
      const on = open.has(key)
      return `<div data-key="${key}"><div class="row${on ? ' on' : ''}" data-subtask="${key}"><span class="name">claude -p · ${esc(c.task ?? c.id.slice(0, 8))}</span>${chip(label, cls)}</div>
        ${
          on
            ? detail([
                ['sessão', c.id],
                ['começou', `há ${ago(c.createdAt)}`],
              ])
            : ''
        }</div>`
    })
    .join('')
  return `<details class="fold" data-key="fold-subtasks"><summary>Subtarefas <span class="dim">· ${running} rodando de ${agents.length + children.length}</span><span class="chev">${ICONS.chevron}</span></summary><div class="rows">${childRows}${agentRows}</div></details>`
}

/** What a bubble holds, for copy and forward, by its `data-msg` key. */
export type Bubbles = Map<string, string>

function bubble(bubbles: Bubbles, key: string, who: string, text: string, cls = '') {
  bubbles.set(key, text)
  const tools = `<span class="tools"><button type="button" data-copy="${esc(key)}" title="Copiar" aria-label="Copiar mensagem">${ICONS.copy}</button><button type="button" data-forward="${esc(key)}" title="Encaminhar para outro terminal" aria-label="Encaminhar mensagem">${ICONS.forward}</button></span>`
  return `<div class="msg ${cls}" data-msg="${esc(key)}"><div class="who">${who}${tools}</div>${text ? md(text) : ''}</div>`
}

/** A prompt and the answer it got, as cx-env's turns: the stored rows paired in order. */
type Turn = { id: string; prompt: SessionTurnJson | null; answer: SessionTurnJson | null }
export function pairTurns(rows: SessionTurnJson[]): Turn[] {
  const turns: Turn[] = []
  for (const row of rows) {
    const last = turns[turns.length - 1]
    if (row.role === 'assistant' && last && last.answer === null) last.answer = row
    else
      turns.push(
        row.role === 'user' ? { id: row.seq, prompt: row, answer: null } : { id: row.seq, prompt: null, answer: row },
      )
  }
  return turns
}

/**
 * The conversation: each turn's prompt ("você pelo painel" when the panel sent it, "você no terminal" otherwise) and
 * answer, the typing dots while the agent works, or the empty line. `older`: turns before the first one shown.
 */
export function thread(
  bubbles: Bubbles,
  rows: SessionTurnJson[],
  fromPanel: Set<string>,
  working: boolean,
  more: boolean,
): string {
  const turns = pairTurns(rows)
  const html = turns
    .map((t) => {
      const q = t.prompt
        ? bubble(
            bubbles,
            `turn:${t.id}:q`,
            `${fromPanel.has(t.prompt.text.trim()) ? 'você pelo painel' : 'você no terminal'} · ${since(t.prompt.at)} `,
            t.prompt.text,
            'sent',
          )
        : ''
      const a = t.answer ? bubble(bubbles, `turn:${t.id}:a`, `terminal · ${since(t.answer.at)}`, t.answer.text) : ''
      return `<div data-key="turn-${esc(t.id)}">
      ${q}
      ${a}
    </div>`
    })
    .join('')
  const typing = working
    ? '<div class="msg typing" data-key="typing" title="A sessão está trabalhando nisso"><span class="dots"><span></span><span></span><span></span></span></div>'
    : ''
  const earlier = more
    ? '<button type="button" class="btn small more-turns" data-key="more" data-more-turns>mensagens anteriores</button>'
    : ''
  return earlier + html + typing
}

/** The body under the head: the offline banner, "Conversa" and the thread. */
export function panelBody(s: SessionJson, threadHtml: string, awaiting: boolean): string {
  return `


      ${s.state === 'ended' ? `<div class="banner warn" style="margin-top:10px">Terminal offline · visto ${since(s.endedAt ?? s.stateAt)}. Instruções só são aceitas com ele online.</div>` : ''}

      <div class="groupname">Conversa</div>
      <div data-key="thread" class="${awaiting ? 'awaiting' : ''}">${threadHtml || '<div class="empty">Nada trocado por aqui ainda. Escreva abaixo: vira um prompt nessa sessão.</div>'}</div>`
}

/** The model chip: the reported model (or the one asked for, until it reports), switched by the picker. */
export function modelPick(s: SessionDetailJson, wanted: string | null): string {
  const current = wanted ?? s.model
  return `<button type="button" class="pick" data-key="model" data-pick-model="${esc(s.id)}" ${s.state !== 'ended' ? '' : 'disabled'} title="Trocar o modelo desta sessão (envia /model)">${esc(modelName(current)).replace(/^Claude /, '<span class="pfx">Claude </span>')}${ICONS.chevron}</button>${wanted ? '<span class="dim" data-key="model-wait" style="font-size:12px">trocando…</span>' : ''}`
}

/** The transcriber the next recording uses: the member's pick, else the first ready one. */
export const voiceNow = (transcribers: SpeechTranscriberJson[], chosen: string | null) =>
  transcribers.find((t) => t.provider === chosen) ?? transcribers.find((t) => t.ready)

const thousands = (n: number) => n.toLocaleString('pt-BR')
// cx-env VOICE_REASONS in DevRounds' terms: the engine's DR315 reasons (engines/speech/service.ts `pick`).
const voiceReason = (reason: string | null) =>
  reason === null
    ? 'indisponível'
    : reason === 'it is disabled'
      ? 'desligado'
      : /secret|account_id/.test(reason)
        ? 'sem credenciais'
        : 'indisponível'
const usageLine = (t: SpeechTranscriberJson) =>
  t.usage ? `${thousands(t.usage.used)} de ${thousands(t.usage.limit)} hoje` : t.provider

/** The transcriber chip ("Whisper nuvem" or "Whisper local"), its tip with today's use of a metered one. */
export function voicePick(transcribers: SpeechTranscriberJson[], chosen: string | null): string {
  const now = voiceNow(transcribers, chosen)
  if (!now) return ''
  const tip = now.local
    ? `Whisper local${now.ready ? '' : ` (${voiceReason(now.reason)})`}. Trocar de Whisper`
    : `Whisper na nuvem (${usageLine(now)}). Trocar de Whisper`
  return `<button type="button" class="pick" data-key="voice" data-pick-voice title="${esc(tip)}"><span class="pfx">Whisper </span>${now.local ? 'local' : 'nuvem'}${ICONS.chevron}</button>`
}

// The vendor behind a cloud transcriber, as cx-env names its one ("Nuvem (Cloudflare)").
const VENDORS: Record<string, string> = { 'cloudflare-ai': 'Cloudflare' }

/** cx-env `openVoicePicker`'s options: each transcriber, the one in use ticked, one not ready disabled with why. */
export function voiceOptions(transcribers: SpeechTranscriberJson[], chosen: string | null): string {
  const now = voiceNow(transcribers, chosen)
  return transcribers
    .map((t) => {
      const on = t.provider === now?.provider
      const name = t.local ? 'Local (esta máquina)' : `Nuvem (${VENDORS[t.provider] ?? t.provider})`
      const sub = !t.ready ? voiceReason(t.reason) : t.local ? 'o áudio não sai daqui' : usageLine(t)
      return `<button type="button" class="opt${on ? ' on' : ''}" data-voice-pick="${esc(t.provider)}" ${t.ready ? '' : 'disabled'}><span>${esc(name)}</span><span class="id">${esc(sub)}</span>${on ? `<span class="tick">${ICONS.tick}</span>` : ''}</button>`
    })
    .join('')
}

// cx-env's model picker (`modelInfo`, `modelSections`, `renderModelList`): the gateway mixes naming schemes, so the
// provider, family and version are read off the id for Claude and off the name for the others.
const CLAUDE_FAMILY_RANK: Record<string, number> = { fable: 0, opus: 1, sonnet: 2, haiku: 3 }
export const MODEL_PROVIDERS: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', other: 'Outros' }
type ModelInfo = {
  id: string
  provider: string
  family: string
  rank: number
  version: [number, number]
  kind: 'chat' | 'image'
  name: string
}
function modelInfo(m: { id: string; name: string }): ModelInfo {
  const id = m.id.toLowerCase()
  const title = (f: string) => f.charAt(0).toUpperCase() + f.slice(1)
  let r = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (r)
    return {
      id: m.id,
      provider: 'anthropic',
      family: r[1],
      rank: CLAUDE_FAMILY_RANK[r[1]],
      version: [Number(r[2]), Number(r[3] ?? 0)],
      kind: 'chat',
      name: `Claude ${title(r[1])} ${r[2]}${r[3] ? `.${r[3]}` : ''}`,
    }
  r = /^claude-(\d+)-(\d+)-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id)
  if (r)
    return {
      id: m.id,
      provider: 'anthropic',
      family: r[3],
      rank: CLAUDE_FAMILY_RANK[r[3]],
      version: [Number(r[1]), Number(r[2])],
      kind: 'chat',
      name: `Claude ${title(r[3])} ${r[1]}.${r[2]}`,
    }
  const provider = /^claude\b/i.test(m.name)
    ? 'anthropic'
    : /^(gpt|codex|o\d)\b|openai/i.test(m.name)
      ? 'openai'
      : 'other'
  const v = /(\d+)(?:\.(\d+))?/.exec(m.name)
  const family = m.name
    .replace(/[\s-]*\d+(?:\.\d+)?/, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  return {
    id: m.id,
    provider,
    family: `${provider}:${family}`,
    rank: 9,
    version: v ? [Number(v[1]), Number(v[2] ?? 0)] : [0, 0],
    kind: /\bimage\b/i.test(m.name) ? 'image' : 'chat',
    name: m.name,
  }
}
function modelSections(list: ModelInfo[]): [string, ModelInfo[]][] {
  const byVersion = (a: ModelInfo, b: ModelInfo) => b.version[0] - a.version[0] || b.version[1] - a.version[1]
  const order = (a: ModelInfo, b: ModelInfo) => a.rank - b.rank || byVersion(a, b) || a.name.localeCompare(b.name)
  const families = new Map<string, ModelInfo[]>()
  for (const m of list) families.set(m.family, [...(families.get(m.family) ?? []), m])
  const latest: ModelInfo[] = []
  const older: ModelInfo[] = []
  const image: ModelInfo[] = []
  for (const group of families.values()) {
    group.sort(byVersion)
    group.forEach((m, i) => {
      ;(m.kind === 'image' ? image : i === 0 ? latest : older).push(m)
    })
  }
  const sections: [string, ModelInfo[]][] = [
    ['Mais recentes', latest.sort(order)],
    ['Versões anteriores', older.sort(order)],
    ['Imagem', image.sort(byVersion)],
  ]
  return sections.filter(([, l]) => l.length > 0)
}

/**
 * The open model picker: provider tabs (none with one provider) and the chosen tab's sections. `tab` null opens on the
 * current model's provider; a search with nothing in the tab moves to the first tab that has a match.
 */
export function modelList(
  models: { id: string; name: string }[],
  current: string | null,
  query: string,
  tab: string | null,
): { tab: string | null; tabs: string; list: string } {
  const q = query.trim().toLowerCase()
  const all = models.map(modelInfo)
  const list = all.filter((m) => q === '' || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
  const providers = Object.keys(MODEL_PROVIDERS).filter((p) => all.some((m) => m.provider === p))
  const count = (p: string | null) => list.filter((m) => m.provider === p).length
  let open =
    tab !== null && providers.includes(tab)
      ? tab
      : (all.find((m) => m.id === current)?.provider ?? providers[0] ?? null)
  if (q !== '' && count(open) === 0) open = providers.find((p) => count(p) > 0) ?? open
  const tabs =
    providers.length < 2
      ? ''
      : providers
          .map(
            (p) =>
              `<button type="button" role="tab" class="mtab${p === open ? ' on' : ''}" aria-selected="${p === open}" data-model-tab="${p}">${MODEL_PROVIDERS[p]}<span class="n">${count(p)}</span></button>`,
          )
          .join('')
  const sections = modelSections(list.filter((m) => m.provider === open))
  const row = (m: ModelInfo) =>
    `<button type="button" class="opt${m.id === current ? ' on' : ''}" data-model-pick="${esc(m.id)}"><span>${esc(m.name)}</span><span class="id">${esc(m.id)}</span>${m.id === current ? `<span class="tick">${ICONS.tick}</span>` : ''}</button>`
  return {
    tab: open,
    tabs,
    list:
      sections.length === 0
        ? '<div class="none">Nenhum modelo com esse nome.</div>'
        : sections.map(([title, items]) => `<div class="msect">${title}</div>${items.map(row).join('')}`).join(''),
  }
}

/**
 * "Fila · N": the instructions waiting for the agent to be free, and when `open` its popover with X / Juntar on each
 * (cx-env `queueControls`: Juntar only when the one above waits too) and "Enviar tudo agora" unless all are commands.
 */
export function queueChip(s: SessionDetailJson, open: boolean): string {
  const held = s.instructions.filter((i) => i.delivered_at === null)
  if (held.length === 0) return ''
  const controls = (id: string) => {
    const index = s.instructions.findIndex((x) => x.id === id)
    const above = index > 0 ? s.instructions[index - 1] : undefined
    const merge =
      above?.delivered_at === null
        ? `<button type="button" class="qmerge" data-queue-merge="${esc(id)}" title="Juntar com a mensagem de cima: as duas vão como um pedido só">${ICONS.merge}<span>Juntar</span></button>`
        : ''
    return `<span class="qtools">${merge}<button type="button" class="qx" data-queue-cancel="${esc(id)}" title="Cancelar envio" aria-label="Cancelar envio">${ICONS.close}</button></span>`
  }
  const item = (i: (typeof held)[number], n: number) =>
    `<div class="qitem" data-key="q-${esc(i.id)}"><span class="qnum">${n + 1}</span><div class="qmain">
        ${i.body.trim() ? `<div class="qtext">${md(i.body)}</div>` : ''}
        ${/* cx-env's attachment thumbnails: DevRounds keeps attachments in the text (attachmentLine) */ ''}
        <div class="qmeta">${since(i.created_at)}</div></div>${controls(i.id)}</div>`
  const sendAll = held.some((i) => !i.body.trim().startsWith('/'))
    ? `<button type="button" class="btn sm cta qsendall" data-queue-send-all="${esc(s.id)}" title="Junta tudo num pedido só e entrega já: com o terminal ocupado, ele lê na próxima etapa do trabalho">${ICONS.send}<span>Enviar tudo agora</span></button>`
    : ''
  const pop = open
    ? `<div class="qpop" role="dialog" aria-label="Mensagens na fila"><div class="qpop-head"><span class="qpop-ico">${ICONS.queue}</span><div><b>Fila de mensagens</b><span>Vão uma por vez, quando o terminal ficar livre</span></div>${sendAll}</div><div class="qlist scroll">${held.map(item).join('')}</div></div>`
    : ''
  return `<span class="qwrap"><button type="button" class="qchip${open ? ' on' : ''}" data-queue-open="${esc(s.id)}" aria-expanded="${open}" title="Mensagens aguardando o terminal">${ICONS.queue}<span>Fila · ${held.length}</span></button>${pop}</span>`
}

/** "ctx N% US$ X": how full the context window is and what the session spent. */
export function contextMini(s: SessionDetailJson): string {
  const p = s.context?.percent ?? null
  if (p === null && s.costUsd === null) return ''
  const tip = [
    s.context ? `janela de ${tokens(s.context.window)} tokens` : null,
    p !== null && s.context ? `${pct(p)} usado (${tokens(s.context.tokens)})` : null,
    s.costUsd !== null ? `custo ${money(s.costUsd)} (subagentes incluídos)` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return `<span class="ctxmini" title="${esc(tip)}">${p !== null ? `<span class="ctxring">${ring(p, p >= 85 ? 'hot' : p >= 65 ? 'warm' : '')}</span><span><span class="pfx">ctx </span>${pct(p)}</span>` : ''}${s.costUsd !== null ? `<span class="mono">${moneyShort(s.costUsd)}</span>` : ''}</span>`
}

export { plural }
