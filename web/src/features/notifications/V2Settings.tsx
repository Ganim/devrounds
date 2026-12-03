import { type ComponentType, Fragment, useCallback, useEffect, useState } from 'react'
import { setDevicePref, useDevicePref } from '../../data/prefs.ts'
import {
  useMachines,
  useMemberPref,
  usePushActions,
  usePushStatus,
  useSessionDefaults,
  useSessionJobTypes,
} from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { plural } from '../../ui/v2/format.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { PUSH_PREF, pushedSources, SOURCES } from './notifications.ts'
import { type BrowserPush, browserPush, subscribeBrowser, unsubscribeBrowser } from './push.ts'

// cx-env V2's Configurações (page-v2.html @7d69dd2 `settingsScreen`, `cfgTitle`, `slCard`): sections of glass cards
// (`.cfg` › `.cfg-sec` › `.slg` › `.slcard`) holding DevRounds' own settings. The panel's one section, the prepared work
// slots, has no DevRounds engine yet (P5-T63); what is here is what a person sets once and forgets: what "Novo
// terminal" opens in this project, and the notifications this browser gets.

const BROWSER_TEXT: Record<BrowserPush, string> = {
  unsupported:
    'Este navegador não recebe notificações. No iPhone, adicione o DevRounds à tela de início e abra por lá; nos outros, a página precisa de https.',
  denied: 'As notificações estão bloqueadas para este site. Libere nas configurações do navegador e ligue aqui.',
  off: 'Este navegador ainda não recebe notificações.',
  on: 'Este navegador recebe notificações.',
}
const SOURCE_PT: Record<string, [string, string]> = {
  messages: ['Mensagens', 'DMs e menções no Slack.'],
  'flow-runs': ['Execuções esperando', 'Uma execução de fluxo parada esperando uma pessoa.'],
  questions: ['Perguntas dos agentes', 'Um terminal esperando uma resposta sua.'],
}

