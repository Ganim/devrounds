import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { endpoints } from './contract.ts'
import { getProject } from './prefs.ts'

// The one query cache of the tab (P5 design §3 call 4). Queries fetch on mount and refetch when the live stream says
// their resource changed (live.ts); only while the stream is down do they poll (resources.ts). An error shows at
// once instead of after retries (a DR401 sends the view to the sign-in form), and there is no extra refetch on focus
// or reconnect: the stream's reopen refetches everything. The previous data stays on screen while a refresh is in
// flight or fails.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchIntervalInBackground: true,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
})

/**
 * The cache key of a resource: project first, so a project switch never shows another project's data and one project's
 * queries invalidate by prefix, then the resource name, so `[project, name]` invalidates every page of a list (what
 * a live topic maps to, live.ts).
 */
export const queryKeyOf = (
  name: keyof typeof endpoints | 'memberPref',
  params: Record<string, string | number> = {},
  query = '',
) => [getProject(), name, params, query] as const

export const DataProvider = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)
