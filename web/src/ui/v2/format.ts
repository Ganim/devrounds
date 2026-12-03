// cx-env V2's number and time words (page-v2.html @7d69dd2 `pct`, `money`, `dur`, `ago`, `plural`), so a card's footer
// reads "ctx 13% · US$ 1,47" and "há 4 min" exactly as on the panel.

export const pct = (p: number | null | undefined) =>
  p === null || p === undefined ? '–' : `${p.toFixed(p < 10 ? 1 : 0).replace('.', ',')}%`

export const money = (v: number | null | undefined) =>
  v === null || v === undefined ? '–' : `US$ ${v.toFixed(2).replace('.', ',')}`

export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.round(s / 60)} min`
  if (s < 86400) return `${(s / 3600).toFixed(1).replace('.', ',')} h`
  return `${Math.round(s / 86400)} d`
}

/** Time since `at` (ms since the epoch, or an ISO string), as `dur` words. */
export const ago = (at: number | string, now = Date.now()) => dur(now - (typeof at === 'string' ? Date.parse(at) : at))

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

/** The last segment of a path (`C:\work\api` -> `api`), cx-env `baseName`. */
export const baseName = (path: string | null | undefined) =>
  String(path ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? ''
