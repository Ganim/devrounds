import type { DrawerViewport, ElementRow, NetRow, StreamMode } from '../../../data/contract.ts'

// The browser drawer's choices and words, from cx-env 44fc265 page-v2.html (B_MODES, B_VIEWPORTS, B_LIMITS, B_KEYS and
// the DevTools rows): kept apart from the dialog so the copy and the rules read in one place.

/** Stream quality menu (gear): the mode is the person's call, the hub adapts inside it. Remembered per device. */
export const B_MODES: [StreamMode, string, string][] = [
  ['auto', 'Automático', 'Ajusta qualidade e fps à sua conexão'],
  ['fluid', 'Fluido (30 fps)', 'Prioriza a fluidez; perde nitidez se precisar'],
  ['quality', 'Qualidade', 'Imagem mais nítida, 30 fps'],
  ['max', 'Máxima qualidade', 'Nítido sempre, 30 fps; usa mais dados'],
  ['economy', 'Economia', 'Menos dados: imagem menor, 15 fps'],
]

export type ViewPreset = {
  id: string
  name: string
  hint: string
  w?: number
  h?: number
  dpr?: number
  mobile?: boolean
  ua?: 'iphone' | 'android'
}

/**
 * Window presets (the resolution button). `auto` is the drawer's own size at the screen's ratio (1x-2x); the others
 * are fixed windows the hub resizes its browser to, letterboxed when they do not fit. Pointers map through the
 * frame's own size, so a click lands right at any size.
 */
export const B_VIEWPORTS: ViewPreset[] = [
  { id: 'auto', name: 'Automático', hint: 'Ajusta ao tamanho do drawer' },
  { id: 'd1920', name: 'Desktop 1920×1080', w: 1920, h: 1080, hint: 'Usa mais dados; em 4G o fps cai' },
  { id: 'd1440', name: 'Desktop 1440×900', w: 1440, h: 900, hint: 'Usa mais dados que o automático' },
  { id: 'l1366', name: 'Laptop 1366×768', w: 1366, h: 768, hint: '' },
  { id: 't820', name: 'Tablet 820×1180 (retrato)', w: 820, h: 1180, dpr: 2, mobile: true, hint: 'Recarrega a página' },
  {
    id: 't1180',
    name: 'Tablet 1180×820 (paisagem)',
    w: 1180,
    h: 820,
    dpr: 2,
    mobile: true,
    hint: 'Recarrega a página',
  },
  {
    id: 'ip390',
    name: 'iPhone 390×844',
    w: 390,
    h: 844,
    dpr: 3,
    mobile: true,
    ua: 'iphone',
    hint: 'Celular, 3x; recarrega a página',
  },
  {
    id: 'an412',
    name: 'Android 412×915',
    w: 412,
    h: 915,
    dpr: 2.75,
    mobile: true,
    ua: 'android',
    hint: 'Celular, 2,75x; recarrega a página',
  },
  { id: 'custom', name: 'Personalizado…', hint: 'Largura 320–3840, altura 240–2160' },
]
export const B_LIMITS = { minW: 320, maxW: 3840, minH: 240, maxH: 2160 }

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

export function clampSize(w: number, h: number): ViewPreset {
  const width = clamp(w, B_LIMITS.minW, B_LIMITS.maxW)
  const height = clamp(h, B_LIMITS.minH, B_LIMITS.maxH)
  return { id: 'custom', name: `Personalizado ${width}×${height}`, w: width, h: height, hint: '' }
}

/** The saved choice: `auto`, a preset id, or `custom:<w>x<h>`. */
export function parseView(saved: string | null): ViewPreset {
  const custom = /^custom:(\d{3,4})x(\d{3,4})$/.exec(saved || '')
  if (custom) return clampSize(Number(custom[1]), Number(custom[2]))
  return B_VIEWPORTS.find((p) => p.id === saved && p.id !== 'custom') ?? B_VIEWPORTS[0]
}

export const viewKey = (view: ViewPreset) => (view.id === 'custom' ? `custom:${view.w}x${view.h}` : view.id)

/**
 * The remote window the drawer asks for: in `auto`, exactly its own view in CSS px at the screen's ratio (1x-2x; 1x in
 * economy), so every picture pixel lands on one screen pixel; a preset asks for its own size. The control plane takes
 * 240-3840 a side.
 */
