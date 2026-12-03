import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ProviderJson, SecretJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useMailCalendarActions,
  useMailCalendarStatus,
  useProviders,
  useSecrets,
  useSecretValue,
  useVaultAction,
} from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { plural } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { SLACK_MARK } from '../../ui/v2/logos.ts'
import { svgOf, V2Icon } from '../../ui/v2/svg.tsx'
import { grantedTo, providerSecretOf } from './integrations.ts'
import './v2-integrations.css'

// cx-env V2's Integrações (page-v2.html @7d69dd2 `integrationsScreen`, `intCard`, `intTitle`, `intDialogHtml`) over
// DevRounds' hub providers (GET /api/providers) and vault: the same glass cards, filter, search and modal. A key is
// typed in the modal and goes straight to the vault (PUT /api/secrets/:name) and its grant to the provider; it is
// never kept in the page. Disconnecting revokes the provider's grants (the secret stays in the vault), and Google
// goes through its consent page, as on the panel.

type State = 'connected' | 'disconnected' | 'error' | 'soon'
type Item = {
  id: string
  p: ProviderJson
  state: State
  detail: string
  canConnect: boolean
  tools: { name: string; risk: string }[]
}
type Meta = { name: string; cat: string; desc: string }

const INT_STATE: Record<State, [string, string]> = {
  connected: ['live', 'Conectado'],
  disconnected: ['', 'Não conectado'],
  error: ['down', 'Erro'],
  soon: ['', 'Em breve'],
}
const INT_RISK: Record<string, string> = {
  read: 'leitura',
  'write-internal': 'escrita interna',
  'publish-external': 'publicação externa (bloqueada)',
}
const INT_FILTERS = [
  ['all', 'Todas'],
  ['connected', 'Conectadas'],
  ['available', 'Disponíveis'],
  ['soon', 'Em breve'],
] as const
type Filter = (typeof INT_FILTERS)[number][0]
const SEARCH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'

// The marks: cx-env's simplified ones, and GitHub's for the provider the panel did not have.
const INT_LOGO: Record<string, string> = {
  playwright:
    '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="16" cy="16" r="11.5"/><ellipse cx="16" cy="16" rx="5" ry="11.5"/><path d="M4.5 16h23M6 10.5h20M6 21.5h20"/></svg>',
  linear:
    '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="12.5" fill="#5E6AD2"/><path d="M5.6 19.3 12.7 26.4M4.3 13.1 18.9 27.7M6.4 7.6 24.4 25.6M10.7 4.3 27.7 21.3M17.3 3.9 28.1 14.7" stroke="#fff" stroke-width="1.7" stroke-linecap="round" opacity=".92"/></svg>',
  sentry:
    '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 25.5H4.5L16 5.5l11.5 20h-6.2"/><path d="M10.6 21.5A10 10 0 0 1 16 12.6a14 14 0 0 1 7 12.9"/></svg>',
  google:
    '<svg viewBox="0 0 32 32"><path fill="#4285F4" d="M4 10v14.5A1.5 1.5 0 0 0 5.5 26H9V13.8z"/><path fill="#34A853" d="M23 26h3.5a1.5 1.5 0 0 0 1.5-1.5V10l-5 3.8z"/><path fill="#EA4335" d="M9 13.8 16 19l7-5.2V8l-7 5.2L9 8z"/><path fill="#FBBC04" d="M23 8v5.8l5-3.8V8.6c0-1.6-1.9-2.6-3.2-1.6z"/><path fill="#C5221F" d="M4 10l5 3.8V8L7.2 6.9C5.9 6 4 7 4 8.6z"/></svg>',
  github:
    '<svg viewBox="0 0 32 32" fill="currentColor"><path d="M16 3.5a12.5 12.5 0 0 0-3.95 24.36c.62.11.85-.27.85-.6v-2.13c-3.48.76-4.21-1.67-4.21-1.67-.57-1.44-1.39-1.83-1.39-1.83-1.13-.78.09-.76.09-.76 1.26.09 1.92 1.29 1.92 1.29 1.12 1.91 2.93 1.36 3.64 1.04.11-.81.44-1.36.8-1.67-2.78-.32-5.7-1.39-5.7-6.18 0-1.37.49-2.49 1.29-3.36-.13-.32-.56-1.59.12-3.31 0 0 1.05-.34 3.44 1.28a11.9 11.9 0 0 1 6.26 0c2.39-1.62 3.44-1.28 3.44-1.28.68 1.72.25 2.99.12 3.31.8.87 1.29 1.99 1.29 3.36 0 4.8-2.93 5.86-5.72 6.17.45.39.85 1.15.85 2.32v3.44c0 .33.23.72.86.6A12.5 12.5 0 0 0 16 3.5z"/></svg>',
}

