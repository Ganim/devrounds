import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useLive } from '../data/live.ts'
import { DataProvider } from '../data/query.tsx'
import { getSession, signOut, usePlan } from '../data/resources.ts'
import { ArtifactsPage } from '../features/artifacts/ArtifactsPage.tsx'
import { FlowsPage } from '../features/flows/FlowsPage.tsx'
import { BrowserPage } from '../features/integrations/browser/BrowserPage.tsx'
import { MetricsPage } from '../features/metrics/MetricsPage.tsx'
import { RunPage } from '../features/runs/RunPage.tsx'
import { TerminalPanel } from '../features/terminal/TerminalPanel.tsx'
import { Spinner, ToastProvider } from '../ui/index.ts'
import { Login } from './Login.tsx'
import { PullRedirect } from './PullRedirect.tsx'
import { hrefOf, matchRoute, type Route, type RouteName } from './routes.ts'
import { useTheme } from './theme.ts'
import { V2Shell } from './V2Shell.tsx'
import { publishViewport } from './viewport.ts'
// The cx-env V2 and V1 sheets are linked after this bundle by web/build.ts (v2.css, v1.css), so they win where both
// style an element and a V1 screen can swap them (ui/v1/V1Page.tsx).
import '../ui/style.css'

const useHash = (): string => {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onChange = () => setHash(location.hash)
    addEventListener('hashchange', onChange)
    return () => removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

// The pages the shell still draws in `#screen` (P5-T59): the DevRounds-only ones (routes.ts LINKED_FROM), the flow
// editor under Fluxo and Execução › Indicadores. Every other route is a V2 screen, the Configurações modal or a
// redirect, all drawn by V2Shell itself.
const PAGES: Partial<Record<RouteName, (route: Route) => ReactNode>> = {
  flows: ({ query }) => <FlowsPage filters={query} />,
  pull: ({ params }) => <PullRedirect pullId={params.id} />,
  run: ({ params }) => <RunPage runId={params.id} />,
  terminal: ({ params }) => (
    <TerminalPanel
      sessionId={params.id}
      onDetach={() => {
        location.hash = hrefOf('session', { id: params.id })
      }}
    />
  ),
  artifacts: ({ query }) => <ArtifactsPage filters={query} />,
  browser: ({ query }) => <BrowserPage query={query} />,
  // Execução › Indicadores (features/execution/ExecutionScreen.tsx draws it as its tab).
  runMetrics: () => <MetricsPage />,
}

function App({ onSignedOut }: { onSignedOut: () => void }) {
  const route = matchRoute(useHash())
  const plan = usePlan()
  useLive()
  // An expired or removed session goes back to the sign-in form instead of showing a dead page.
  useEffect(() => {
    if (plan.error?.code === 'DR401') onSignedOut()
  }, [plan.error, onSignedOut])

  return (
    <V2Shell
      route={route}
      render={(shown) => (shown.name ? PAGES[shown.name]?.(shown) : null)}
      project={plan.data?.project.name ?? 'DevRounds'}
      onSignOut={() => signOut().finally(onSignedOut)}
    />
  )
}

function Root() {
  // Applies the theme pref on every screen, the sign-in form included.
  useTheme()
  // null until get-session answers, so a signed-in browser never flashes the form.
  const [signedIn, setSignedIn] = useState<boolean | null>(null)
  useEffect(() => {
    getSession().then(
      (session) => setSignedIn(session !== null),
      () => setSignedIn(false),
    )
  }, [])
  const onSignedOut = useCallback(() => setSignedIn(false), [])
  if (signedIn === null)
    return (
      <div className="app-boot">
        <Spinner label="Loading..." showLabel />
      </div>
    )
  if (!signedIn) return <Login onDone={() => setSignedIn(true)} />
  return <App onSignedOut={onSignedOut} />
}

// The P0 view kept a pasted API token here; session login replaced it, so no browser keeps one around.
localStorage.removeItem('devrounds.token')
publishViewport()

createRoot(document.getElementById('root') as HTMLElement).render(
  <DataProvider>
    <ToastProvider>
      <Root />
    </ToastProvider>
  </DataProvider>,
)
