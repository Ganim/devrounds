import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { PlanView } from '../data/contract.ts'
import { useLive } from '../data/live.ts'
import { DataProvider } from '../data/query.tsx'
import { getSession, type Remote, signOut, usePlan } from '../data/resources.ts'
import { ArtifactsPage } from '../features/artifacts/ArtifactsPage.tsx'
import { VisualPage } from '../features/artifacts/VisualPage.tsx'
import { BalancePage } from '../features/balance/BalancePage.tsx'
import { BatchesPage } from '../features/batches/BatchesPage.tsx'
import { BatchPage } from '../features/batches/BatchPage.tsx'
import { BrowserPage } from '../features/browser/BrowserPage.tsx'
import { ConventionsPage } from '../features/conventions/ConventionsPage.tsx'
import { EnvironmentsPage } from '../features/environments/EnvironmentsPage.tsx'
import { WorktreePanel } from '../features/environments/WorktreePanel.tsx'
import { FindingsPage } from '../features/findings/FindingsPage.tsx'
import { FlowsPage } from '../features/flows/FlowsPage.tsx'
import { GatePage } from '../features/gates/GatePage.tsx'
import { GatesPage } from '../features/gates/GatesPage.tsx'
import { HistoryPage } from '../features/history/HistoryPage.tsx'
import { HubCallsPage } from '../features/integrations/HubCallsPage.tsx'
import { IntegrationsPage } from '../features/integrations/IntegrationsPage.tsx'
import { IssuePanel } from '../features/integrations/IssuePanel.tsx'
import { IssuesPage } from '../features/integrations/IssuesPage.tsx'
import { ProviderPanel } from '../features/integrations/ProviderPanel.tsx'
import { SecretPanel } from '../features/integrations/SecretPanel.tsx'
import { VaultPage } from '../features/integrations/VaultPage.tsx'
import { JobsPage } from '../features/jobs/JobsPage.tsx'
import { MachinesPage } from '../features/machines/MachinesPage.tsx'
import { CalendarPage } from '../features/mail-calendar/CalendarPage.tsx'
import { MailPage } from '../features/mail-calendar/MailPage.tsx'
import { MessagesPage } from '../features/messaging/MessagesPage.tsx'
import { MetricsPage } from '../features/metrics/MetricsPage.tsx'
import { MonitorPanel } from '../features/monitors/MonitorPanel.tsx'
import { MonitorsPage } from '../features/monitors/MonitorsPage.tsx'
import { NotificationsPage } from '../features/notifications/NotificationsPage.tsx'
import { OverviewPage } from '../features/overview/OverviewPage.tsx'
import { BoardPage } from '../features/planning/BoardPage.tsx'
import { PhasePage } from '../features/planning/PhasePage.tsx'
import { RoadmapPage } from '../features/planning/RoadmapPage.tsx'
import { TaskPanel } from '../features/planning/TaskPanel.tsx'
import { PullRequestPanel } from '../features/pulls/PullRequestPanel.tsx'
import { PullRequestsPage } from '../features/pulls/PullRequestsPage.tsx'
import { QueuesPage } from '../features/queues/QueuesPage.tsx'
import { RunPage } from '../features/runs/RunPage.tsx'
import { RunsPage } from '../features/runs/RunsPage.tsx'
import { SchedulesPage } from '../features/schedules/SchedulesPage.tsx'
import { SessionPanel } from '../features/sessions/SessionPanel.tsx'
import { SystemPage } from '../features/system/SystemPage.tsx'
import { TerminalPanel } from '../features/terminal/TerminalPanel.tsx'
import { TriggerPanel } from '../features/triggers/TriggerPanel.tsx'
import { TriggersPage } from '../features/triggers/TriggersPage.tsx'
import { WorkBoardPage } from '../features/work/WorkBoardPage.tsx'
import { Spinner, ToastProvider } from '../ui/index.ts'
import { Login } from './Login.tsx'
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

