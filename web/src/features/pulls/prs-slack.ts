import { V1_ICONS } from '../../ui/v1/icons.ts'
import { dkEsc, TRACE_SVG } from '../../ui/v2/detail-kit.ts'
import { type MentionRef, type PrRow, type PrSettings, prAgo, prPostWhere, prTitleWithoutTag } from './prs-html.ts'

// "Publicar no Slack" (P5-T112): cx-env page.html @7d69dd2 `prsSlackOpen` / `prsSlackRender` and the rules of
// src/ui/pr-format.ts (prRfrText, prComposeText), as the same HTML strings. Edit only against cx-env. The state is
// plain data the dialog (PrsSlackDialog.tsx) mutates and re-renders; the server composes and checks the text again
// (control-plane notifications/review-request.ts composeText, which this mirrors).

const esc = dkEsc
const ICONS = V1_ICONS
const safeUrl = (u: string | null | undefined) => (/^https?:\/\//i.test(String(u ?? '')) ? esc(u) : '#')

export type SlackPerson = { id: string; name: string; realName: string | null; handle: string }
export type SlackChannel = { id: string; name: string; private: boolean }

/* ---------- pr-format.ts ---------- */

const prSlackEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const prsUnescape = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** The review request as it is posted by hand: `RFR - <url>`, the title without the TAG, the mention line if any. */
export function prRfrText(x: PrRow, mentions: MentionRef[], mention: (m: MentionRef) => string): string {
  const lines = [`RFR - ${x.url ?? ''}`, prSlackEscape(prTitleWithoutTag(x.title, x.tag))]
  if (mentions.length > 0) lines.push(mentions.map(mention).join(' '))
  return lines.join('\n')
}

/** Lowercase without accents or spaces at the ends: "João Cabral" matches "joao cabral". */
export const prFold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase()

/** Slack's own cap on a message's text; the server refuses longer (REVIEW_TEXT_MAX). */
export const PR_TEXT_MAX = 40_000
/** A broadcast ping, raw (`<!here>`) or typed (`@here`): never sent (it would ping a whole channel). */
const PR_BROADCAST = /<!(channel|here|everyone)\b[^>]*>|(^|[^\p{L}\p{N}_.])@(channel|here|everyone)(?![\p{L}\p{N}_])/iu

export type PrTextPart = { kind: 'text' | 'mention' | 'unmatched' | 'unknown'; text: string; id?: string }

/**
 * The editor's text (`@Nome`, no Slack escaping) read as the server reads it. An `@` starts a mention only at a word
 * start; there, in order: a token the editor inserted (longest name first; its id must be one of `people`, else
 * `unknown`), a typed name that matches exactly one person (accents ignored), else the word stays text (`unmatched`).
 */
export function prComposeText(
  visible: string,
  tokens: { name: string; id: string }[],
  people: SlackPerson[],
): { unmatched: string[]; unknown: string[]; broadcast: boolean; parts: PrTextPart[] } {
  const known = new Set(people.map((p) => p.id))
  const byLength = [...tokens].filter((t) => t.name.trim() !== '').sort((a, b) => b.name.length - a.name.length)
  const candidates: { fold: string; length: number; id: string }[] = []
  for (const p of people) {
    for (const n of new Set([p.name, p.realName ?? '', p.handle]))
      if (n.trim() !== '') candidates.push({ fold: prFold(n), length: n.trim().length, id: p.id })
  }
  candidates.sort((a, b) => b.length - a.length)
  const wordChar = /[\p{L}\p{N}_]/u
  const ends = (at: number) => at >= visible.length || !wordChar.test(visible[at] as string)
  const unmatched: string[] = []
  const unknown: string[] = []
  const parts: PrTextPart[] = []
  const push = (kind: PrTextPart['kind'], text: string, id?: string) => {
    const last = parts[parts.length - 1]
    if (kind === 'text' && last?.kind === 'text') last.text += text
    else parts.push(id === undefined ? { kind, text } : { kind, text, id })
  }
  let i = 0
  while (i < visible.length) {
    const prev = i === 0 ? '' : (visible[i - 1] as string)
    if (visible[i] !== '@' || (prev !== '' && (wordChar.test(prev) || prev === '.'))) {
      push('text', visible[i] as string)
      i += 1
      continue
    }
    const token = byLength.find((t) => visible.startsWith(t.name, i + 1) && ends(i + 1 + t.name.length))
    if (token !== undefined) {
      if (known.has(token.id)) push('mention', visible.slice(i, i + 1 + token.name.length), token.id)
      else {
        if (!unknown.includes(token.id)) unknown.push(token.id)
        push('unknown', `@${token.name}`)
      }
      i += 1 + token.name.length
      continue
    }
    let hit: { length: number; id: string } | null = null
    for (const c of candidates) {
      if (hit !== null && c.length < hit.length) break
      if (!ends(i + 1 + c.length) || prFold(visible.slice(i + 1, i + 1 + c.length)) !== c.fold) continue
      if (hit === null) hit = c
      else if (hit.id !== c.id) {
        hit = null
        break
      }
    }
    if (hit !== null) {
      push('mention', visible.slice(i, i + 1 + hit.length), hit.id)
      i += 1 + hit.length
      continue
    }
    const word = (/^@[^\s@]*/u.exec(visible.slice(i)) as RegExpExecArray)[0].replace(/[.,;:!?)\]}'"]+$/u, '')
    if (word.length > 1) {
      if (!unmatched.includes(word)) unmatched.push(word)
      push('unmatched', word)
      i += word.length
    } else {
      push('text', '@')
      i += 1
    }
  }
  return { unmatched, unknown, broadcast: PR_BROADCAST.test(visible), parts }
}