// The hub only knows engines and providers; the copy of each card lives here, in cx-env's words where the provider is
// the panel's and in the same voice for DevRounds' own.
const INT_META: Record<string, Meta> = {
  playwright: {
    name: 'Navegador',
    cat: 'Navegação e automações web',
    desc: 'Controle sessões e execute ações diretamente no navegador.',
  },
  linear: {
    name: 'Linear',
    cat: 'Projetos e tarefas',
    desc: 'Leia e atualize cards, acompanhe projetos e crie tarefas sem sair do painel.',
  },
  sentry: {
    name: 'Sentry',
    cat: 'Erros e monitoramento',
    desc: 'Os agentes listam e abrem issues com a pilha do último evento, só leitura.',
  },
  slack: {
    name: 'Slack',
    cat: 'Mensagens e canais',
    desc: 'Converse nos canais e nas DMs pelo painel e receba DMs e menções nas notificações.',
  },
  google: {
    name: 'Google',
    cat: 'Gmail, Agenda e Meet',
    desc: 'E-mail e agenda no painel; e-mails não lidos e próximas reuniões nas notificações.',
  },
  github: {
    name: 'GitHub',
    cat: 'Código e pull requests',
    desc: 'Os agentes leem PRs, checks e arquivos, rotulam e comentam; o merge segue a aprovação do repositório.',
  },
  'cloudflare-ai': {
    name: 'Workers AI',
    cat: 'Voz',
    desc: 'Transcreve as mensagens de voz do composer na nuvem da Cloudflare.',
  },
  'anthropic-api': {
    name: 'Anthropic',
    cat: 'Voz',
    desc: 'Revisa o texto ditado antes de ele ir para o agente.',
  },
  s3: {
    name: 'Armazenamento S3',
    cat: 'Arquivos e artefatos',
    desc: 'Guarda artefatos, prints e anexos num bucket S3 ou R2.',
  },
  'local-fs': {
    name: 'Disco local',
    cat: 'Arquivos e artefatos',
    desc: 'Guarda artefatos, prints e anexos no disco do control plane.',
  },
  relay: {
    name: 'Relay de webhooks',
    cat: 'Eventos',
    desc: 'Recebe os webhooks do GitHub e de outros serviços e entrega ao control plane.',
  },
}
const ORDER = [
  'playwright',
  'linear',
  'sentry',
  'slack',
  'google',
  'github',
  'cloudflare-ai',
  'anthropic-api',
  's3',
  'local-fs',
  'relay',
]

