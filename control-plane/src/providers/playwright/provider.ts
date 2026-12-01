import { Type } from '@sinclair/typebox'
import {
  BROWSER_CONTRACT,
  BROWSER_ENGINE,
  BROWSER_TOOLS,
  type BrowserProvider,
} from '../../engines/browser/contract.ts'

// browser/playwright (P4 design §2.D 23): the browser engine on playwright-core and the pinned Chrome Headless Shell
// (install.ts), driven from the machine's hub (driver.ts). The control plane registers this manifest so the
// integrations page lists the provider, `provider set browser/playwright --disable` turns the browser tools off for a
// tenant, and the audit names it. No settings: the binary is pinned per release and installed per machine. No secret
// of its own: site logins are the tenant's browser_login secrets, granted to job types or members, not to it.

export const playwrightBrowser: BrowserProvider = {
  manifest: {
    id: 'playwright',
    engine: BROWSER_ENGINE,
    version: '1.0.0',
    contract: BROWSER_CONTRACT,
    capabilities: ['headless', 'logins', 'screenshots', 'traces'],
    secrets: [],
    tools: BROWSER_TOOLS.map(({ name, risk }) => ({ name, risk })),
  },
  configSchema: Type.Object({}, { additionalProperties: false }),
  defaults: {},
  tools: BROWSER_TOOLS,
}
