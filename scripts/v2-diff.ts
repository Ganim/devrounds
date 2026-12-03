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
const ANSWER =
  'Revisei o **diff** da migração: os índices estão certos e os testes passam.\n\n- `sessions` ok\n- `prefs` ok'
const QUESTION = 'Posso seguir com a migração no banco de produção?'
const TERMINALS = [
  { id: 'ses-run-0001', name: 'Migração do banco', state: 'working', answer: null, ctx: null, cost: null },
  { id: 'ses-idle-002', name: 'Revisão da PR', state: 'waiting_input', answer: ANSWER, ctx: 42, cost: 1.23 },
  { id: 'ses-wait-003', name: 'Deploy do painel', state: 'question', answer: QUESTION, ctx: 18, cost: 0.4 },
] as const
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
  subagents: [],
  lastPrompt: null,
  lastAnswer: t.answer,
  liveTurn: null,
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
  model: null,
  context: t.ctx === null ? null : { tokens: t.ctx * 2000, window: 200_000, percent: t.ctx },
  subagents: { running: 0, background: 0, total: 0 },
  createdAt: new Date(NOW - (i + 1) * 60_000).toISOString(),
  endedAt: null,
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
  tasks: [],
  project: { name: FIXTURE.project },
  machine: {
    cpuPct: FIXTURE.cpuPct,
    cpuCount: FIXTURE.cpuCount,
    memoryUsedBytes: FIXTURE.used,
    memoryTotalBytes: FIXTURE.total,
  },
}

const devroundsApi: Record<string, unknown> = {
  '/api/auth/get-session': { user: { email: 'fixture@devrounds.local', name: 'Fixture' } },
  '/api/projects': { projects: [{ key: FIXTURE.key, name: FIXTURE.project, online: 3, waiting: 2, running: 0 }] },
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
  [`/api/projects/${FIXTURE.key}/notifications`]: { sources: DR_INBOX },
  [`/api/projects/${FIXTURE.key}/prefs/sessions.names`]: { name: 'sessions.names', value: NAMES, updatedAt: null },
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

async function cxEnvServer(): Promise<Server> {
  const { buildPage } = (await import(pathToFileURL(join(CX_UI, 'page-source.ts')).href)) as {
    buildPage: (dir: string, file: 'page-v2.html') => string
  }
  const page = buildPage(CX_UI, 'page-v2.html')
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/' || path === '/v2/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page)
    } else if (path === '/events') stream(res, `event: snapshot\ndata: ${JSON.stringify(cxSnapshot)}\n\n`)
    else if (path === '/api/inbox') json(res, 200, { sources: CX_INBOX })
    else json(res, 404, {})
  })
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
}

function devroundsServer(): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path in devroundsApi) return json(res, 200, devroundsApi[path])
    if (path === `/api/projects/${FIXTURE.key}/live`) return stream(res)
    // Anything else the shell does not need (the plan included: the header falls back to the project's name).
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

async function shoot(page: Page, url: string): Promise<PNG> {
  await page.goto(url)
  await page.waitForSelector('header.v2-top .meters')
  // The dock and the cards arrive by their own requests after the shell.
  await page.waitForSelector('#v2-inbox .ibub', { state: 'attached' })
  if (values.hash === 'terminals') await page.waitForSelector('.v2card')
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(400)
  return PNG.sync.read(await page.screenshot({ animations: 'disabled', caret: 'hide' }))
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
      const v2 = await shoot(page, `${cxUrl}/#${values.hash}`)
      const ours = await shoot(page, `${drUrl}/#${values.hash}`)
      await context.close()
      const diff = new PNG({ width: v2.width, height: v2.height })
      const differing = pixelmatch(v2.data, ours.data, diff.data, v2.width, v2.height, { threshold: 0.1 })
      const pct = (differing / (v2.width * v2.height)) * 100
      const name = `${values.hash}-${viewport.name}-${theme}`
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