/** Providers connected with a pasted secret: how to get each one (cx-env INT_KEY, by the vault's secret name). */
const INT_KEY: Record<string, { label: string; placeholder: string; steps: string[] }> = {
  'linear-api-key': {
    label: 'Personal API key',
    placeholder: 'lin_api_…',
    steps: [
      'No Linear, abra <b>Settings → Security &amp; access → Personal API keys</b>.',
      'Crie uma chave com permissão <b>Write</b>. Uma chave só de leitura não deixa mudar estado, responsável nem comentar.',
      'Copie a chave (começa com <code>lin_api_</code>) e cole abaixo.',
    ],
  },
  'slack-token': {
    label: 'User OAuth Token',
    placeholder: 'xoxp-…',
    steps: [
      'Crie um app em <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a> (From scratch, no workspace da empresa).',
      'Em <b>OAuth &amp; Permissions → User Token Scopes</b>, adicione: <code>chat:write</code>, <code>channels:read</code>, <code>channels:history</code>, <code>channels:write</code>, <code>groups:read</code>, <code>groups:history</code>, <code>groups:write</code>, <code>im:read</code>, <code>im:history</code>, <code>im:write</code>, <code>mpim:read</code>, <code>mpim:history</code>, <code>mpim:write</code>, <code>users:read</code>, <code>search:read</code>, <code>files:read</code>, <code>files:write</code>, <code>reactions:write</code>, <code>emoji:read</code>.',
      'Clique em <b>Install to Workspace</b> (ou <b>Reinstall</b>, se mudou escopos) e autorize.',
      'Copie o <b>User OAuth Token</b> (começa com <code>xoxp-</code>) e cole abaixo. Um token reinstalado é outro: cole o novo.',
    ],
  },
  'sentry-token': {
    label: 'User Auth Token',
    placeholder: 'sntryu_…',
    steps: [
      'No Sentry, abra <b>User settings → Personal Tokens</b> (<a href="https://sentry.io/settings/account/api/auth-tokens/" target="_blank" rel="noreferrer">sentry.io/settings/account/api/auth-tokens</a>).',
      'Crie um token com <code>org:read</code>, <code>project:read</code> e <code>event:read</code>. Não precisa de nenhuma permissão de escrita.',
      'Copie o token (começa com <code>sntryu_</code>) e cole abaixo. Token de organização (<code>sntrys_</code>) não lê issues.',
    ],
  },
  'cloudflare-ai-token': {
    label: 'API token da Cloudflare',
    placeholder: 'token da Cloudflare',
    steps: [
      'No painel da Cloudflare, abra <b>My Profile → API Tokens</b> e crie um token com <b>Workers AI: Read</b>.',
      'Copie o token e cole abaixo.',
    ],
  },
  'anthropic-api-key': {
    label: 'API key da Anthropic',
    placeholder: 'sk-ant-…',
    steps: ['No Console da Anthropic, abra <b>API keys</b> e crie uma chave.', 'Copie a chave e cole abaixo.'],
  },
}
const OAUTH_STEPS = [
  'No <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer">Google Cloud → Credenciais</a>, o cliente OAuth do tipo <b>Aplicativo da Web</b> aceita o endereço de retorno desta instalação.',
  'Na mesma conta do Cloud, ative <b>Gmail API</b> e <b>Google Calendar API</b>.',
  'Na <b>Tela de permissão OAuth</b>, publique o app (<b>Em produção</b>). Em <i>Teste</i>, o Google derruba o acesso a cada 7 dias.',
  'Clique em <b>Conectar com o Google</b>: a página de autorização abre no navegador. O aviso de "app não verificado" é esperado; siga por <i>Avançado</i>.',
]

/** The card's mark: Slack's is the panel's brand mark (ui/v2/logos.ts), the rest are drawn here. */
function IntLogo({ id }: { id: string }) {
  if (id === 'slack') return svgOf(SLACK_MARK)
  return INT_LOGO[id] ? svgOf(INT_LOGO[id]) : <V2Icon name="integrations" />
}

const meta = (i: Item): Meta =>
  INT_META[i.id] ?? { name: i.p.provider, cat: 'Integração', desc: `Provedor ${i.p.engine}/${i.p.provider}.` }
