import { useCallback, useEffect, useState } from 'react'
import { setDevicePref, useDevicePref } from '../../data/prefs.ts'
import { useMemberPref, usePushActions, usePushStatus } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { SettingRow, SettingRows, SettingsStack, Switch } from '../../ui/v2/settings-rows.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { PUSH_PREF, pushedSources, SOURCES } from './notifications.ts'
import { type BrowserPush, browserPush, subscribeBrowser, unsubscribeBrowser } from './push.ts'

// Configurações › Notificações (P5 IA spec §4, P5-T68): this browser on or off, what is worth a notice, and the
// devices that get them. The machine's own system notification (notifications/toast.ts on the control plane) needs no
// switch: it always shows on a machine running the executor.

const BROWSER_TEXT: Record<BrowserPush, string> = {
  unsupported:
    'Este navegador não recebe notificações. No iPhone, adicione o DevRounds à tela de início e abra por lá; nos outros, a página precisa de https.',
  denied: 'As notificações estão bloqueadas para este site. Libere nas configurações do navegador e ligue aqui.',
  off: 'Ligue para receber um aviso mesmo com o DevRounds fechado.',
  on: 'Este navegador recebe um aviso mesmo com o DevRounds fechado.',
}

const failText = (err: unknown) =>
  err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}`.trim() : String(err)

export function useBrowserPush(publicKey: string | null) {
  const [browser, setBrowser] = useState<BrowserPush | null>(null)
  const check = useCallback(() => {
    browserPush(publicKey).then(setBrowser, () => setBrowser('off'))
  }, [publicKey])
  useEffect(check, [check])
  return { browser, check }
}

export function NotificationsSection(_: SettingsSectionProps) {
  const status = usePushStatus()
  const actions = usePushActions()
  const toast = useToast()
  const thisDevice = useDevicePref('pushDevice')
  const sources = useMemberPref<string[] | null>(PUSH_PREF, null)
  const publicKey = status.data?.publicKey ?? null
  const { browser, check } = useBrowserPush(publicKey)
  const failed = (err: unknown) => toast({ text: `Não deu: ${failText(err)}`, tone: 'danger' })
  const data = status.data
  const ready = data?.ready === true
  const devices = data?.devices ?? []
  const on = browser === 'on'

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
      toast({ text: 'Notificações desligadas neste navegador.', tone: 'ok' })
    } catch (err) {
      failed(err)
    }
    check()
  }
  const sendTest = async () => {
    try {
      const sent = await actions.test()
      const reached = [
        sent.toasts > 0 ? plural(sent.toasts, 'máquina', 'máquinas') : '',
        sent.sent > 0 ? plural(sent.sent, 'navegador', 'navegadores') : '',
      ].filter(Boolean)
      toast({
        text: reached.length > 0 ? `Teste enviado para ${reached.join(' e ')}.` : 'Nenhum dispositivo recebeu o teste.',
        tone: reached.length > 0 ? 'ok' : 'warn',
      })
    } catch (err) {
      failed(err)
    }
  }
  const remove = (id: string) =>
    actions.unsubscribe({ id }).then(() => {
      toast({ text: 'Dispositivo removido.', tone: 'ok' })
      if (id === thisDevice) {
        setDevicePref('pushDevice', null)
        void unsubscribeBrowser().then(check)
      }
    }, failed)
  const wanted = pushedSources(sources.value)
  const toggle = (id: string, label: string, next: boolean) => {
    const list = SOURCES.map((s) => s.id).filter((s) => (s === id ? next : wanted.has(s)))
    sources.set(list).then(() => toast({ text: `${label}: ${next ? 'avisa' : 'não avisa mais'}.`, tone: 'ok' }), failed)
  }

  return (
    <SettingsStack>
      <article className="slcard glass" aria-label="Este navegador">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">Este navegador</div>
            <div className="sl-sub">{browser ? BROWSER_TEXT[browser] : 'Lendo este navegador…'}</div>
          </div>
          <span className="int-st">
            <span className={`dot ${on ? 'live' : browser === 'denied' ? 'down' : ''}`} />
            {on ? 'Ligadas' : 'Desligadas'}
          </span>
        </div>
        {data && !ready ? <div className="sl-err">As notificações ainda não estão prontas: {data.reason}</div> : null}
        <div className="sl-foot">
          {on ? (
            <button type="button" className="btn sm" disabled={actions.pending} onClick={() => void turnOff()}>
              Desligar aqui
            </button>
          ) : (
            <button
              type="button"
              className="btn ink sm"
              disabled={!ready || browser === 'unsupported' || browser === 'denied' || actions.pending}
              onClick={() => void turnOn()}
            >
              <V2Icon name="plus" />
              Ligar neste navegador
            </button>
          )}
          <button type="button" className="btn sm" disabled={!ready || actions.pending} onClick={() => void sendTest()}>
            <V2Icon name="send" />
            Enviar um teste
          </button>
        </div>
      </article>

      <article className="slcard glass" aria-label="O que avisa">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">O que avisa</div>
            <div className="sl-sub">Vale para todos os seus dispositivos, neste projeto.</div>
          </div>
        </div>
        <SettingRows>
          {SOURCES.map((s) => (
            <SettingRow key={s.id} inline label={s.label} hint={s.hint}>
              <Switch on={wanted.has(s.id)} label={s.label} onChange={(next) => toggle(s.id, s.label, next)} />
            </SettingRow>
          ))}
        </SettingRows>
      </article>

      <article className="slcard glass" aria-label="Seus dispositivos">
        <div className="sl-head">
          <div className="sl-id">
            <div className="sl-name">Seus dispositivos</div>
            <div className="sl-sub">Onde os avisos chegam. Remova um que você não usa mais.</div>
          </div>
          <span className="int-st">{plural(devices.length, 'dispositivo', 'dispositivos')}</span>
        </div>
        {devices.length === 0 ? (
          <EmptyState
            size="section"
            art="bolt"
            title="Nenhum dispositivo recebe avisos"
            text="Ligue neste navegador, e no celular abra o DevRounds e ligue por lá também."
            action={{
              label: 'Ligar neste navegador',
              onClick: () => void turnOn(),
              disabled: !ready || browser === 'unsupported' || browser === 'denied' || on,
            }}
          />
        ) : (
          <div className="cfr">
            {devices.map((d) => (
              <div className="cfr-item" key={d.id}>
                <div className="cfr-text">
                  {d.id === thisDevice ? 'Este navegador' : d.label}
                  <div className="cfr-hint">
                    {d.id === thisDevice ? `${d.label} · ` : ''}
                    ligado há {ago(d.createdAt)}
                    {d.failures > 0 ? (
                      <span className="t-warn"> · {plural(d.failures, 'entrega falhou', 'entregas falharam')}</span>
                    ) : d.lastOkAt ? (
                      ` · último aviso há ${ago(d.lastOkAt)}`
                    ) : (
                      ' · nenhum aviso ainda'
                    )}
                  </div>
                </div>
                <button type="button" className="btn sm" disabled={actions.pending} onClick={() => void remove(d.id)}>
                  Remover
                </button>
              </div>
            ))}
          </div>
        )}
      </article>
    </SettingsStack>
  )
}

/** "desligadas" while no device of the member gets the notices. */
export function NotificationsBadge() {
  const status = usePushStatus()
  if (!status.data) return null
  return status.data.devices.length === 0 ? <SettingsBadge tone="warn">desligadas</SettingsBadge> : null
}
