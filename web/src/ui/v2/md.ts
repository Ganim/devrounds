import { V2_ICONS } from './icons.ts'

// cx-env V2's message markdown (page-v2.html @7d69dd2 `md`, `inline`, `copyBlock`), ported line for line so a
// conversation renders the same markup, and so the same pixels, as the panel. It returns an HTML string whose text is
// escaped first; ui/v2/html.tsx turns it into React elements. Only http(s) links are ever produced.

export const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  )

const CMD = /^\/[a-z][\w-]*(?:\s+-{1,2}[\w-]+)*$/
const TAG_BARE = /(^|[^\w/.#@&-])((?:[A-Z]-[A-Z][A-Z0-9]+|[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?)-\d{1,6})(?![\w-])/g
const TAG_CODE = /^(?:[A-Z]-[A-Z][A-Z0-9]+|[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?)-\d{1,6}$/
const NOT_TAG = /^(?:UTF|SHA|ISO|AES|RSA|TLS|SSL|HTTP|HTTPS|RFC|CVE|ES|MD|IPV|WCAG|GPT|ECMA|PEP|CSS|RGB|BASE)-/
const PR_BARE = /(^|[\s([*])#(\d{2,6})(?![\w-])/g
const PR_CODE = /^#\d{2,6}$/
const PATH_REL_BARE = /(^|[\s(*])((?:\.{1,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+)/g
const isRelPath = (p: string) =>
  /^(?:\.{1,2}\/|~\/)?(?:[\w@.-]+\/)+[\w@.-]*$/.test(p) &&
  !p.includes('//') &&
  (/\.[A-Za-z][\w]{0,7}$/.test(p) || p.endsWith('/') || (p.match(/\//g) ?? []).length >= 2)
/** The "Worked for 41s · done 21:26" line Claude Code closes a reply with: drawn as meta, not as body text. */
const META_LINE = /^(?:[✻✳*·●]\s*)?[A-Z][a-zçé]+ed for \d+(?:[.,]\d+)?\s?(?:ms|s|m|min|h)\b/

function trimLink(text: string): string {
  let end = text
  for (;;) {
    const t = end.replace(/[.,;:!?*_]+$/, '')
    if (t !== end) {
      end = t
      continue
    }
    if (end.endsWith(')') && (end.match(/\(/g) ?? []).length < (end.match(/\)/g) ?? []).length) {
      end = end.slice(0, -1)
      continue
    }
    return end
  }
}

const URL_BARE = /(^|[^A-Za-z0-9_/:.@-])(https?:\/\/(?:(?!&lt;|&gt;|&quot;|&#39;|&#039;)[^\s<])+)/g
// DevRounds runs in a browser away from the agent's machine: an absolute path is shown, never opened (cx-env opens
// Explorer on its own PC), so it keeps the panel's markup and its click copies it.
const PATH_BARE = /(^|[\s(])((?:[A-Za-z]:[\\/]|file:\/\/\/)(?:(?!&lt;|&gt;|&quot;|&#39;|&#039;)[^\s<])+)/g
const PATH_CODE = /^(?:[A-Za-z]:[\\/]|file:\/\/\/)(?!.*&(?:lt|gt|quot);)/
const pathLink = (p: string, label = p) =>
  `<a href="#" class="pathlink" data-open-path="${p}" title="Abrir no Explorer (no celular, copia o caminho)">${label}</a>`
const copyAttr = (c: string) => (c.length >= 4 || /[/.\-_ ]/.test(c) ? ' data-cp title="Clique para copiar"' : '')

/** A code block with its copy button in the top right corner, outside the <pre> so a horizontal scroll never hides it. */
export const copyBlock = (html: string, cls = '') =>
  `<div class="cpblk"><pre${cls ? ` class="${cls}"` : ''}>${html}</pre><button type="button" class="cpbtn" data-cp-block aria-label="Copiar" title="Copiar">${V2_ICONS.copy}</button></div>`

function inline(src: string): string {
  const codes: string[] = []
  const links: string[] = []
  // Placeholders in the Private Use Area (cx-env used \0 and \1): no text the agent writes carries them.
  const hold = (html: string) => {
    links.push(html)
    return `\uE001${links.length - 1}\uE001`
  }
  let h = esc(src).replace(/`([^`\n]+)`/g, (_, c: string) => {
    codes.push(c)
    return `\uE000${codes.length - 1}\uE000`
  })
  h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, u: string) =>
    hold(`<a href="${u}" target="_blank" rel="noreferrer">${label}</a>`),
  )
  h = h.replace(URL_BARE, (_, p: string, u: string) => {
    const url = trimLink(u)
    return `${p}${hold(`<a href="${url}" target="_blank" rel="noreferrer">${url}</a>`)}${u.slice(url.length)}`
  })
  h = h.replace(PATH_BARE, (_, p: string, u: string) => {
    const path = trimLink(u)
    return `${p}${hold(pathLink(path))}${u.slice(path.length)}`
  })
  h = h.replace(PATH_REL_BARE, (all: string, p: string, u: string) => {
    const path = trimLink(u)
    return /\.[A-Za-z][\w]{0,7}$/.test(path) && isRelPath(path)
      ? `${p}${hold(`<span class="tok-path">${path}</span>`)}${u.slice(path.length)}`
      : all
  })
  h = h.replace(PR_BARE, (_, p: string, n: string) => `${p}${hold(`<span class="tok-pr">#${n}</span>`)}`)
  h = h.replace(TAG_BARE, (all: string, p: string, tag: string) =>
    NOT_TAG.test(tag) ? all : `${p}${hold(`<span class="tok-tag">${tag}</span>`)}`,
  )
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  h = h.replace(
    /(^|[\s(])(\/[a-z][\w-]*)(?=$|[\s.,;:!?)])/g,
    (_, p: string, c: string) => `${p}<span class="cmd">${c}</span>`,
  )
  h = h.replace(/\uE001(\d+)\uE001/g, (_, k: string) => links[Number(k)])
  return h.replace(/\uE000(\d+)\uE000/g, (_, k: string) => {
    const c = codes[Number(k)]
    const cp = copyAttr(c)
    if (CMD.test(c)) return `<span class="cmd"${cp}>${c}</span>`
    if (PATH_CODE.test(c)) return pathLink(c, `<code>${c}</code>`)
    if (TAG_CODE.test(c) && !NOT_TAG.test(c)) return `<span class="tok-tag"${cp}>${c}</span>`
    if (PR_CODE.test(c)) return `<span class="tok-pr"${cp}>${c}</span>`
    return isRelPath(c) ? `<code class="tok-path"${cp}>${c}</code>` : `<code${cp}>${c}</code>`
  })
}

const isRow = (l: string) => /^\s*\|.*\|\s*$/.test(l)
const isSep = (l: string) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l)
const cells = (l: string) =>
  l
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())

/** A message as the panel's markup: paragraphs, lists, fenced code, pipe tables, headings, rules and quotes. */
export function md(src: unknown): string {
  const lines = String(src ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      const buf: string[] = []
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) buf.push(lines[i])
      i++
      out.push(copyBlock(esc(buf.join('\n')), 'code'))
    } else if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
      const head = cells(line)
      const rows: string[][] = []
      for (i += 2; i < lines.length && isRow(lines[i]); i++) rows.push(cells(lines[i]))
      const th = head.map((c) => `<th>${inline(c)}</th>`).join('')
      const tr = rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')
      out.push(
        `<div class="tbl" data-expand title="Abrir em tela cheia"><table class="md"><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`,
      )
    } else if (/^\s*[-*•]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line)
      const re = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*•]\s+/
      const items: string[] = []
      for (; i < lines.length && re.test(lines[i]); i++) items.push(lines[i].replace(re, ''))
      const tag = ordered ? 'ol' : 'ul'
      const item = (x: string) => {
        const m = /^\[([ xX])\]\s+/.exec(x)
        return m
          ? `<li class="task"><span class="mdck${m[1] === ' ' ? '' : ' on'}" aria-hidden="true"></span><span>${inline(x.slice(m[0].length))}</span></li>`
          : `<li>${inline(x)}</li>`
      }
      out.push(`<${tag}>${items.map(item).join('')}</${tag}>`)
    } else if (/^\s*<!--/.test(line)) {
      while (i < lines.length && !lines[i].includes('-->')) i++
      i++
    } else if (/^\s{0,3}#{1,6}\s+\S/.test(line)) {
      const m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line) as RegExpExecArray
      out.push(`<div class="mdh h${m[1].length}" role="heading" aria-level="${m[1].length}">${inline(m[2])}</div>`)
      i++
    } else if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr class="mdhr">')
      i++
    } else if (/^\s*>\s?/.test(line)) {
      const buf: string[] = []
      for (; i < lines.length && /^\s*>\s?/.test(lines[i]); i++) buf.push(lines[i].replace(/^\s*>\s?/, ''))
      out.push(`<blockquote class="mdq">${md(buf.join('\n'))}</blockquote>`)
    } else if (line.trim() === '') {
      i++
    } else {
      const buf = [line]
      for (
        i++;
        i < lines.length &&
        lines[i].trim() !== '' &&
        !/^\s*(```|\||[-*•]\s+|\d+[.)]\s+|#{1,6}\s|>|<!--)/.test(lines[i]);
        i++
      )
        buf.push(lines[i])
      out.push(
        `${buf.length === 1 && META_LINE.test(line) ? '<p class="meta">' : '<p>'}${buf.map(inline).join('<br>')}</p>`,
      )
    }
  }
  return out.join('')
}