const group = (i: Item) => (i.state === 'connected' ? 'connected' : i.state === 'soon' ? 'soon' : 'available')
const day = (at: string) => {
  const d = new Date(at)
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
}
const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code}: ${e.message}` : String(e.message ?? err)
}

/** The provider as one card: its state, the card's third line, and whether the modal connects it. */
function itemOf(p: ProviderJson, secrets: SecretJson[], mail: { account: string | null; state: string } | null): Item {
  const id = p.provider
  const google = id === 'google'
  let state: State = 'connected'
  if (!p.enabled || p.missingSecrets.length > 0 || p.notReady !== null) state = 'disconnected'
  else if (google && mail && mail.state !== 'connected') state = mail.state === 'rejected' ? 'error' : 'disconnected'
  else if (p.lastCall?.outcome === 'error') state = 'error'
  const keyed = p.secrets.filter((name) => INT_KEY[name])
  const canConnect = google || keyed.length > 0
  const own = p.secrets
    .map((name) => providerSecretOf(secrets, name, ''))
    .filter((s): s is SecretJson => s !== null && grantedTo(s, id))
  const since = own.map((s) => s.rotatedAt ?? s.createdAt).sort()[0]
  let detail = ''
  if (!p.enabled) detail = 'Desligado neste workspace'
  else if (p.missingSecrets.length > 0) detail = `Falta no cofre: ${p.missingSecrets.join(', ')}`
  else if (p.notReady !== null) detail = p.notReady
  else if (google && mail?.account) detail = `${mail.account} · Gmail e Agenda`
  else if (google && mail && mail.state !== 'connected') detail = 'Conta do Google não conectada'
  else if (state === 'error' && p.lastCall)
    detail = `A última chamada falhou (${p.lastCall.errorCode ?? p.lastCall.tool}) em ${day(p.lastCall.at)}`
  else if (id === 'playwright') detail = 'Chromium na máquina do executor'
  else if (id === 'local-fs') detail = 'Disco do control plane'
  else if (since) detail = `Chave no cofre desde ${day(since)}`
  return {
    id,
    p,
    state,
    detail,
    canConnect,
    tools: p.tools.map((t) => ({ name: t.name, risk: t.risk ?? 'read' })),
  }
}

function hintOf(i: Item): [string, string] {
  if (i.state === 'error') return ['down', 'Precisa de atenção']
  if (i.state === 'soon') return ['', 'Conector ainda não disponível']
  if (i.state === 'connected')
    return [
      'live',
      i.tools.length > 0
        ? `${plural(i.tools.length, 'ferramenta', 'ferramentas')} para os agentes`
        : 'Em uso pelo painel',
    ]
  if (i.id === 'linear') return ['', 'Acesso por chave de API']
  if (i.id === 'slack' || i.id === 'sentry') return ['', 'Acesso por token do usuário']
  if (i.id === 'google') return ['', 'Autorização pela conta Google']
  if (i.id === 'playwright') return ['', 'Abre sozinho na primeira chamada']
  return ['', 'Configuração em poucos passos']
}
function buttonOf(i: Item): [string, string] {
  if (i.state === 'connected')
    return [i.id === 'playwright' ? 'Gerenciar' : i.canConnect ? 'Configurar' : 'Detalhes', 'btn']
  if (i.canConnect) return [i.state === 'error' ? 'Reconectar' : 'Conectar', 'btn ink']
  return ['Detalhes', 'btn']
}

// The screen's own state, shared by the title row (filter, search) and the grid; per page, as on the panel.
type View = { query: string; filter: Filter; menu: string | null; dialog: { id: string; confirm: boolean } | null }
let view: View = { query: '', filter: 'all', menu: null, dialog: null }
const listeners = new Set<() => void>()
const setView = (patch: Partial<View>) => {
  view = { ...view, ...patch }
  for (const l of listeners) l()
}
const useView = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => view,
  )

function useItems(): Item[] | null {
  const providers = useProviders()
  const secrets = useSecrets()
  const mail = useMailCalendarStatus()
  if (!providers.data) return null
  const list = providers.data.providers.map((p) => itemOf(p, secrets.data ?? [], mail.data ?? null))
  const rank = (i: Item) => {
    const n = ORDER.indexOf(i.id)
    return n === -1 ? ORDER.length : n
  }
  return list.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
}

function visible(items: Item[], v: View) {
  const q = v.query.trim().toLowerCase()
  return items.filter((i) => {
    if (v.filter !== 'all' && group(i) !== v.filter) return false
    if (q === '') return true
    const m = meta(i)
    return [m.name, m.cat, m.desc, i.p.provider, i.p.engine].some((s) => s.toLowerCase().includes(q))
  })
}

// A click anywhere else closes an open menu, and Esc closes it too (cx-env's capture listener on the document).
function useMenuDismiss(open: boolean) {
  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element
      if (t.closest('[data-int-menu]') || t.closest('.v2menu')) return
      setView({ menu: null })
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setView({ menu: null })
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
}

export function V2IntegrationsTitle() {
  const v = useView()
  useMenuDismiss(v.menu === 'filter')
  const label = INT_FILTERS.find(([id]) => id === v.filter)?.[1] ?? 'Todas'
  return (
    <>
      <h1>Integrações</h1>
      <span className="count">Conecte suas ferramentas ao workspace</span>
      <div className="int-ctl">
        <button
          type="button"
          className="int-filter"
          data-int-menu="filter"
          aria-haspopup="menu"
          aria-expanded={v.menu === 'filter'}
          onClick={() => setView({ menu: v.menu === 'filter' ? null : 'filter' })}
        >
          {label}
          <V2Icon name="chevronDown" />
        </button>
        {v.menu === 'filter' ? (
          <div className="v2menu glass" role="menu">
            {INT_FILTERS.map(([id, text]) => (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={v.filter === id}
                onClick={() => setView({ filter: id, menu: null })}
              >
                {text}
                {v.filter === id ? (
                  <span className="tick">
                    <V2Icon name="tick" />
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        <span className="vsep" />
        <label className="int-search">
          {svgOf(SEARCH_ICON)}
          <input
            type="search"
            placeholder="Buscar integração"
            autoComplete="off"
            spellCheck={false}
            value={v.query}
            aria-label="Buscar integração"
            onChange={(e) => setView({ query: e.target.value })}
          />
        </label>
      </div>
    </>
  )
}

export function V2Integrations() {
  const v = useView()
  const items = useItems()
  useMenuDismiss(v.menu !== null && v.menu !== 'filter')
  if (items === null)
    return (
      <div className="intg">
        <div className="int-empty glass">Lendo as integrações…</div>
      </div>
    )
  const list = visible(items, v)
  const n = (g: string) => items.filter((i) => group(i) === g).length
  const soon = n('soon')
  const open = v.dialog ? items.find((i) => i.id === v.dialog?.id) : undefined
  return (
    <>
      <div className="intg">
        {list.length > 0 ? (
          list.map((i) => <Card key={i.id} i={i} menuOpen={v.menu === i.id} />)
        ) : (
          <div className="int-empty glass">Nenhuma integração {v.query.trim() ? 'com esse nome' : 'nesse filtro'}.</div>
        )}
      </div>
      <div className="int-sum">
        {plural(n('connected'), 'conectada', 'conectadas')} · {plural(n('available'), 'disponível', 'disponíveis')}
        {soon ? ` · ${soon} em breve` : ''}
      </div>
      {open ? (
        <IntDialog
          key={open.id}
          i={open}
          confirm={v.dialog?.confirm ?? false}
          onClose={() => setView({ dialog: null })}
        />
      ) : null}
    </>
  )
}

function Card({ i, menuOpen }: { i: Item; menuOpen: boolean }) {
  const m = meta(i)
  const [dot, state] = INT_STATE[i.state]
  const [hintDot, hint] = hintOf(i)
  const [label, cls] = buttonOf(i)
  const openIt = (confirm = false) => setView({ dialog: { id: i.id, confirm }, menu: null })
  return (
    // biome-ignore lint/a11y/useSemanticElements: cx-env's card is a div role=button holding its own buttons.
    <div
      className={`intcard glass${menuOpen ? ' menu-open' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={`${m.name}: ${state}`}
      onClick={(e) => {
        if ((e.target as Element).closest('button, a, .v2menu')) return
        openIt()
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
        e.preventDefault()
        openIt()
      }}
    >
      <div className="ic-head">
        <span className={`int-logo ${i.id}`}>
          <IntLogo id={i.id} />
        </span>
        <div className="ic-id">
          <div className="ic-name">{m.name}</div>
          <div className="ic-cat">{m.cat}</div>
        </div>
        <span className="int-st">
          <span className={`dot ${dot}`} />
          {state}
        </span>
      </div>
      <div className="ic-desc">{m.desc}</div>
      <div className="ic-meta">{i.detail || ' '}</div>
      <div className="ic-foot">
        <span className={`ic-hint${hintDot === 'live' ? ' live' : ''}`}>
          <span className={`dot ${hintDot}`} />
          {hint}
        </span>
        <button type="button" className={`${cls} sm`} onClick={() => openIt()}>
          {label}
        </button>
        <button
          type="button"
          className="ic-more"
          data-int-menu={i.id}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Mais ações de ${m.name}`}
          onClick={() => setView({ menu: menuOpen ? null : i.id })}
        >
          <V2Icon name="dots" />
        </button>
        {menuOpen ? (
          <div className="v2menu glass" role="menu">
            <button type="button" role="menuitem" onClick={() => openIt()}>
              <V2Icon name="gear" />
              {i.canConnect && i.state !== 'connected' ? 'Conectar' : 'Abrir detalhes'}
            </button>
            {i.id === 'playwright' ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setView({ menu: null })
                  location.hash = '#/browser'
                }}
              >
                <V2Icon name="monitor" />
                Ver o navegador no painel
              </button>
            ) : null}
            {i.canConnect && i.state === 'connected' ? (
              <button type="button" role="menuitem" className="bad" onClick={() => openIt(true)}>
                <V2Icon name="close" />
                Desconectar
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** The modal: state and account, the key form, the agents' tools, and connect/disconnect (cx-env `intDialogHtml`). */
function IntDialog({ i, confirm, onClose }: { i: Item; confirm: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const toast = useToast()
  const secrets = useSecrets()
  const mailStatus = useMailCalendarStatus()
  const mail = useMailCalendarActions()
  const value = useSecretValue()
  const vault = useVaultAction()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const dlg = ref.current
    if (dlg && !dlg.open) dlg.showModal()
    dlg?.querySelector<HTMLInputElement>('input[name^="secret:"]')?.focus()
  }, [])
  const m = meta(i)
  const [dot, state] = INT_STATE[i.state]
  const google = i.id === 'google'
  const keyed = i.p.secrets.filter((name) => INT_KEY[name])
  const connected = i.state === 'connected'
  const rows: [string, string][] = []
  if (google && mailStatus.data?.account) rows.push(['Conta', mailStatus.data.account])
  else if (i.id === 'playwright') rows.push(['Onde', 'na máquina do executor'])
  else if (i.detail && i.state !== 'soon') rows.push(['Detalhe', i.detail])
  if (i.p.calls24h > 0)
    rows.push([
      'Últimas 24 h',
      `${plural(i.p.calls24h, 'chamada', 'chamadas')}${i.p.errors24h ? `, ${i.p.errors24h} com erro` : ''}`,
    ])
  const scope = { project: null, environment: 'default' }
  const live = (name: string) => providerSecretOf(secrets.data ?? [], name, '')

  const connectKeys = async (form: HTMLFormElement) => {
    const typed = keyed
      .map((name) => [name, String(new FormData(form).get(`secret:${name}`) ?? '').trim()] as const)
      .filter(([, v]) => v !== '')
    if (typed.length === 0) {
      setError('Cole a chave antes de conectar.')
      return
    }
    for (const [name, secret] of typed) {
      await value.send({ name, scope, value: secret, rotate: live(name) !== null })
      const now = live(name)
      if (!now || !grantedTo(now, i.id)) await vault.run({ verb: 'grant', name, scope, subject: { provider: i.id } })
    }
    toast({ text: connected ? 'Chave salva.' : `${m.name} conectado.`, tone: 'ok' })
    onClose()
  }
  const disconnect = async () => {
    if (!confirm) {
      setView({ dialog: { id: i.id, confirm: true } })
      return
    }
    if (google) await mail.disconnect()
    else
      for (const name of i.p.secrets) {
        const s = live(name)
        if (s && grantedTo(s, i.id)) await vault.run({ verb: 'revoke', name, scope, subject: { provider: i.id } })
      }
    toast({ text: `${m.name} desconectado.`, tone: 'ok' })
    onClose()
  }
  const run = (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    work().then(
      () => setBusy(false),
      (err) => {
        setBusy(false)
        setError(errorText(err))
      },
    )
  }
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    if (google) run(() => mail.connect().then(({ url }) => location.assign(url)))
    else run(() => connectKeys(form))
  }
  const keyFields = (name: string) => {
    const k = INT_KEY[name]
    return (
      <>
        <ol className="id-steps">
          {k.steps.map((s) => (
            <li key={s}>{htmlOf(s)}</li>
          ))}
        </ol>
        <input
          className="dlg-input"
          name={`secret:${name}`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={k.placeholder}
          aria-label={`${k.label} do ${m.name}`}
        />
      </>
    )
  }
  const main =
    google && !connected
      ? 'Conectar com o Google'
      : keyed.length > 0 && i.canConnect
        ? connected
          ? 'Salvar a chave'
          : 'Conectar'
        : null
  return (
    <dialog
      ref={ref}
      className="dlg"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <form method="dialog" className="dlg-form intdlg" noValidate onSubmit={onSubmit}>
        <div className="dlg-head">
          <span className={`int-logo ${i.id}`}>
            <IntLogo id={i.id} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3>{m.name}</h3>
            <div className="sub2">{m.cat}</div>
          </div>
          <button type="button" className="iconbtn" title="Fechar" aria-label="Fechar" onClick={onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        <div className="id-body scroll">
          <p className="id-desc">{m.desc}</p>
          <div className="id-sec">
            <div className="id-k">Conexão</div>
            <div className="id-kv">
              <div>
                <span>Situação</span>
                <b>
                  <span className="int-st" style={{ padding: 0 }}>
                    <span className={`dot ${dot}`} />
                    {state}
                  </span>
                </b>
              </div>
              {rows.map(([k, v]) => (
                <div key={k}>
                  <span>{k}</span>
                  <b>{v}</b>
                </div>
              ))}
            </div>
          </div>
          {keyed.length > 0 && i.canConnect ? (
            connected ? (
              <details className="id-swap">
                <summary>Trocar a chave</summary>
                <div className="id-sec">{keyed.map(keyFields)}</div>
              </details>
            ) : (
              <div className="id-sec">
                <div className="id-k">{keyed.map((name) => INT_KEY[name].label).join(' e ')}</div>
                {keyed.map(keyFields)}
                <div className="id-note">
                  A chave vai direto para o cofre do DevRounds, criptografada, e só a integração pode lê-la. Ela nunca
                  fica no navegador.
                </div>
              </div>
            )
          ) : null}
          {google && !connected ? (
            <div className="id-sec">
              <div className="id-k">Como conectar</div>
              <ol className="id-steps">
                {OAUTH_STEPS.map((s) => (
                  <li key={s}>{htmlOf(s)}</li>
                ))}
              </ol>
              {mailStatus.data?.consentError ? (
                <div className="id-note">
                  <b>A última autorização não terminou:</b> {mailStatus.data.consentError}.
                </div>
              ) : null}
              <div className="id-note">
                Os tokens ficam criptografados no cofre do DevRounds. Escopos pedidos: ler, marcar e responder e-mails
                quando você clica, e ler a agenda.
              </div>
            </div>
          ) : null}
          {i.tools.length > 0 ? (
            <div className="id-sec">
              <div className="id-k">{plural(i.tools.length, 'ferramenta', 'ferramentas')} para os agentes</div>
              <div className="id-tools">
                {i.tools.map((t) => (
                  <span
                    key={t.name}
                    className={`v2pill${t.risk === 'publish-external' ? ' bad' : ''}`}
                    title={INT_RISK[t.risk] ?? t.risk}
                  >
                    {t.name}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        <div className="id-err" hidden={error === null}>
          {error}
        </div>
        <div className="dlg-actions">
          {i.canConnect && connected ? (
            <button
              type="button"
              className={`btn danger lead${confirm ? ' armed' : ''}`}
              disabled={busy}
              onClick={() => run(disconnect)}
            >
              {confirm ? 'Confirmar: desconectar' : 'Desconectar'}
            </button>
          ) : null}
          <a className="btn" href={`#/integrations/${encodeURIComponent(i.p.provider)}`} onClick={onClose}>
            Avançado
          </a>
          <button type="button" className="btn" onClick={onClose}>
            {main ? 'Cancelar' : 'Fechar'}
          </button>
          {main ? (
            <button type="submit" className="btn primary" disabled={busy}>
              {main}
            </button>
          ) : null}
        </div>
      </form>
    </dialog>
  )
}