/* ---------- the modal's state ---------- */

export type PrsEdit = { text: string; tokens: { name: string; id: string }[] }
export type PrsSlackState = {
  prs: number[]
  // Per PR its destinations: a channel name, `@<person id>` for a DM, '' while none is picked.
  dests: Record<number, string[]>
  again: boolean
  busy: boolean
  // `<pr>|<ref>` → the posted message's link (null when the chat gave none).
  done: Record<string, string | null>
  errors: Record<string, string>
  // The open picker: PR `pr`'s destination `i` (i = length adds one); pr 0 = "Enviar todas também para…".
  pick: { pr: number; i: number } | null
  q: string
  edits: Record<string, PrsEdit>
}
/** What the modal reads besides its state: the people and channels of the chat (null while read) and the settings. */
export type PrsSlackData = {
  rows: Map<number, PrRow>
  people: SlackPerson[] | null
  peopleError: string | null
  channels: SlackChannel[] | null
  channelsError: string | null
  settings: PrSettings | null
}

export const PRS_MAX_DESTS = 3
const PRS_PICK_MAX = 50

export function prsSlackState(rows: PrRow[], suggested: (x: PrRow) => string | null): PrsSlackState {
  return {
    prs: rows.map((x) => x.pr),
    dests: Object.fromEntries(rows.map((x) => [x.pr, [suggested(x) ?? '']])),
    again: false,
    busy: false,
    done: {},
    errors: {},
    pick: null,
    q: '',
    edits: {},
  }
}

export const prsIsDm = (ref: string) => ref.startsWith('@')
const prsPerson = (d: PrsSlackData, ref: string) => (d.people ?? []).find((p) => p.id === ref.slice(1)) ?? null
export const prsDestText = (d: PrsSlackData, ref: string) =>
  ref === '' ? '' : prsIsDm(ref) ? `@${prsPerson(d, ref)?.name ?? ref.slice(1)}` : `#${ref}`
/** Who an RFR to `channel` mentions: the channel's override, else the default list (server mentionsFor). */
const prsMentions = (settings: PrSettings | null, channel: string) =>
  settings?.channelMentions[channel] ?? settings?.mentions ?? []
/** The one person whose display name, real name or handle is `name` (accents and case ignored), else null. */
function prsPersonNamed(d: PrsSlackData, name: string) {
  const want = prFold(name)
  const hits = (d.people ?? []).filter((p) => [p.name, p.realName, p.handle].some((n) => n && prFold(n) === want))
  return hits.length === 1 ? hits[0] : null
}
/**
 * The generated message for `ref` as the editor starts it: a channel post with its default mentions as `@Nome` tokens,
 * a DM with no mention line (pinging people inside someone else's DM is noise). The server generates the same text
 * when the editor is left untouched.
 */