const PAGES: Record<RouteName, (route: Route, plan: Remote<PlanView>) => ReactNode> = {
  roadmap: (_, plan) => <RoadmapPage plan={plan} />,
  phase: ({ params }, plan) => <PhasePage phaseKey={params.key} plan={plan} />,
  // The board is drawn as the master of an open task too, with no params; the hash names the selected card.
  board: ({ query }, plan) => (
    <BoardPage plan={plan} filters={query} selected={matchRoute(location.hash).params.task} />
  ),
  task: ({ params }, plan) => <TaskPanel taskKey={params.task} plan={plan} />,
  work: ({ query }, plan) => <WorkBoardPage plan={plan} filters={query} />,
  flows: ({ query }) => <FlowsPage filters={query} />,
  pulls: ({ query }) => <PullRequestsPage filters={query} selected={selectedId('pull')} />,
  pull: ({ params }) => <PullRequestPanel pullId={params.id} />,
  // Overview stops being a screen (P5 IA spec, decision 8): until P5-T74 splits it, Execução › Balanço draws it on top.
  balance: (_, plan) => (
    <>
      <OverviewPage plan={plan} />
      <a href="#/metrics/runs">Indicadores dos runs: gasto, falhas e gates por período</a>
      <BalancePage />
    </>
  ),
  history: () => <HistoryPage />,
  conventions: () => <ConventionsPage />,
  overview: (_, plan) => <OverviewPage plan={plan} />,
  machines: () => <MachinesPage />,
  system: () => <SystemPage />,
  environments: () => <EnvironmentsPage selected={selectedId('environment')} />,
  environment: ({ params }) => <WorktreePanel worktreeId={params.id} />,
  queues: () => <QueuesPage />,
  jobs: () => <JobsPage />,
  runs: ({ query }) => <RunsPage filters={query} />,
  run: ({ params }) => <RunPage runId={params.id} />,
  // Never drawn: V2Shell redirects the sessions list to the Terminais screen (app/routes.ts v2Redirect), which it
  // renders itself (features/sessions/V2Terminals.tsx).
  sessions: () => null,
  session: ({ params }) => <SessionPanel sessionId={params.id} />,
  terminal: ({ params }) => (
    <TerminalPanel
      sessionId={params.id}
      onDetach={() => {
        location.hash = hrefOf('session', { id: params.id })
      }}
    />
  ),
  artifacts: ({ query }) => <ArtifactsPage filters={query} />,
  visual: ({ query }) => <VisualPage filters={query} />,
  browser: ({ query }) => <BrowserPage query={query} />,
  findings: (_, plan) => <FindingsPage plan={plan} />,
  // A list beside its open detail gets the route of the list only; the selected id comes from the hash.
  gates: ({ query }) => <GatesPage filters={query} selected={selectedId('gate')} />,
  gate: ({ params }) => <GatePage gateId={params.id} />,
  batches: () => <BatchesPage selected={selectedId('batch')} />,
  batch: ({ params }) => <BatchPage batchId={params.id} />,
  schedules: () => <SchedulesPage />,
  triggers: ({ query }) => <TriggersPage filters={query} selected={selectedId('trigger')} />,
  trigger: ({ params }) => <TriggerPanel triggerKey={params.id} />,
  monitors: ({ query }) => <MonitorsPage filters={query} selected={selectedId('monitor')} />,
  monitor: ({ params }) => <MonitorPanel patrol={params.id} />,
  // The V2 screen draws `metrics` (V2Shell); its old page stays as Run metrics.
  metrics: () => <MetricsPage />,
  runMetrics: () => <MetricsPage />,
  messages: ({ query }) => <MessagesPage query={query} />,
  mail: ({ query }) => <MailPage query={query} />,
  calendar: ({ query }) => <CalendarPage query={query} />,
  notifications: () => <NotificationsPage />,
  integrations: () => <IntegrationsPage selected={selectedId('integration')} />,
  integration: ({ params }) => <ProviderPanel providerId={params.id} />,
  vault: () => <VaultPage selected={selectedId('secret')} />,
  secret: ({ params }) => <SecretPanel secretId={params.id} />,
  hubCalls: ({ query }) => <HubCallsPage filters={query} />,
  issues: ({ query }) => <IssuesPage filters={query} selected={selectedId('issue')} />,
  issue: ({ params }) => <IssuePanel issueId={params.id} />,
}

function selectedId(detail: RouteName): string | undefined {
  const shown = matchRoute(location.hash)
  return shown.name === detail ? shown.params.id : undefined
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
      render={(shown) => PAGES[shown.name ?? 'sessions'](shown, plan)}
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