export function viewportRequest(
  view: ViewPreset,
  mode: StreamMode,
  box: { width: number; height: number },
  devicePixelRatio: number,
): DrawerViewport {
  const screen = Math.min(devicePixelRatio || 1, mode === 'economy' ? 1 : 2)
  if (view.id === 'auto' || view.w === undefined || view.h === undefined) {
    return {
      width: clamp(Math.round(box.width), 240, 3840),
      height: clamp(Math.round(box.height), 240, 3840),
      dpr: screen,
      mobile: false,
      userAgent: null,
    }
  }
  return {
    width: view.w,
    height: view.h,
    dpr: view.dpr ?? screen,
    mobile: view.mobile === true,
    userAgent: view.ua ?? null,
  }
}

/** Keys that are not text: sent as keys, the rest arrives as typed text. */
export const B_KEYS = new Set([
  'Backspace',
  'Tab',
  'Enter',
  'Escape',
  'ArrowLeft',
  'ArrowUp',
  'ArrowRight',
  'ArrowDown',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

export const isWeb = (u: string | null | undefined) => /^https?:\/\//i.test(u || '')
/** Same duplicate rule as cx-env's bookmarks: origin + path, no query, no fragment, no trailing slash. */
export const bookmarkKey = (u: string) => {
  try {
    const x = new URL(u)
    return x.origin + x.pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}
export const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '')
  } catch {
    return u
  }
}

/** The favicon a bookmark shows: the site's own over https (not localhost), its initial otherwise. */
export function faviconOf(url: string): { letter: string; src: string } {
  const letter = (hostOf(url)[0] || '?').toUpperCase()
  try {
    const u = new URL(url)
    if (u.protocol === 'https:' && !/(^|\.)localhost$/.test(u.hostname))
      return { letter, src: `${u.origin}/favicon.ico` }
  } catch {
    // Initial only.
  }
  return { letter, src: '' }
}

// Why a drawer socket closed, in the panel's words (api/browser-routes.ts codes; docs/errors.md has them all).
const CLOSED: Record<string, string> = {
  DR201: 'Essa máquina não existe neste espaço.',
  DR358: 'O hub que servia este navegador parou.',
  DR359: 'A máquina já roda tantos navegadores quanto permite.',
  DR402: 'Recusado: esta página não está no endereço do próprio painel.',
  DR453: 'Só uma pessoa abre o navegador do painel.',
  DR506: 'O navegador parou.',
  disconnected: 'A conexão com o painel caiu.',
}
export const closedText = (reason: string | null) =>
  reason === null ? 'Este navegador foi aberto em outra aba.' : (CLOSED[reason] ?? 'A transmissão foi encerrada.')

export const B_DEV_MAX_ROWS = 500

/** One console line as cx-env draws it: its class and its text. */
export function consoleLine(m: { k: 'console' | 'error' | 'eval'; level?: string; ok?: boolean; text: string }): {
  cls: string
  text: string
} {
  const cls =
    m.k === 'error'
      ? 'error'
      : m.k === 'eval'
        ? m.ok
          ? 'out'
          : 'error'
        : m.level === 'error'
          ? 'error'
          : m.level === 'warning'
            ? 'warn'
            : ''
  return { cls, text: (m.k === 'eval' ? '← ' : '') + m.text }
}

/** A network row's four cells: method, address, status, time and size. */
export function netCells(n: NetRow): string[] {
  const size = n.bytes === null ? '?' : n.bytes < 1024 ? `${n.bytes} B` : `${Math.round(n.bytes / 1024)} KB`
  return [
    n.method,
    n.url,
    n.failed ? 'falhou' : n.status === null ? '…' : String(n.status),
    n.ms === null ? '' : `${n.ms} ms · ${size}`,
  ]
}

export function netDetail(n: NetRow): string {
  const head = (hs: { name: string; value: string }[]) => hs.map((h) => `${h.name}: ${h.value}`).join('\n')
  return [
    n.type + (n.mime ? ` · ${n.mime}` : '') + (n.failed ? ` · ${n.failed}` : ''),
    '',
    'Requisição',
    head(n.requestHeaders),
    '',
    'Resposta',
    head(n.responseHeaders),
    '',
    '(valores sensíveis e corpos não são mostrados)',
  ].join('\n')
}

/** An element row as the markup it stands for (DevRounds' Elementos tab; cx-env has no counterpart). */
export function elementText(node: ElementRow): string {
  if (node.kind === 'text') return `"${node.text ?? ''}"`
  if (node.kind === 'comment') return `<!-- ${node.text ?? ''} -->`
  if (node.kind === 'doctype') return `<!DOCTYPE ${node.name}>`
  const attrs = node.attrs.map((a) => (a.value === '' ? ` ${a.name}` : ` ${a.name}="${a.value}"`)).join('')
  return `<${node.name}${attrs}>`
}