function prsDefaultEdit(d: PrsSlackData, x: PrRow, ref: string): PrsEdit {
  const mentions = prsIsDm(ref) ? [] : prsMentions(d.settings, ref)
  const tokens = mentions
    .map((m) => ({ name: m.name, id: m.id ?? prsPersonNamed(d, m.name)?.id ?? null }))
    .filter((t): t is { name: string; id: string } => t.id !== null)
  return { text: ref === '' ? '' : prsUnescape(prRfrText(x, mentions, (m) => `@${m.name}`)), tokens }
}
/** The editor's text and tokens for one destination: the edit (kept while the modal is open), else the generated one. */
export const prsEditFor = (s: PrsSlackState, d: PrsSlackData, x: PrRow, ref: string) =>
  s.edits[`${x.pr}|${ref}`] ?? prsDefaultEdit(d, x, ref)

/** The editor read as the server will read it: highlight parts, warnings and whether it can go. */
export function prsEditCheck(d: PrsSlackData, edit: PrsEdit, pending: string | null = null) {
  const c = prComposeText(edit.text, edit.tokens, d.people ?? [])
  const bad: string[] = []
  const warn: string[] = []
  if (edit.text.trim() === '') bad.push('A mensagem está vazia.')
  if (edit.text.length > PR_TEXT_MAX)
    bad.push(`A mensagem passa de 40 mil caracteres (${edit.text.length.toLocaleString('pt-BR')}), o limite do Slack.`)
  if (c.broadcast) bad.push('@here, @channel e @everyone não vão: o painel não avisa um canal inteiro.')
  if (c.unknown.length > 0) bad.push('Uma pessoa mencionada não está mais na lista do Slack: escolha de novo.')
  const broadcastWord = /^@(channel|here|everyone)$/i
  // Without the people list nothing can be checked yet: the server still converts an exact name.
  if (d.people !== null)
    for (const w of c.unmatched)
      if (!broadcastWord.test(w) && w !== pending) warn.push(`${w} não é uma pessoa do Slack, vai como texto`)
  // The word the open "@" list is completing is not a miss yet.
  return {
    parts: c.parts.map((p) =>
      p.kind === 'unmatched' && p.text === pending ? { kind: 'text' as const, text: p.text } : p,
    ),
    bad,
    warn,
  }
}
const prsHlHtml = (parts: PrTextPart[]) =>
  `${parts.map((p) => (p.kind === 'mention' ? `<span class="m">${esc(p.text)}</span>` : p.kind === 'text' ? esc(p.text) : `<span class="u">${esc(p.text)}</span>`)).join('')}\n`
const prsWarnHtml = (check: { bad: string[]; warn: string[] }) => [...check.bad, ...check.warn].map(esc).join('<br>')

/** The latest post of this PR to `ref`: a person by id, a channel by name. */
export const prsPostedTo = (x: PrRow, ref: string) =>
  x.posts.find((p) => (prsIsDm(ref) ? p.channelId === ref : p.kind !== 'user' && p.channelName === ref))

/** Whether a destination still to publish cannot go (none picked, already posted without "de novo", a text refused). */
export function prsBlocked(s: PrsSlackState, d: PrsSlackData): boolean {
  return s.prs.some((pr) => {
    const x = d.rows.get(pr)
    return (
      x !== undefined &&
      (s.dests[pr] ?? []).some(
        (ref) =>
          s.done[`${pr}|${ref}`] === undefined &&
          (ref === '' || (prsPostedTo(x, ref) && !s.again) || prsEditCheck(d, prsEditFor(s, d, x, ref)).bad.length > 0),
      )
    )
  })
}

/* ---------- the destination picker ---------- */

/** The refs already taken where the picker is open (its own PR's destinations; none for "todas"). */
export const prsPickTaken = (s: PrsSlackState) => (s.pick && s.pick.pr !== 0 ? (s.dests[s.pick.pr] ?? []) : [])

/**
 * The picker's two groups filtered by the search term (accents and case ignored; a leading # or @ is dropped). The
 * chat lists only the channels the person is in, so cx-env's "você não está nele" never shows here.
 */