const day = (at: string) => {
  const d = new Date(at)
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
}
const failText = (err: unknown) =>
  err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}`.trim() : String(err)

export function V2SettingsTitle() {
  return (
    <>
      <h1>Configurações</h1>
      <span className="count">Novo terminal e notificações</span>
    </>
  )
}

/** The Novo terminal dialog belongs to the projects feature; the shell hands it in so the features stay apart. */
type LaunchDialog = ComponentType<{ open: boolean; onClose: () => void }>

export function V2Settings({ launchDialog }: { launchDialog: LaunchDialog }) {
  return (
    <div className="cfg">
      <section className="cfg-sec">
        <header>
          <div>
            <h2>Este projeto e este navegador</h2>
            <p>
              O que o botão Novo terminal abre num clique, sem perguntar nada, e o que chega como notificação neste
              navegador. Cada pessoa ajusta uma vez; o resto do painel segue sozinho.
            </p>
          </div>
        </header>
        <div className="slg">
          <LaunchCard dialog={launchDialog} />
          <PushCard />
        </div>
      </section>
    </div>
  )
}

function LaunchCard({ dialog: LaunchSettings }: { dialog: LaunchDialog }) {
  const defaults = useSessionDefaults()
  const jobTypes = useSessionJobTypes().data?.jobTypes ?? []
  const machines = useMachines().data ?? []
  const [open, setOpen] = useState(false)
  const saved = defaults.data?.defaults ?? null
  const shown = saved ?? defaults.data?.launch ?? null
  const jobType = jobTypes.find((t) => t.key === shown?.jobType)
  const machine = machines.find((m) => m.id === shown?.machine)
  const rows: [string, string][] = shown
    ? [
        ['Agente', jobType?.key ?? shown.jobType],
        ['Máquina', machine?.name ?? (shown.machine ? shown.machine : 'a primeira livre')],
        ['Modelo', shown.model ?? 'o padrão do agente'],
        ['Pasta', shown.cwd || 'a do projeto'],
        [
          'Comandos ao abrir',
          shown.startCommands.length > 0 ? plural(shown.startCommands.length, 'comando', 'comandos') : 'nenhum',
        ],
      ]
    : []
  return (
    <article className="slcard glass" aria-label="Novo terminal">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Novo terminal</div>
          <div className="sl-sub">o que abre num clique neste projeto</div>
        </div>
        <span className="int-st">
          <span className={`dot ${saved ? 'live' : ''}`} />
          {saved ? 'Definido' : shown ? 'Repete o último' : 'Sem terminal ainda'}
        </span>
      </div>
      {shown ? (
        <dl className="sl-kv">
          {rows.map(([k, v]) => (
            <Fragment key={`k-${k}`}>
              <dt>{k}</dt>
              <dd className={k === 'Pasta' ? 'mono' : undefined}>{v}</dd>
            </Fragment>
          ))}
        </dl>
      ) : (
        <div className="sl-note">
          O primeiro terminal deste projeto define o padrão. Abra um em Terminais ou defina aqui.
        </div>
      )}
      {!saved && shown ? (
        <div className="sl-note">Sem padrão salvo, o Novo terminal repete o terminal mais recente do projeto.</div>
      ) : null}
      <div className="sl-foot">
        <button type="button" className="btn ink sm" onClick={() => setOpen(true)}>
          <V2Icon name="gear" />
          {saved ? 'Editar' : 'Definir'}
        </button>
      </div>
      <LaunchSettings open={open} onClose={() => setOpen(false)} />
    </article>
  )
}

function PushCard() {
  const status = usePushStatus()
  const actions = usePushActions()
  const toast = useToast()
  const thisDevice = useDevicePref('pushDevice')
  const sources = useMemberPref<string[] | null>(PUSH_PREF, null)
  const [browser, setBrowser] = useState<BrowserPush | null>(null)
  const publicKey = status.data?.publicKey ?? null
  const check = useCallback(() => {
    browserPush(publicKey).then(setBrowser, () => setBrowser('off'))
  }, [publicKey])
  useEffect(check, [check])
  const failed = (err: unknown) => toast({ text: failText(err), tone: 'danger' })

  const turnOn = async () => {
    if (!publicKey) return
    try {
      const device = await actions.subscribe(await subscribeBrowser(publicKey))
      setDevicePref('pushDevice', device.id)
      toast({ text: 'Notificações ligadas neste navegador.', tone: 'ok' })
    } catch (err) {
      failed(err)
    }
    check()
  }
  const turnOff = async () => {
    try {
      await unsubscribeBrowser()
      if (thisDevice) await actions.unsubscribe({ id: thisDevice }).catch(() => undefined)
      setDevicePref('pushDevice', null)
    } catch (err) {
      failed(err)
    }
    check()
  }
  const sendTest = async () => {
    try {
      const sent = await actions.test()
      const reached = [
        sent.toasts > 0
          ? plural(sent.toasts, 'máquina (notificação do sistema)', 'máquinas (notificação do sistema)')
          : '',
        sent.sent > 0 ? plural(sent.sent, 'navegador', 'navegadores') : '',
      ].filter(Boolean)
      toast({
        text: reached.length > 0 ? `Teste enviado para ${reached.join(' e ')}.` : 'Nenhum dispositivo recebeu.',
        tone: reached.length > 0 ? 'ok' : 'warn',
      })
    } catch (err) {
      failed(err)
    }
  }
  const wanted = pushedSources(sources.value)
  const toggle = (id: string, on: boolean) => {
    const next = SOURCES.map((s) => s.id).filter((s) => (s === id ? on : wanted.has(s)))
    sources.set(next).catch(failed)
  }
  const data = status.data
  const devices = data?.devices ?? []
  const ready = data?.ready === true
  return (
    <article className="slcard glass" aria-label="Notificações">
      <div className="sl-head">
        <div className="sl-id">
          <div className="sl-name">Notificações</div>
          <div className="sl-sub">{browser ? BROWSER_TEXT[browser] : 'Lendo este navegador…'}</div>
        </div>
        <span className="int-st">
          <span className={`dot ${browser === 'on' ? 'live' : browser === 'denied' ? 'down' : ''}`} />
          {browser === 'on' ? 'Ligadas' : 'Desligadas'}
        </span>
      </div>
      {data && !ready ? <div className="sl-err">As notificações não estão prontas: {data.reason}</div> : null}
      <dl className="sl-kv">
        {SOURCES.map((s) => {
          const [label, hint] = SOURCE_PT[s.id] ?? [s.label, s.hint]
          return (
            <Fragment key={`k-${s.id}`}>
              <dt>
                <label className="sl-toggle" title={hint}>
                  <input type="checkbox" checked={wanted.has(s.id)} onChange={(e) => toggle(s.id, e.target.checked)} />
                  {label}
                </label>
              </dt>
              <dd>{hint}</dd>
            </Fragment>
          )
        })}
        {devices.map((d) => (
          <Fragment key={`dk-${d.id}`}>
            <dt>{d.id === thisDevice ? 'Este navegador' : 'Dispositivo'}</dt>
            <dd>
              {d.label} · desde {day(d.createdAt)}
              {d.failures > 0 ? (
                <span className="t-warn"> · {plural(d.failures, 'falha', 'falhas')}</span>
              ) : d.lastOkAt ? (
                ` · última entrega ${day(d.lastOkAt)}`
              ) : (
                ''
              )}{' '}
              <button
                type="button"
                className="btn sm"
                disabled={actions.pending}
                onClick={() =>
                  actions.unsubscribe({ id: d.id }).then(() => {
                    if (d.id === thisDevice) {
                      setDevicePref('pushDevice', null)
                      void unsubscribeBrowser().then(check)
                    }
                  }, failed)
                }
              >
                Remover
              </button>
            </dd>
          </Fragment>
        ))}
      </dl>
      <div className="sl-foot">
        {browser === 'on' ? (
          <button type="button" className="btn sm" disabled={actions.pending} onClick={turnOff}>
            Desligar aqui
          </button>
        ) : (
          <button
            type="button"
            className="btn ink sm"
            disabled={!ready || browser === 'unsupported' || actions.pending}
            onClick={turnOn}
          >
            <V2Icon name="plus" />
            Ligar neste navegador
          </button>
        )}
        <button
          type="button"
          className="btn sm"
          disabled={devices.length === 0 || !ready || actions.pending}
          onClick={sendTest}
        >
          Enviar um teste
        </button>
      </div>
    </article>
  )
}
