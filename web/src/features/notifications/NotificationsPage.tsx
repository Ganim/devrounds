import { useCallback, useEffect, useState } from 'react'
import { setDevicePref, useDevicePref } from '../../data/prefs.ts'
import { useMemberPref, usePushActions, usePushStatus } from '../../data/resources.ts'
import { Badge, Banner, Button, Loading, Section, Stack, Text, Time, Toggle, useToast } from '../../ui/index.ts'
import { PUSH_PREF, pushedSources, SOURCES } from './notifications.ts'
import { type BrowserPush, browserPush, subscribeBrowser, unsubscribeBrowser } from './push.ts'
import './notifications.css'

const BROWSER_TEXT: Record<BrowserPush, string> = {
  unsupported:
    'This browser has no web push. On an iPhone, add DevRounds to the home screen and open it from there; elsewhere the page needs https (or localhost).',
  denied: 'Notifications are blocked for this site. Allow them in the browser settings, then turn them on here.',
  off: 'This browser does not get notifications yet.',
  on: 'This browser gets notifications.',
}

// Web push settings (P5-T23, parity row 8): turn notifications on for this browser, choose which dock sources push in
// this project, and see the member's devices. The control plane sends what is new in the dock to every device of the
// member who wants that source (control-plane notifications/loop.ts).
export function NotificationsPage() {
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

  const failed = (err: unknown) =>
    toast({
      text: err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}`.trim() : String(err),
      tone: 'danger',
    })

  const turnOn = async () => {
    if (!publicKey) return
    try {
      const device = await actions.subscribe(await subscribeBrowser(publicKey))
      setDevicePref('pushDevice', device.id)
      toast({ text: 'Notifications are on for this browser.', tone: 'ok' })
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
        sent.toasts > 0 ? `${sent.toasts} machine${sent.toasts === 1 ? '' : 's'} (system notification)` : '',
        sent.sent > 0 ? `${sent.sent} browser${sent.sent === 1 ? '' : 's'}` : '',
      ].filter(Boolean)
      toast({
        text: reached.length > 0 ? `Sent to ${reached.join(' and ')}.` : 'No device took it.',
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

  return (
    <Loading data={status.data} error={status.error}>
      {status.data ? (
        <Stack gap="lg">
          {!status.data.ready ? <Banner tone="warn">Push is not ready: {status.data.reason}</Banner> : null}
          <Section
            title="This browser"
            meta={browser ? BROWSER_TEXT[browser] : 'Checking this browser…'}
            actions={
              <span className="push-actions">
                {browser === 'on' ? (
                  <Button variant="default" onClick={turnOff} disabled={actions.pending}>
                    Turn off here
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    icon="bell"
                    onClick={turnOn}
                    disabled={!status.data.ready || browser === 'unsupported' || actions.pending}
                  >
                    Turn on notifications
                  </Button>
                )}
                <Button
                  onClick={sendTest}
                  disabled={status.data.devices.length === 0 || !status.data.ready || actions.pending}
                >
                  Send a test
                </Button>
              </span>
            }
          />
          <Section
            title="What to push"
            level={3}
            meta="In this project. The dock shows every source either way; this only decides what reaches your devices."
          >
            <Stack gap="sm">
              {SOURCES.map((source) => (
                <div key={source.id}>
                  <Toggle
                    checked={wanted.has(source.id)}
                    onChange={(on) => toggle(source.id, on)}
                    label={source.label}
                  />
                  <Text small muted>
                    {source.hint}
                  </Text>
                </div>
              ))}
            </Stack>
          </Section>
          <Section title="Your devices" level={3} meta="Each browser you turned notifications on in.">
            {status.data.devices.length === 0 ? (
              <Text muted>No device yet.</Text>
            ) : (
              <ul className="push-devices">
                {status.data.devices.map((device) => (
                  <li key={device.id} className="push-device">
                    <span className="push-device-name">
                      <span>
                        {device.label}{' '}
                        {device.id === thisDevice ? (
                          <Badge tone="info" dot>
                            this browser
                          </Badge>
                        ) : null}
                        {device.failures > 0 ? <Badge tone="warn" dot>{`${device.failures} failed`}</Badge> : null}
                      </span>
                      <Text as="span" small muted>
                        added <Time at={device.createdAt} />
                        {device.lastOkAt ? (
                          <>
                            {' '}
                            · last delivered <Time at={device.lastOkAt} />
                          </>
                        ) : null}
                      </Text>
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="trash-2"
                      disabled={actions.pending}
                      confirm={`Stop notifications on ${device.label}?`}
                      onClick={() => {
                        actions.unsubscribe({ id: device.id }).then(() => {
                          if (device.id === thisDevice) {
                            setDevicePref('pushDevice', null)
                            void unsubscribeBrowser().then(check)
                          }
                        }, failed)
                      }}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </Stack>
      ) : null}
    </Loading>
  )
}
