import { useState } from 'react'
import { useBrowserView } from '../../data/resources.ts'
import { EmptyState, Field, Loading, Mono, Select, Stack, Toolbar } from '../../ui/index.ts'
import { DrawerScreen } from './DrawerScreen.tsx'
import './BrowserPage.css'

// The browser drawer (P5-T22): the person's own browser on a machine's hub, streamed here and driven from here
// (engines/browser/drawer.ts). The machine lives in the hash (`#/browser?machine=build-01`), so a drawer is a link.
export function BrowserPage({ query }: { query: URLSearchParams }) {
  const view = useBrowserView()
  const [attempt, setAttempt] = useState(0)
  const machines = view.data?.machines ?? []
  const served = machines.filter((m) => m.drawer)
  const chosen = query.get('machine') ?? served[0]?.name ?? machines[0]?.name ?? ''
  const machine = machines.find((m) => m.name === chosen)
  const pick = (name: string) => {
    location.hash = `#/browser?${new URLSearchParams({ machine: name })}`
  }
  return (
    <Loading data={view.data} error={view.error}>
      {machines.length === 0 ? (
        <EmptyState title="No machines paired." icon="server">
          The drawer runs a browser on a paired machine's hub.
        </EmptyState>
      ) : (
        <Stack>
          <Toolbar label="Browser machine">
            <Field label="Machine">
              {({ id }) => (
                <Select
                  id={id}
                  value={chosen}
                  options={machines.map((m) => ({ value: m.name, label: m.drawer ? m.name : `${m.name} (no hub)` }))}
                  onChange={(e) => pick(e.target.value)}
                />
              )}
            </Field>
          </Toolbar>
          {machine?.drawer ? (
            // A new key mounts a new screen: a reconnect is a fresh drawer session on the same browser.
            <DrawerScreen
              key={`${machine.name}:${attempt}`}
              machine={machine.name}
              logins={view.data?.logins ?? []}
              onReconnect={() => setAttempt((n) => n + 1)}
            />
          ) : (
            <EmptyState title={`No hub serves the drawer on ${chosen}.`} icon="globe">
              The drawer reaches a machine's browser through its hub run, which connects back when it starts. Start it
              with <Mono>devrounds run start hub --cwd &lt;dir&gt; --machine {chosen}</Mono>, then reload this page.
            </EmptyState>
          )}
        </Stack>
      )}
    </Loading>
  )
}
