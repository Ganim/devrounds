import { SLACK_EMOJI } from './slack-emoji.ts'

// cx-env V2's Slack text (page-v2.html @7d69dd2 `slackText`, `slkEmojiHtml`): the plain text the service gives, escaped
// first, then links made clickable, mentions as chips, task keys as buttons and Slack's light mrkdwn drawn (*bold*,
// _italic_, ~strike~, `code`). The output is markup for ui/v2/html.tsx: every piece of the text is escaped here.

export const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  )

/** A shortcode as unicode, or the `:name:` text; skin tones fall back to the base emoji. */
export function emojiText(name: string): string {
  const base = String(name).replace(/::skin-tone-\d$/, '')
  return SLACK_EMOJI[base] ?? `:${base}:`
}

/** Upper-case words that look like a task key but never are one (`UTF-8`, `ISO-8601`…). */
const NOT_TAGS = new Set([
  'UTF',
  'ISO',
  'RFC',
  'SHA',
  'COVID',
  'CVE',
  'MP',
  'HTTP',
  'TLS',
  'SSL',
  'IPV',
  'GPT',
  'ES',
  'EN',
  'PT',
  'BR',
])

const LINK = /\b(?:https?:\/\/|(?:[a-z0-9-]+\.)+(?:com|io|dev|app|net|org|co|br|tech|ai)\/)[^\s<>"']*[^\s<>"'.,;:!?)]/gi

export function slackText(text: string, mentions: { name: string; me: boolean }[] = []): string {
  const held: string[] = []
  const hold = (html: string) => {
    held.push(html)
    return `E000${held.length - 1}E000`
  }
  // Links out first (into placeholders), so the mrkdwn pass never touches an underscore or a star inside a URL.
  let html = esc(text).replace(LINK, (u) => {
    const href = /^https?:\/\//i.test(u) ? u : `https://${u}`
    return hold(`<a href="${href}" target="_blank" rel="noreferrer">${u}</a>`)
  })
  // Longest names first: "@Ana Paula" must win over "@Ana".
  for (const m of [...mentions].sort((a, b) => b.name.length - a.name.length)) {
    html = html
      .split(`@${esc(m.name)}`)
      .join(
        hold(
          `<span class="slk-at${m.me ? ' me' : ''}" title="${m.me ? 'Mencionou você' : esc(m.name)}">@${esc(m.name)}</span>`,
        ),
      )
  }
  html = html.replace(/@(here|channel|everyone)\b/g, (all) => hold(`<span class="slk-at all">${all}</span>`))
  html = html.replace(/\b([A-Z]{2,12})-(\d{1,6})\b/g, (all, team: string) =>
    NOT_TAGS.has(team)
      ? all
      : hold(
          `<button type="button" class="slk-tag" data-slk-issue="${all}" title="Abrir ${all} do Linear">${all}</button>`,
        ),
  )
  html = html
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,;:!?)])/g, '$1<b>$2</b>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,;:!?)])/g, '$1<i>$2</i>')
    .replace(/(^|[\s(])~([^~\n]+)~(?=$|[\s.,;:!?)])/g, '$1<s>$2</s>')
    .replace(/:([a-z0-9_+'-]{1,60}(?:::skin-tone-\d)?):/g, (all, name: string) => {
      const base = name.replace(/::skin-tone-\d$/, '')
      return SLACK_EMOJI[base] ?? all
    })
  return html.replace(/E000(\d+)E000/g, (_, i: string) => held[Number(i)])
}

/** cx-env's `initials` (the dock's): the first letters of the first two words. */
export const initials = (name: string) =>
  String(name ?? '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('') || '?'

/** "joão" finds "Joao": lowercase without accents. */
export const fold = (s: string) =>
  String(s)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase()

export const clock = (at: number) => new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

/** cx-env `slackWhen`: the clock today, else the day and month before it. */
export function slackWhen(at: number): string {
  const d = new Date(at)
  const today = d.toDateString() === new Date().toDateString()
  return `${today ? '' : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })} `}${clock(at)}`
}
