import type { MailCalendarStatusJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useMailCalendarActions } from '../../data/resources.ts'
import { Banner, CodeBlock, EmptyState, Stack, Text, useToast } from '../../ui/index.ts'

// What the Mail and Calendar screens show until an account is connected: what is missing and the one click that fixes
// it (the integration's page while the Google client is not set, the connect button once it is).

/** Starts the consent: the control plane answers the provider's page, and the browser goes there. */
export function useConnect() {
  const actions = useMailCalendarActions()
  const toast = useToast()
  return {
    pending: actions.pending,
    connect: () =>
      actions.connect().then(
        ({ url }) => location.assign(url),
        (error: ApiError) => toast({ text: `${error.code ?? 'Error'}: ${error.message}`, tone: 'danger' }),
      ),
  }
}

export function ConsentError({ status }: { status: MailCalendarStatusJson }) {
  if (!status.consentError) return null
  return <Banner tone="warn">The last connection did not complete: {status.consentError}.</Banner>
}

export function NotConnected({ status, screen }: { status: MailCalendarStatusJson; screen: 'Mail' | 'Calendar' }) {
  const { connect, pending } = useConnect()
  const art = screen === 'Mail' ? 'mail' : 'calendar'
  const what = screen === 'Mail' ? 'seus e-mails' : 'sua agenda'
  if (status.state === 'unconfigured') {
    // Setting the Google client up is a one-time admin step on the integration's page; the redirect address is the
    // one value it needs from here, so it stays visible.
    return (
      <EmptyState
        kind="offline"
        art={art}
        title="O acesso ao Google ainda não foi configurado"
        text={`Para ver ${what} aqui, a integração do Google precisa do cliente de acesso desta instalação.`}
        action={{
          label: 'Configurar integração',
          icon: 'plug',
          href: `#/integrations/${encodeURIComponent(status.provider)}`,
        }}
      >
        <Stack gap="sm">
          <Text muted>Endereço de retorno para cadastrar no Google:</Text>
          <CodeBlock>{status.redirectUri}</CodeBlock>
        </Stack>
      </EmptyState>
    )
  }
  return (
    <EmptyState
      art={art}
      title={status.state === 'rejected' ? 'Conecte sua conta do Google de novo' : `Conecte sua conta para ver ${what}`}
      text="Uma autorização libera e-mail e agenda. O DevRounds só mexe no seu e-mail quando você clica."
      action={{
        label: status.state === 'rejected' ? 'Reconectar conta do Google' : 'Conectar conta do Google',
        icon: 'plug',
        disabled: pending,
        onClick: () => void connect(),
      }}
    >
      <ConsentError status={status} />
    </EmptyState>
  )
}
