import type { MailCalendarStatusJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useMailCalendarActions } from '../../data/resources.ts'
import { Banner, Button, CodeBlock, EmptyState, Stack, Text, useToast } from '../../ui/index.ts'

// What the Mail and Calendar screens show until an account is connected: what is missing, naming the command or the
// click that fixes it, and the connect button once the OAuth client is set.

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
  if (status.state === 'unconfigured') {
    return (
      <EmptyState title={`${screen} is not set up`} icon={screen === 'Mail' ? 'mail' : 'calendar'}>
        <Stack gap="sm">
          <Text>
            Provider <strong>{status.provider}</strong> is not ready: {status.reason}.
          </Text>
          <Text muted>
            It needs an OAuth client of type Desktop app from a Google Cloud project with the Gmail and Google Calendar
            APIs enabled, its consent screen published (In production: in Testing the login ends after 7 days). The
            client's redirect is this address:
          </Text>
          <CodeBlock>{status.redirectUri}</CodeBlock>
          <CodeBlock>
            {`devrounds provider set mail-calendar/${status.provider} --config client_id=<id>.apps.googleusercontent.com\ndevrounds secret set google-client-secret --from-stdin\ndevrounds secret grant google-client-secret --provider ${status.provider}`}
          </CodeBlock>
        </Stack>
      </EmptyState>
    )
  }
  return (
    <EmptyState
      title={
        status.state === 'rejected' ? 'Connect the account again' : `Connect an account to see ${screen.toLowerCase()}`
      }
      icon={screen === 'Mail' ? 'mail' : 'calendar'}
      action={
        <Button variant="primary" icon="plug" disabled={pending} onClick={() => void connect()}>
          {status.state === 'rejected' ? 'Reconnect Google account' : 'Connect Google account'}
        </Button>
      }
    >
      <Stack gap="sm">
        <ConsentError status={status} />
        <Text>{status.reason}.</Text>
        <Text muted>
          One consent gives read access to mail and calendar. DevRounds only changes mail when you click: mark read or
          unread, archive, star, reply. Open this page on the machine running DevRounds: the consent returns to it.
        </Text>
      </Stack>
    </EmptyState>
  )
}