function prsPickOptions(d: PrsSlackData, q: string, taken: string[]): string {
  const term = prFold(q.replace(/^[#@]/, ''))
  const hit = (...names: (string | null)[]) => term === '' || names.some((n) => n && prFold(n).includes(term))
  const known = [...new Set(Object.values(d.settings?.channels ?? {}))].sort()
  const byName = new Map((d.channels ?? []).map((c) => [c.name, c]))
  const channels = (d.channels?.map((c) => c.name) ?? known).filter((n) => hit(n))
  const people = (d.people ?? []).filter((p) => hit(p.name, p.realName, p.handle))
  const opt = (ref: string, main: string, sub: string) =>
    `<button type="button" class="opt${taken.includes(ref) ? ' on' : ''}" role="option" aria-selected="${taken.includes(ref)}" data-prs-pick-opt="${esc(ref)}"><span>${esc(main)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</button>`
  const more = (list: unknown[]) =>
    list.length > PRS_PICK_MAX ? `<div class="emp">+${list.length - PRS_PICK_MAX}: refine a busca</div>` : ''
  const chEmpty = term === '' ? 'nenhum canal' : 'nenhum canal com esse nome'
  const pEmpty =
    d.people === null
      ? d.peopleError
        ? `sem a lista de pessoas: ${d.peopleError}`
        : 'lendo as pessoas do Slack…'
      : term === ''
        ? 'ninguém'
        : 'ninguém com esse nome'
  const chHtml = channels
    .slice(0, PRS_PICK_MAX)
    .map((n) => opt(n, `#${n}`, byName.get(n)?.private ? 'privado' : ''))
    .join('')
  const pHtml = people
    .slice(0, PRS_PICK_MAX)
    .map((p) => opt(`@${p.id}`, p.name, `@${p.handle}`))
    .join('')
  return `<div class="grp">Canais</div>${chHtml || `<div class="emp">${esc(chEmpty)}</div>`}${more(channels)}<div class="grp">Pessoas</div>${pHtml || `<div class="emp${d.peopleError && d.people === null ? ' bad' : ''}">${esc(pEmpty)}</div>`}${more(people)}`
}
const prsPickHtml = (s: PrsSlackState, d: PrsSlackData) =>
  `<div class="prs-pick" data-key="ps-pick"><div class="q">${TRACE_SVG.search}<input type="search" data-prs-pick-q value="${esc(s.q)}" placeholder="Buscar canal ou pessoa" aria-label="Buscar canal ou pessoa" autocomplete="off" spellcheck="false"></div><div class="prs-pick-list scroll" role="listbox" aria-label="Canais e pessoas">${prsPickOptions(d, s.q, prsPickTaken(s))}</div></div>`

/** The picked ref into the open picker's slot: replace destination i, add one (i = length), or add to every PR. */
export function prsPickApply(s: PrsSlackState, ref: string): void {
  if (s.pick === null) return
  const { pr, i } = s.pick
  for (const n of pr === 0 ? s.prs : [pr]) {
    const list = s.dests[n] as string[]
    if (pr === 0) {
      if (list.every((r) => r !== '' && s.done[`${n}|${r}`] !== undefined) || list.includes(ref)) continue
      if (list[0] === '') list[0] = ref
      else if (list.length < PRS_MAX_DESTS) list.push(ref)
      continue
    }
    const at = list.indexOf(ref)
    if (at !== -1 && at !== i) continue
    if (i < list.length) {
      delete s.errors[`${n}|${list[i]}`]
      list[i] = ref
    } else if (list.length < PRS_MAX_DESTS) list.push(ref)
  }
  s.pick = null
  s.q = ''
}

/* ---------- the modal ---------- */

/**
 * The modal's markup (cx-env `prsSlackRender`): per PR its destinations, each with its message editor. `ac` is the
 * open "@" list: the editor it serves, the "@word" it is completing (no warning for it while picking) and its options.
 */
export function prsSlackHtml(
  s: PrsSlackState,
  d: PrsSlackData,
  now: number,
  ac: { key: string; word: string; html: string } | null,
): string {
  const rows = s.prs.map((n) => d.rows.get(n)).filter((x): x is PrRow => x !== undefined)
  let pending = 0
  let blocked = 0
  let anyPosted = false
  const items = rows
    .map((x) => {
      const dests = s.dests[x.pr] ?? ['']
      const open = (i: number) => s.pick !== null && s.pick.pr === x.pr && s.pick.i === i
      const blocks = dests
        .map((ref, i) => {
          const key = `${x.pr}|${ref}`
          const done = s.done[key]
          const same = ref === '' ? undefined : prsPostedTo(x, ref)
          const dm = prsIsDm(ref)
          if (done === undefined) {
            pending++
            if (ref === '' || (same && !s.again)) blocked++
            if (same) anyPosted = true
          }
          const note =
            done !== undefined
              ? `<div class="note dim">publicado${done ? ` · <a href="${safeUrl(done)}" target="_blank" rel="noreferrer">abrir no Slack</a>` : ''}</div>`
              : s.errors[key]
                ? `<div class="note bad">${esc(s.errors[key])}</div>`
                : same
                  ? `<div class="note">já publicado ${same.kind === 'user' ? 'para' : 'em'} ${esc(prPostWhere(same))} ${esc(prAgo(same.postedAt, now))}${s.again ? ': vai de novo' : ': marque "publicar de novo" para repetir'}</div>`
                  : ref === ''
                    ? '<div class="note">sem canal para esse prefixo: escolha um canal ou uma pessoa</div>'
                    : dm
                      ? '<div class="note dim">mensagem direta: só essa pessoa vê, sem a linha de menções</div>'
                      : '<div class="note dim"></div>'
          const person = dm ? prsPerson(d, ref) : null
          const label =
            ref === ''
              ? '<span class="ph">escolha o canal ou a pessoa</span>'
              : `<span class="v">${esc(prsDestText(d, ref))}</span>`
          const del =
            i > 0 && done === undefined
              ? `<button type="button" class="iconbtn" data-prs-dest-del="${x.pr}" data-i="${i}" title="Tirar esse destino" aria-label="Tirar esse destino">${ICONS.close}</button>`
              : ''
          const sel = `<div class="dsel"><button type="button" class="prs-dest${open(i) ? ' on' : ''}" data-prs-pick="${x.pr}" data-i="${i}" aria-expanded="${open(i)}" aria-label="Destino ${i + 1} da PR #${x.pr}" ${done !== undefined ? 'disabled' : ''}>${label}${ICONS.chevron}</button>${del}</div>`
          // The @handle sits in the editor's header (the picker button only has room for the name).
          const head =
            ref === ''
              ? ''
              : `<span class="ch">${dm ? 'DM para ' : ''}${esc(prsDestText(d, ref))}${person ? ` · @${esc(person.handle)}` : ''}</span>`
          const edited = s.edits[key] !== undefined
          const edit = prsEditFor(s, d, x, ref)
          const check = prsEditCheck(d, edit, ac?.key === key ? ac.word : null)
          if (done === undefined && ref !== '' && check.bad.length > 0) blocked++
          const restore =
            edited && done === undefined
              ? `<button type="button" class="rst" data-prs-restore="${esc(key)}">Restaurar texto</button>`
              : ''
          // The text goes in `value` (html.tsx makes it the field's starting value); the dialog keeps it in sync.
          const editor =
            ref === ''
              ? ''
              : `<div class="prs-ed"><div class="eh">${head}${edited ? '<span class="ed">editado</span>' : ''}${restore}</div><div class="prs-box"><div class="prs-hl" aria-hidden="true">${prsHlHtml(check.parts)}</div><textarea class="prs-msg" data-prs-edit="${esc(key)}" data-pr="${x.pr}" data-ref="${esc(ref)}" spellcheck="false" autocomplete="off" aria-label="Mensagem para ${esc(prsDestText(d, ref))}" aria-autocomplete="list"${done !== undefined ? ' readonly' : ''} value="${esc(edit.text)}"></textarea></div><div class="prs-ew${check.bad.length > 0 ? ' bad' : ''}" data-prs-warn="${esc(key)}">${done === undefined ? prsWarnHtml(check) : ''}</div></div>`
          return `<div class="prs-dst" data-key="ps-${x.pr}-${i}">${sel}${open(i) ? prsPickHtml(s, d) : ''}${note}${editor}</div>`
        })
        .join('')
      const canAdd = dests.length < PRS_MAX_DESTS && dests[0] !== ''
      const add = canAdd
        ? `<div class="prs-add"><button type="button" class="btn sm add${open(dests.length) ? ' on' : ''}" data-prs-pick="${x.pr}" data-i="${dests.length}" aria-expanded="${open(dests.length)}">${ICONS.plus} Enviar também para…</button>${open(dests.length) ? prsPickHtml(s, d) : ''}</div>`
        : ''
      return `<div class="prs-sitem" data-key="ps-${x.pr}"><div class="hd">${x.tag ? `<b>${esc(x.tag)}</b>` : '<b class="none">sem TAG</b>'}<b>#${x.pr}</b><span>${esc(prTitleWithoutTag(x.title, x.tag))}</span></div>${blocks}${add}</div>`
    })
    .join('')
  const allOpen = s.pick !== null && s.pick.pr === 0
  const all =
    rows.length > 1 && pending > 0
      ? `<div class="prs-add prs-all" data-key="ps-all"><button type="button" class="btn sm add${allOpen ? ' on' : ''}" data-prs-pick="0" data-i="0" aria-expanded="${allOpen}">${ICONS.plus} Enviar todas também para…</button>${allOpen ? prsPickHtml(s, d) : ''}</div>`
      : ''
  const warns = [
    d.channelsError ? `${d.channelsError}${d.channels === null ? ' A lista mostra os canais conhecidos.' : ''}` : '',
    d.peopleError ? `Pessoas: ${d.peopleError}` : '',
  ].filter(Boolean)
  const warn = warns.length > 0 ? `<div class="prs-dwarn">${warns.map(esc).join('<br>')}</div>` : ''
  const again = anyPosted
    ? `<label class="dlg-check"><input type="checkbox" data-prs-again ${s.again ? 'checked' : ''}><span>Publicar de novo onde já foi publicado</span></label>`
    : ''
  const label =
    pending === 0 ? 'Fechar' : s.busy ? 'Publicando…' : pending === 1 ? 'Publicar' : `Publicar ${pending} mensagens`
  return `<form method="dialog" class="dlg-form" data-prs-slack-form>
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>Publicar no Slack</h3><div class="sub2">Uma mensagem por destino, publicada como você: um canal ou uma pessoa (DM). Confira o destino e o texto.</div></div><button class="iconbtn" value="cancel" formnovalidate title="Fechar">${ICONS.close}</button></div>
      ${warn}<div class="prs-slist scroll">${all}${items}</div>${again}<div class="prs-ac" popover="manual" role="listbox" aria-label="Pessoas do Slack" data-prs-ac>${ac?.html ?? ''}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-cancel>${pending === 0 ? 'Fechar' : 'Cancelar'}</button>${pending === 0 ? '' : `<button class="btn cta" value="go" ${s.busy || blocked > 0 ? 'disabled' : ''}>${esc(label)}</button>`}</div>
    </form>`
}

/* ---------- "@" autocomplete ---------- */

export const PRS_AC_MAX = 8
/** The "@query" the caret is in (an "@" at a word start, up to three words), or null. */
export function prsAcQuery(ta: HTMLTextAreaElement): { start: number; end: number; q: string } | null {
  if (ta.selectionStart !== ta.selectionEnd) return null
  const before = ta.value.slice(0, ta.selectionStart)
  const m = /(^|[^\p{L}\p{N}_.])@([\p{L}\p{N}_.'-]*(?: [\p{L}\p{N}_.'-]*){0,2})$/u.exec(before)
  return m ? { start: before.length - (m[2] as string).length - 1, end: ta.selectionStart, q: m[2] as string } : null
}
/** The autocomplete's options for `q` (name, real name, handle; accents ignored). */
export function prsAcList(people: SlackPerson[], q: string): SlackPerson[] {
  const term = prFold(q)
  return people.filter((p) => term === '' || [p.name, p.realName, p.handle].some((n) => n && prFold(n).includes(term)))
}
export const prsAcHtml = (shown: SlackPerson[], sel: number) =>
  shown.length === 0
    ? '<div class="emp">ninguém com esse nome no Slack</div>'
    : shown
        .map(
          (p, i) =>
            `<button type="button" class="opt${i === sel ? ' on' : ''}" role="option" id="prs-ac-${i}" aria-selected="${i === sel}" data-prs-ac-opt="${i}" tabindex="-1"><span>${esc(p.name)}</span><small>@${esc(p.handle)}</small></button>`,
        )
        .join('')
