// Pure helpers of the Messages screen (P5-T05): how a message's text, reactions and groups are drawn. No React here,
// so messaging.test.ts runs them as is.

/** The shortcodes the screen draws as emoji; any other reaction shows as `:name:`, as the service names it. */
const EMOJI: Record<string, string> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  eyes: '👀',
  heart: '❤️',
  joy: '😂',
  smile: '😄',
  slightly_smiling_face: '🙂',
  pray: '🙏',
  raised_hands: '🙌',
  clap: '👏',
  tada: '🎉',
  fire: '🔥',
  rocket: '🚀',
  thinking_face: '🤔',
  ok_hand: '👌',
  100: '💯',
  x: '❌',
  warning: '⚠️',
  bug: '🐛',
  memo: '📝',
  sob: '😭',
  sweat_smile: '😅',
}

/** The reactions offered by the picker, in this order. */
export const QUICK_REACTIONS = ['+1', 'white_check_mark', 'eyes', 'heart', 'joy', 'pray', 'tada', 'rocket']

/** A reaction's glyph, without the skin tone the service may append (`+1::skin-tone-3`). */
export function emojiOf(name: string): string | null {
  return EMOJI[name.replace(/::skin-tone-\d$/, '')] ?? null
}

// `at`: where the part starts in the text, which is also its React key.
export type TextPart =
  | { kind: 'text'; at: number; text: string }
  | { kind: 'link'; at: number; text: string; href: string }
  | { kind: 'mention'; at: number; text: string; me: boolean }

/** Items with a stable key each: a file list may repeat a title. */
export const keyed = (items: string[]): { key: string; value: string }[] =>
  items.map((value, i) => ({ key: `${i}:${value}`, value }))

const LINK = /https:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g

/**
 * A message's text as parts: https links become links (never another scheme), and `@Name` of a mentioned person a
 * mention chip, the user's own highlighted. Mentions match the longest name first, so "@Ana Souza" wins over "@Ana".
 */
export function textParts(text: string, mentions: { name: string; me: boolean }[]): TextPart[] {
  const names = mentions.filter((m) => m.name !== '').sort((a, b) => b.name.length - a.name.length)
  const parts: TextPart[] = []
  const pushText = (start: number, end: number) => {
    let from = start
    while (from < end) {
      const rest = text.slice(from, end)
      let found: { at: number; name: string; me: boolean } | null = null
      for (const m of names) {
        const at = rest.indexOf(`@${m.name}`)
        if (at !== -1 && (found === null || at < found.at)) found = { at, name: m.name, me: m.me }
      }
      if (found === null) {
        parts.push({ kind: 'text', at: from, text: rest })
        return
      }
      if (found.at > 0) parts.push({ kind: 'text', at: from, text: rest.slice(0, found.at) })
      parts.push({ kind: 'mention', at: from + found.at, text: `@${found.name}`, me: found.me })
      from += found.at + found.name.length + 1
    }
  }
  let last = 0
  for (const match of text.matchAll(LINK)) {
    pushText(last, match.index)
    parts.push({ kind: 'link', at: match.index, text: match[0], href: match[0] })
    last = match.index + match[0].length
  }
  pushText(last, text.length)
  return parts
}

// Messages of one author closer than this are drawn as one group: one name and picture, then the texts (cx-env).
const GROUP_MS = 5 * 60_000

/** Whether `message` starts a new group after `previous` (another author, another day, or a pause). */
export function startsGroup(
  previous: { author: string; at: number } | undefined,
  message: { author: string; at: number },
): boolean {
  if (!previous || previous.author !== message.author) return true
  if (new Date(previous.at).toDateString() !== new Date(message.at).toDateString()) return true
  return message.at - previous.at > GROUP_MS
}

/** The day divider's label: Today, Yesterday, or the date. */
export function dayLabel(at: number, now = Date.now()): string {
  const day = new Date(at).toDateString()
  if (day === new Date(now).toDateString()) return 'Today'
  if (day === new Date(now - 86_400_000).toDateString()) return 'Yesterday'
  return new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
}

export const clockOf = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

/** Up to two initials for a person without a picture. */
export function initialsOf(name: string): string {
  // Letters and digits only: "Ana (you)" is AY, not A(.
  const words = name
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
  return (words.length > 1 ? `${words[0][0]}${words[1][0]}` : (words[0] ?? '?').slice(0, 2)).toUpperCase()
}
